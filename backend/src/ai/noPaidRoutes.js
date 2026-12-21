// Routes for running Duet without paid AI: the public clarification / slot
// forms, editable message templates, paid-call usage, the history import
// report, the business-settings review and the historical validation batch.
import { DEFAULT_TEMPLATES, TEMPLATE_KINDS, renderTemplate } from './templates.js'
import { loadEngines, AI_SVC, ENGINE_SVC } from './sharedEngines.js'
import { DEFAULT_SCHEDULING_RULES } from './scheduling.js'
import { PLANNING_RATES } from './durationModel.js'
import { errorMetrics } from './stats.js'
import { createCommandRunner, HELP } from './commands.js'
import { OBJECTIONS, OBJECTION_REPLIES, servicem8EmailTemplates } from './objections.js'

const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }
const fail = (message, status = 400) => Object.assign(new Error(message), { status })

/** Small fixed-window limiter for the two public routes (per IP). */
export function createWindowLimiter({ windowMs = 10 * 60000, max = 30, now = () => Date.now() } = {}) {
  const hits = new Map()
  return (key) => {
    const t = now(); const arr = (hits.get(key) || []).filter((x) => t - x < windowMs)
    arr.push(t); hits.set(key, arr)
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((x) => t - x < windowMs)) hits.delete(k)
    return arr.length <= max
  }
}

export function installNoPaidRoutes(app, { base, guard, route, db, deps, engine, worker, log, now = () => Date.now(), limiter = createWindowLimiter(), readServiceM8List = null, salesPlatform = null, enqueueApproval = null }) {
  const iso = () => new Date(now()).toISOString()

  // ---------- the prompt box ----------
  // Fixed-rule reading of a staff request; facts from the schedule mirror, the
  // forecast and ServiceM8; customer messages only ever become approval items.
  const commands = createCommandRunner({
    db, now, weatherFor: deps.weatherFor, senderName: deps.senderName || (async () => 'Elliot'), log, ai: deps.ai || null,
    readList: readServiceM8List, sm8Request: salesPlatform?.request ? (b, path, opts) => salesPlatform.request(b, path, opts) : null,
    enqueueApproval: enqueueApproval || (async () => { throw fail('Approvals are not available on this server', 501) }),
  })
  app.get(`${base}/command/help`, ...guard, route(async () => ({ help: HELP })))
  app.post(`${base}/command`, ...guard, route(async (req) => {
    const text = String(req.body?.text || '').trim()
    if (!text) throw fail('Type a request first')
    return commands.run(req.businessId, text.slice(0, 300))
  }))
  app.post(`${base}/command/propose`, ...guard, route(async (req) => ({ items: await commands.propose(req.businessId, req.body?.proposals, { userId: req.userId }) })))
  app.post(`${base}/command/move`, ...guard, route(async (req) => commands.moveActivity(req.businessId, { activityUuid: req.body?.activityUuid, startUtc: req.body?.startUtc, endUtc: req.body?.endUtc })))

  // ---------- objection replies (Nova's voice) ----------
  app.get(`${base}/objections`, ...guard, route(async () => ({
    items: OBJECTIONS.map((o) => ({ key: o.key, label: o.label, hot: !!o.hot, reply: OBJECTION_REPLIES[o.key] || null })),
    note: 'A quoted customer whose reply matches one of these gets the reply drafted for approval. "Unhappy with their current cleaner" is a hot lead: you get a call prompt, no email.',
  })))
  // Load the same replies into ServiceM8 as email templates (Settings → Email Templates), so they can be picked when replying from a job there too.
  app.post(`${base}/objections/servicem8`, ...guard, route(async (req) => {
    if (!salesPlatform?.request) throw fail('ServiceM8 is not available on this server', 501)
    const existing = (await salesPlatform.readList(req.businessId, '/emailtemplate.json?$filter=' + encodeURIComponent('active eq 1')).catch(() => [])) || []
    const results = []
    for (const t of servicem8EmailTemplates()) {
      const message = t.body.split('\n').map((l) => l.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))).join('<br>')
      if (message.length > 1000) { results.push({ key: t.key, name: t.name, ok: false, error: 'over ServiceM8\'s 1000-character limit' }); continue }
      const prior = existing.find((e) => e.name === t.name)
      try {
        await salesPlatform.request(req.businessId, prior ? `/emailtemplate/${prior.uuid}.json` : '/emailtemplate.json', { method: 'POST', body: { name: t.name, subject: t.subject, message } })
        results.push({ key: t.key, name: t.name, ok: true, updated: !!prior })
      } catch (e) { results.push({ key: t.key, name: t.name, ok: false, error: e.message }) }
    }
    await log(req.businessId, { automation: 'email_assistant', stage: 'servicem8_templates', outcome: results.every((r) => r.ok) ? 'success' : 'failed', actor: req.userId, summary: `Loaded ${results.filter((r) => r.ok).length} of ${results.length} Nova reply templates into ServiceM8` }).catch(() => {})
    return { results }
  }))

  // ---------- public: clarification and slot forms ----------
  const publicGate = (req) => { if (!limiter(`${req.ip || 'ip'}`)) throw fail('Too many requests; please try again in a few minutes', 429) }
  app.get(`${base}/clarify/:token`, route(async (req) => {
    publicGate(req)
    const form = await deps.clarify.read(String(req.params.token || '').slice(0, 64))
    return { purpose: form.purpose, fields: form.fields, businessName: form.businessName, answered: form.answered, expired: form.expired }
  }))
  app.post(`${base}/clarify/:token`, route(async (req) => {
    publicGate(req)
    const form = await deps.clarify.answer(String(req.params.token || '').slice(0, 64), req.body?.answers || {})
    // Apply to the journey (no sends here) and let the durable worker advance it.
    const j = await engine.onStructuredAnswers(form.journeyId, { purpose: form.purpose, answers: form.answers })
    await log(form.businessId, { automation: 'quote_generation', stage: 'form_answered', outcome: 'success', summary: `Customer completed the ${form.purpose} form (${Object.keys(form.answers).join(', ')})`, detail: { journeyId: form.journeyId } }).catch(() => {})
    worker?.wake?.()
    return { ok: true, applied: !!j }
  }))

  // ---------- templates ----------
  app.get(`${base}/templates`, ...guard, route(async (req) => {
    const rows = await unwrap(db.from('ai_message_templates').select('kind,subject,body,enabled,updated_at').eq('business_id', req.businessId))
    return { items: TEMPLATE_KINDS.map((kind) => { const o = rows.find((r) => r.kind === kind); return { kind, default: DEFAULT_TEMPLATES[kind], override: o || null, placeholders: [...new Set(`${DEFAULT_TEMPLATES[kind].subject} ${DEFAULT_TEMPLATES[kind].body}`.match(/\{\{\w+\}\}/g) || [])] } }), aiMode: deps.ai?.usage?.() || null }
  }))
  app.put(`${base}/templates/:kind`, ...guard, route(async (req) => {
    const kind = String(req.params.kind)
    if (!TEMPLATE_KINDS.includes(kind)) throw fail('Unknown template kind')
    const subject = String(req.body?.subject || '').slice(0, 200), body = String(req.body?.body || '').slice(0, 6000)
    if (!subject || !body) throw fail('Subject and body are required')
    // Must render with sample values: a template that references an unknown placeholder would never send.
    const sample = Object.fromEntries((`${DEFAULT_TEMPLATES[kind].subject} ${DEFAULT_TEMPLATES[kind].body}`.match(/\{\{(\w+)\}\}/g) || []).map((m) => [m.slice(2, -2), 'x']))
    for (const m of `${subject} ${body}`.match(/\{\{(\w+)\}\}/g) || []) if (!(m.slice(2, -2) in sample)) throw fail(`Unknown placeholder ${m}; allowed: ${Object.keys(sample).map((k) => `{{${k}}}`).join(' ')}`)
    renderTemplate(subject, sample); renderTemplate(body, sample)
    const saved = await unwrap(db.from('ai_message_templates').upsert({ business_id: req.businessId, kind, subject, body, enabled: req.body?.enabled !== false, updated_by: req.userId, updated_at: iso() }, { onConflict: 'business_id,kind' }).select('*').single())
    deps.templates?.clearCache?.()
    await log(req.businessId, { automation: 'email_assistant', stage: 'template_edited', actor: req.userId, summary: `${kind} template updated` }).catch(() => {})
    return { item: saved }
  }))

  // ---------- paid AI usage ----------
  app.get(`${base}/ai-usage`, ...guard, route(async (req) => {
    const month = new Date(now()); month.setUTCDate(1); month.setUTCHours(0, 0, 0, 0)
    const spend = await unwrap(db.from('ai_spend_log').select('purpose,est_nzd,input_tokens,output_tokens').eq('business_id', req.businessId).gte('created_at', month.toISOString()))
    return { provider: deps.ai?.usage?.() || { mode: 'none' }, thisMonth: { calls: spend.length, estNzd: Math.round(spend.reduce((s, r) => s + Number(r.est_nzd || 0), 0) * 100) / 100, byPurpose: spend.reduce((m, r) => ((m[r.purpose] = (m[r.purpose] || 0) + 1), m), {}) } }
  }))

  // ---------- history import report ----------
  app.get(`${base}/import/report`, ...guard, route(async (req) => {
    const recs = []
    for (let from = 0; ; from += 1000) {
      const page = await unwrap(db.from('ml_training_records').select('dataset,source,source_ref,service,occurred_at,reliability,quality_flags,review_status,features,target').eq('business_id', req.businessId).range(from, from + 999))
      recs.push(...page); if (page.length < 1000) break
    }
    const pricing = recs.filter((r) => r.dataset === 'pricing'), duration = recs.filter((r) => r.dataset === 'duration')
    const count = (xs, f) => xs.filter(f).length
    const byService = {}
    for (const r of pricing) { const b = byService[r.service] || (byService[r.service] = { lines: 0, measured: 0, discounted: 0, unclear: 0 }); b.lines++; if (r.features?.quantity > 0) b.measured++; if ((r.quality_flags || []).includes('discounted')) b.discounted++; if ((r.quality_flags || []).includes('service_unclear')) b.unclear++ }
    const refs = recs.map((r) => `${r.dataset}:${r.source}:${r.source_ref}`)
    return {
      imported: recs.length, lastOccurredAt: recs.map((r) => r.occurred_at).sort().at(-1) || null,
      pricing: { usablePricedLines: count(pricing, (r) => r.reliability === 'verified' && !(r.quality_flags || []).includes('service_unclear')), withMeasuredQuantity: count(pricing, (r) => r.features?.quantity > 0), lumpSum: count(pricing, (r) => !(r.features?.quantity > 0)), discounted: count(pricing, (r) => (r.quality_flags || []).includes('discounted')), serviceUnclear: count(pricing, (r) => (r.quality_flags || []).includes('service_unclear')), excluded: count(pricing, (r) => r.reliability === 'excluded'), byService },
      duration: { jobs: duration.length, verifiedActualTimes: count(duration, (r) => r.reliability === 'verified'), scheduledOnlyUnverified: count(duration, (r) => r.reliability === 'unverified'), excludedAbnormal: count(duration, (r) => r.reliability === 'excluded'), fromCheckins: count(duration, (r) => r.source === 'servicem8_checkin'), fromDuetWorkLogs: count(duration, (r) => r.source === 'duet_work_log'), needsReview: count(duration, (r) => r.review_status === 'needs_review') },
      duplicates: refs.length - new Set(refs).size,
      note: 'Verified durations come only from ServiceM8 check-in/out or Duet work logs. Scheduled times and invoice stamps are kept as unverified and never used for training. No customer was contacted by the import.',
    }
  }))

  // ---------- business settings review ----------
  app.get(`${base}/settings/review`, ...guard, route(async (req) => {
    const biz = await unwrap(db.from('businesses').select('pricing_config,home_lat,home_lng,name').eq('id', req.businessId).maybeSingle())
    const cfg = biz?.pricing_config || {}
    const { pricing, cost } = loadEngines(cfg)
    const defaults = loadEngines({})
    const rows = [], flags = []
    const verified = (k) => cfg[k] !== undefined || (cfg.rates && cfg.rates[k] !== undefined)
    for (const [key, s] of Object.entries(pricing.SERVICES || {})) {
      const d = defaults.pricing.SERVICES[key]
      rows.push({ group: 'rate', key, label: s.label, value: s.rate, unit: `$/${s.unit}`, minimum: s.min ?? s.minimum ?? null, source: cfg.rates?.[key] != null ? 'business setting' : 'engine default', changedFromDefault: d && d.rate !== s.rate })
      if (cfg.rates?.[key] == null) flags.push({ level: 'info', key, message: `${s.label} rate is the engine default ($${s.rate}/${s.unit}); confirm it is Nova's current rate.` })
    }
    const ci = cost.COST_INPUTS || {}
    for (const [key, label, unit] of [['wage', 'Crew wage', '$/h'], ['crew', 'Typical crew', 'people'], ['setupMin', 'Setup and pack-down', 'min/job'], ['fuelPerKm', 'Fuel', '$/km'], ['avgKm', 'Average round trip', 'km'], ['targetMargin', 'Target margin (ex GST)', 'fraction'], ['calloutMin', 'Minimum call-out (incl GST)', '$'], ['gstRegistered', 'GST registered', '']]) rows.push({ group: 'cost', key, label, value: ci[key], unit, source: cfg.costInputs?.[key] != null || cfg.cost?.[key] != null ? 'business setting' : 'engine default' })
    rows.push({ group: 'gst', key: 'gst_rate', label: 'GST rate', value: cost.GST_RATE ?? 0.15, unit: 'fraction', source: 'engine constant' }, { group: 'gst', key: 'prices_incl_gst', label: 'Customer prices include GST', value: true, unit: '', source: 'engine constant' })
    for (const [k, v] of Object.entries(PLANNING_RATES)) rows.push({ group: 'productivity', key: k, label: `${k.replace(/_/g, ' ')} planning rate`, value: v, unit: 'units/person-hour', source: 'planning default (durationModel)', note: 'replaced only by a promoted duration model' })
    const sr = DEFAULT_SCHEDULING_RULES
    for (const [k, label, unit] of [['dayStart', 'Working day starts', 'hh:mm'], ['dayEnd', 'Working day ends', 'hh:mm'], ['setupBufferMin', 'Buffer between jobs', 'min'], ['maxDailyMinutesPerPerson', 'Max minutes per person per day', 'min'], ['maxClusterKm', 'Max distance from other work that day', 'km']]) if (sr[k] !== undefined) rows.push({ group: 'scheduling', key: k, label, value: sr[k], unit, source: 'code default (scheduling.js)' })
    rows.push({ group: 'scheduling', key: 'home_base', label: 'Home base', value: biz?.home_lat != null ? `${biz.home_lat}, ${biz.home_lng}` : null, unit: 'lat, lng', source: biz?.home_lat != null ? 'business setting' : 'missing' })
    if (biz?.home_lat == null) flags.push({ level: 'warning', key: 'home_base', message: 'No home base set on the business; travel time uses the scheduling default.' })
    const staff = await unwrap(db.from('ai_staff_profiles').select('staff_key,display_name,skills,independent,roof_certified,has_vehicle,active').eq('business_id', req.businessId))
    if (!staff.length) flags.push({ level: 'critical', key: 'staff', message: 'No crew profiles: slots cannot be offered. Import staff from ServiceM8 (Duet → Go live → Import crew) and set skills; nothing is assumed.' })
    for (const s of staff) if (!s.skills?.length) flags.push({ level: 'warning', key: `staff:${s.staff_key}`, message: `${s.display_name}: no skills recorded, so no job can be scheduled to them.` })
    if (!Object.keys(cfg).length) flags.push({ level: 'warning', key: 'pricing_config', message: 'pricing_config is empty: every rate and cost is an engine default, not a verified Nova setting.' })
    return { business: biz?.name || null, rows, flags, staff, verifiedSettings: rows.filter((r) => r.source === 'business setting').map((r) => r.key), decisionsNeeded: flags.filter((f) => f.level !== 'info').map((f) => f.message) }
  }))

  // ---------- historical validation batch (no sends, no ServiceM8 writes) ----------
  app.post(`${base}/validation/historical`, ...guard, route(async (req) => {
    const limit = Math.max(1, Math.min(40, Number(req.body?.limit) || 20))
    const offset = Math.max(0, Math.min(5000, Number(req.body?.offset) || 0))
    let skipped = 0
    const jobs = await unwrap(db.from('jobs').select('id,status,details,created_at,customer:customers!jobs_customer_id_fkey(address,suburb)').eq('business_id', req.businessId).in('status', ['completed', 'quoted', 'scheduled', 'accepted', 'won', 'cancelled']).or('details->>source.is.null,details->>source.neq.duet_ai').order('created_at', { ascending: false }).limit(1500))
    const t0 = now()
    const rows = []
    for (const job of jobs) {
      if (rows.length >= limit) break
      const d = job.details || {}
      // CRM addresses carry newlines and sometimes repeat the street in the suburb column; the geocoder wants one clean line with a city.
      const parts = [job.customer?.address || d.address, job.customer?.suburb || d.suburb].filter(Boolean).join(', ').split(/[\n,]+/).map((x) => x.trim()).filter(Boolean)
      const seen = new Set(); const clean = parts.filter((x) => { const k = x.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true })
      if (!clean.some((x) => /auckland/i.test(x))) clean.push('Auckland')
      const address = clean.join(', ')
      const lines = (d.services || []).map((s) => ({ svc: AI_SVC[s.svc] || s.svc, qty: Number(s.qty) || null, storeys: s.storeys || d.storeys || null, price: Number(s.fixedPrice) || null })).filter((l) => l.svc && l.price > 0)
      if (!address || !/\d/.test(address) || !lines.length) continue
      if (skipped < offset) { skipped++; continue }
      const started = now()
      const row = { jobId: job.id, status: job.status, address: address.replace(/\d+/, (m) => m[0] + '…'), historical: { lines: lines.map((l) => ({ service: l.svc, quantity: l.qty, storeys: l.storeys, priceInclGst: l.price })), totalInclGst: lines.reduce((s, l) => s + l.price, 0) }, outcome: null }
      try {
        const a = await deps.assessor.run({ businessId: req.businessId, address, requested: lines.map((l) => l.svc), customerAnswers: {} })
        // Every row keeps its measurements, so a saved run can be used to fit effort rates against the historical prices.
        row.measured = Object.fromEntries(Object.entries(a.quantities || {}).map(([k, q]) => [k, { quantity: q.quantity ?? null, unit: q.unit || null, status: q.status || 'unknown' }]))
        row.attributes = Object.fromEntries(['footprint_m2', 'perimeter_m', 'roof_surface_m2', 'building_count', 'roof_complexity'].filter((k) => a.attributes?.[k]).map((k) => [k, a.attributes[k].value]))
        row.coords = a.lat != null ? { lat: a.lat, lng: a.lng } : null
        row.match = { ambiguous: !!a.propertyMatch?.ambiguous, reason: a.propertyMatch?.reason || null, confidence: a.propertyMatch?.confidence ?? null, sources: a.sources, providersTried: a.providersTried || [], unknowns: (a.unknowns || []).map((u) => u.attribute) }
        const predicted = a.attributes?.storeys?.value ?? null
        const historicalStoreys = Number(lines.find((l) => l.storeys)?.storeys) || null
        // The booking form asks storeys, so the quoter's own record stands in for the customer's answer here.
        const storeysKnown = predicted ?? historicalStoreys
        row.storeys = { predicted, historical: historicalStoreys, source: predicted != null ? 'assessed' : historicalStoreys ? 'customer_reported (historical)' : null, underestimated: predicted != null && historicalStoreys != null && historicalStoreys > predicted }
        const material = lines.some((l) => ['house_wash', 'windows', 'gutter', 'spider'].includes(l.svc))
        if (a.propertyMatch?.ambiguous) row.outcome = 'review:property_match'
        else if (material && storeysKnown == null) row.outcome = 'clarify:storeys'
        else if ((a.unknowns || []).some((u) => !u.ask)) row.outcome = 'review:unassessable'
        else {
          const qlines = lines.map((l) => { const q = a.quantities?.[l.svc]; return { service: l.svc, quantity: q?.quantity ?? null, unit: q?.unit, status: q?.status || 'unknown', uncertaintyPct: q?.uncertaintyPct } })
          const q = await deps.quote.build({ businessId: req.businessId, lines: qlines, storeys: storeysKnown ?? (Number(lines.find((l) => l.storeys)?.storeys) || 1), access: 'standard', lat: a.lat, lng: a.lng })
          row.quote = q.ok ? { lines: q.lines.map((l) => ({ service: l.service, quantity: l.quantity, priceInclGst: l.priceInclGst })), totalInclGst: q.customerTotalInclGst, uncertaintyPct: q.uncertaintyPct, durationMin: q.duration?.elapsedMin ?? q.duration?.minutes ?? null } : { ok: false, reason: q.reason }
          row.outcome = q.ok ? 'auto' : 'review:quote'
        }
      } catch (e) { row.outcome = 'review:error'; row.error = e.code || e.message }
      row.ms = now() - started
      rows.push(row)
    }
    const auto = rows.filter((r) => r.outcome === 'auto')
    const byService = {}
    for (const r of auto) for (const h of r.historical.lines) { const p = r.quote.lines.find((l) => l.service === h.service); if (!p) continue; const b = byService[h.service] || (byService[h.service] = { n: 0, hist: [], pred: [] }); b.n++; b.hist.push(h.priceInclGst); b.pred.push(p.priceInclGst) }
    const priceByService = Object.fromEntries(Object.entries(byService).map(([k, b]) => [k, { n: b.n, ...errorMetrics(b.hist, b.pred) }]))
    const report = {
      sampled: rows.length, candidates: jobs.length, automated: auto.length, automatedPct: rows.length ? Math.round((auto.length / rows.length) * 1000) / 10 : null,
      clarification: rows.filter((r) => r.outcome?.startsWith('clarify')).length, review: rows.filter((r) => r.outcome?.startsWith('review')).length,
      outcomes: rows.reduce((m, r) => ((m[r.outcome] = (m[r.outcome] || 0) + 1), m), {}),
      storeyUnderestimates: rows.filter((r) => r.storeys?.underestimated).length, storeyComparable: rows.filter((r) => r.storeys?.predicted != null && r.storeys?.historical != null).length,
      priceByService, totalPrice: auto.length ? errorMetrics(auto.map((r) => r.historical.totalInclGst), auto.map((r) => r.quote.totalInclGst)) : null,
      avgAssessMs: rows.length ? Math.round(rows.reduce((s, r) => s + r.ms, 0) / rows.length) : null, wallMs: now() - t0,
      paidAiCalls: deps.ai?.usage?.().paidCallsToday ?? 0, providers: { linz: deps.linz?.configured?.() ?? false, streetView: deps.streetView?.configured?.() ?? false, aiMode: deps.ai?.mode || 'none' },
      rows,
      note: 'Historical prices were quoted by people with their own scope and judgement; differences are not errors in either direction until a person reviews them. Duration is not compared here: historical jobs carry no verified on-site time in TurnKey.',
    }
    const saved = await unwrap(db.from('ai_validation_runs').insert({ business_id: req.businessId, split: 'historical', pipeline_version: 'historical-v1', finished_at: iso(), sample_size: rows.length, report, created_by: req.userId }).select('id').single())
    await log(req.businessId, { automation: 'property_measurement', stage: 'historical_validation', outcome: 'success', actor: req.userId, summary: `Historical batch: ${rows.length} jobs, ${auto.length} would quote automatically, ${report.review} need review` }).catch(() => {})
    return { id: saved.id, report }
  }))
  return commands
}
