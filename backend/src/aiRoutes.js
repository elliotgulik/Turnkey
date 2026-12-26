// Duet AI automation API. Mounted by index.js as installAiAutomation(app, deps).
//
// Every route requires a verified Supabase session; the business comes from
// that session, never from the request. Only owners and managers may use it.
// Writes go through the service-role client after policy checks.

import { recordStats } from './ai/overviewStats.js'
import { AUTOMATIONS, AUTOMATION_KEYS, MODES, DEFAULT_RULES, decide } from './ai/automationPolicy.js'
import { resolveCostSettings, estimateJobCost, buildQuote, checkManualPrice } from './ai/quoteEngine.js'
import { predictJob, priorModel, trainDuration, compareOutcome } from './ai/durationModel.js'
import { fitPricing, comparables, acceptanceByBand, likelihoodFor } from './ai/pricingModel.js'
import { effortRates, effortLine } from './ai/effortPricing.js'
import { selectPricingEvidence, normaliseAccess, hasKnownPriceBasis, pricingUnit } from './ai/pricingEvidence.js'
import { pricingRecordsForJob, durationRecordForJob, durationRecordsFromWorkLogs, qualityReport } from './ai/historicalImport.js'
import { createEmailAssistant } from './ai/emailAssistant.js'
import { SERVICES, isKnownService } from './ai/serviceTaxonomy.js'
import { configuredEstimate, priorParams, rateCardLine } from './ai/sharedEngines.js'
import { createWeatherProvider, weatherSettingsFor } from './ai/weatherProvider.js'
import { installJourneyRoutes } from './aiJourneyRoutes.js'

const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }
const fail = (message, status = 400) => Object.assign(new Error(message), { status })
const ADMIN_MINUTES = { email_sent: 6, email_drafted: 4, quote_generated: 15, booking_created: 10, followup_sent: 3 }

async function pageAll(build, size = 1000, cap = 50000) {
  const rows = []
  for (let from = 0; from < cap; from += size) {
    const page = await unwrap(build().range(from, from + size - 1))
    rows.push(...page)
    if (page.length < size) break
  }
  return rows
}

export function installAiAutomation(app, { db, requireBusiness, readServiceM8List = null, emailAssistant = null, now = () => Date.now(), startWorkers = true, weatherFetch = undefined, getValidAccessToken = null, gmail = null, salesPlatform = null, frontendOrigin = undefined, journeyDeps = null, sendNotification = null, workerPollMs = undefined }) {
  const assistant = emailAssistant || createEmailAssistant()
  const weatherProviders = new Map()
  async function weatherFor(businessId) {
    // One provider per business so the Post Office weather thresholds apply.
    if (!weatherProviders.has(businessId)) weatherProviders.set(businessId, createWeatherProvider({ settings: await weatherSettingsFor(db, businessId), fetchImpl: weatherFetch, now }))
    return weatherProviders.get(businessId)
  }

  const privileged = (req, res, next) => {
    if (!['owner', 'manager'].includes(req.businessRole)) return res.status(403).json({ error: 'Owners and managers only' })
    next()
  }
  const route = (fn) => async (req, res) => {
    try { res.json(await fn(req, res)) } catch (e) {
      if (!e.status) console.warn('[AI]', req.path, e.code || e.message)
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Nothing was sent or booked.' })
    }
  }
  const base = '/api/ai'
  const guard = [requireBusiness, privileged]

  // Daily forecast at a job's location, with the same rain/wind/thunderstorm
  // thresholds as Post Office weather planning. Used when proposing bookings.
  app.get(`${base}/weather`, guard, route(async (req) => {
    const lat = Number(req.query.lat), lng = Number(req.query.lng)
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw fail('lat and lng are required')
    const wx = await weatherFor(req.businessId)
    const days = await wx.forecast(lat, lng).catch((e) => { throw fail(e.message, 502) })
    const out = []
    for (const d of days) out.push({ ...d, ...(await wx.forDate(lat, lng, d.date)), day: undefined })
    return { source: 'Open-Meteo via post-office-weather.js', note: 'Planning forecast, not an official warning', days: out }
  }))

  // ---------- shared state helpers ----------
  async function globalControls(businessId) {
    const row = await unwrap(db.from('ai_global_controls').select('*').eq('business_id', businessId).maybeSingle())
    return row || { business_id: businessId, emergency_stop: false, target_margin: 0.40, shadow_mode: true }
  }
  async function settingsMap(businessId) {
    const rows = await unwrap(db.from('ai_automation_settings').select('*').eq('business_id', businessId))
    const map = Object.fromEntries(AUTOMATION_KEYS.map((k) => [k, { automation: k, enabled: false, mode: 'draft', autonomous_unlocked: false, rules: {} }]))
    for (const r of rows) map[r.automation] = r
    return map
  }
  async function log(businessId, entry) {
    await unwrap(db.from('ai_activity_log').insert({ business_id: businessId, outcome: 'info', actor: 'system', detail: {}, ...entry }))
  }
  async function enqueueApproval(businessId, item) {
    const { data, error } = await db.from('ai_approval_items').insert({ business_id: businessId, ...item }).select('id').maybeSingle()
    if (error?.code === '23505') return { duplicate: true }
    if (error) throw error
    // Tell the owner's devices a Duet action is waiting; never blocks the journey.
    // A record of something already sent (an automatic follow-up) is not a decision: no alert (Elliot, 22 Dec 2026).
    if (sendNotification && item.status !== 'executed') {
      const what = item.kind === 'quote' ? 'Quote ready for your review' : item.kind === 'booking_proposal' ? 'Booking proposal ready for your review' : 'Duet needs a decision'
      await Promise.resolve(sendNotification(db, { business_id: businessId, type: 'duet_approval', title: what, message: String(item.title || '').slice(0, 200) || what, url: '/index.html?open=ai' })).catch(() => {})
    }
    await log(businessId, { automation: item.automation, stage: 'approval_requested', outcome: 'escalated', approval_id: data.id, customer_id: item.customer_id || null, job_id: item.job_id || null, email_id: item.email_id || null, summary: `${item.title} — needs review: ${item.reason || 'Draft Only mode'}` })
    return { id: data.id }
  }
  async function pricingConfig(businessId) {
    return (await unwrap(db.from('businesses').select('pricing_config').eq('id', businessId).maybeSingle()))?.pricing_config || {}
  }
  async function pricingContext(businessId, config) {
    const g = await globalControls(businessId)
    return resolveCostSettings(config || await pricingConfig(businessId), { targetMargin: Number(g.target_margin) })
  }
  async function activeModel(businessId, kind) {
    return unwrap(db.from('ml_model_versions').select('*').eq('business_id', businessId).eq('model_kind', kind).eq('status', 'active').maybeSingle())
  }
  async function durationModelFor(businessId, config) {
    const m = await activeModel(businessId, 'duration')
    if (m) return { ...m.params, version: m.version, id: m.id }
    // No learned model yet: use the same productivity rates as Pricing & costs.
    const p = priorParams(config || await pricingConfig(businessId))
    return priorModel(p.rates, p.setupMin, p.baseCrew)
  }
  async function pricingRecords(businessId) {
    return (await pageAll(() => db.from('ml_training_records').select('source,source_ref,occurred_at,service,features,target,reliability,quality_flags,review_status')
      .eq('business_id', businessId).eq('dataset', 'pricing').order('occurred_at')))
      .map((r) => ({ ...r, occurredAt: r.occurred_at }))
  }

  // ---------- quote + duration ----------
  function validateJobInput(body) {
    const lines = Array.isArray(body.lines) ? body.lines : []
    if (!lines.length || lines.length > 20) throw fail('Add between 1 and 20 services')
    const clean = lines.map((l) => {
      if (!isKnownService(l.service)) throw fail(`Unknown service: ${String(l.service).slice(0, 40)}`)
      const q = l.quantity == null || l.quantity === '' ? null : Number(l.quantity)
      if (q != null && !(q >= 0 && q < 100000)) throw fail('Quantities must be positive numbers')
      if(l.sides != null && ![1,2].includes(Number(l.sides)))throw fail('Fence sides must be 1 or 2')
      return { service: l.service, quantity: q, unit: l.unit || null, ...(l.sides != null ? { sides: Number(l.sides) } : {}), label: SERVICES[l.service].label }
    })
    const storeys = body.storeys == null ? 1 : Math.round(Number(body.storeys))
    if (!(storeys >= 1 && storeys <= 6)) throw fail('Storeys must be 1 to 6')
    const access = normaliseAccess(body.access)
    const crew = Math.max(1, Math.min(6, Math.round(Number(body.crew) || 2)))
    return { lines: clean, storeys, access, crew, roofComplexity: body.roofComplexity || null }
  }

  async function recommend(businessId, body) {
    const f = validateJobInput(body)
    const config = await pricingConfig(businessId)
    const settings = await pricingContext(businessId, config)
    const target = body.targetMargin != null ? Number(body.targetMargin) : settings.targetMargin
    if (!(target >= 0 && target < 0.95)) throw fail('Target margin must be between 0% and 95%')
    const model = await durationModelFor(businessId, config)
    // What Duet's existing Quote Builder would say today (cost-engine.js + pricing-engine.js).
    const configured = configuredEstimate(config, { ...f, lines: f.lines.map((l) => ({ ...l, quantity: l.quantity ?? 0 })) }, { targetMargin: target, travel: Number.isFinite(body.travelKm) ? { km: body.travelKm } : null })
    const duration = predictJob(model, { ...f, lines: f.lines.map((l) => ({ ...l, quantity: l.quantity ?? 0 })) })
    if (f.lines.some((l) => l.quantity == null)) duration.factors.unshift('Some services have no measurement: duration is a minimum, not a full estimate')
    const records = (await pricingRecords(businessId)).filter(r => hasKnownPriceBasis(r) && r.features?.trainingPermitted !== false)
    const pModel = fitPricing(records, { now: now(), marginFloor: null })
    const rates = effortRates(config)
    const effort = (l, features) => effortLine(rates, { ...features, ...l, unit: pricingUnit(l.service, l.unit) })
    const baseline = (l, features) => effort(l, features)?.priceInclGst ?? rateCardLine(config, l, features)
    const estimates = f.lines.map(line => {
      const selected = selectPricingEvidence({ records, line, features: f, now: now(), rateCard: baseline })
      if (selected.selection === 'configured_rate_card' && effort(line, f)) {
        selected.selection = 'calibrated_effort_rates'
        selected.basis = 'Owner-calibrated size and effort rates; not yet independently validated'
      }
      return selected
    })
    const cost = estimateJobCost({ lines: f.lines, labourMinutes: duration.labourMin, crew: duration.crew, ownerCrew: body.ownerCrew ?? 1, travelKm: body.travelKm, chemicals: configured.breakdown.chemicals, unsetChemicals: configured.unsetChemicals }, settings)
    const quote = buildQuote({
      lines: f.lines.map((l, i) => ({ ...l, historicalExGst: estimates[i].estimateExGst })),
      cost, targetMargin: target,
      historical: estimates.every((e) => e.low != null) ? { lowExGst: estimates.reduce((t, e) => t + e.low, 0), highExGst: estimates.reduce((t, e) => t + e.high, 0) } : null,
    }, settings)
    const confidenceRank = { none: 0, low: 1, medium: 2, high: 3 }
    const minConf = estimates.reduce((m, e) => Math.min(m, confidenceRank[e.confidence] ?? 0), 3)
    const pricingConfidence = ['none', 'low', 'medium', 'high'][minConf]
    const typical = estimates.every((e) => e.estimateExGst) ? estimates.reduce((t, e) => t + e.estimateExGst, 0) : null
    const acceptance = acceptanceByBand(records, pModel)
    const likelihood = typical ? likelihoodFor(acceptance, quote.recommendedExGst / typical) : null
    const comps = f.lines.flatMap((l) => comparables(records, { ...l, storeys: f.storeys }, 3, now()))
    const escalations = []
    if (pricingConfidence === 'none' || pricingConfidence === 'low') escalations.push('uncertain_pricing')
    if (quote.flags.includes('historical_below_minimum')) quote.reasons.push('Historical prices for this work have been below the target margin: review your rates.')
    return {
      inputs: f, duration, cost, quote,
      configured: { elapsedMin: configured.elapsedMin, costExGst: Math.round(configured.costExGst * 100) / 100, recommendedInclGst: configured.recommendedInclGst, rateCardInclGst: configured.rateCardInclGst, unmeasuredServices: configured.unmeasuredServices, note: 'Same figures the Quote Builder shows today, from Pricing & costs.' },
      historical: { estimates, typicalExGst: typical, fittedOn: records.length },
      comparables: comps, acceptance: likelihood ? { ...likelihood, caveat: acceptance.caveat } : { available: false, reason: acceptance.available ? 'Too few past quotes in this price band' : `Needs ${acceptance.required} decided quotes (have ${acceptance.decided})` },
      pricingConfidence, escalations,
    }
  }

  app.post(`${base}/quote/recommend`, ...guard, route(async (req) => {
    const out = await recommend(req.businessId, req.body || {})
    await db.from('ml_predictions').insert({ business_id: req.businessId, model_kind: 'duration', model_version_id: out.duration.modelVersion ? (await activeModel(req.businessId, 'duration'))?.id : null, quote_ref: req.body?.quoteRef || null, inputs: out.inputs, prediction: out.duration })
    await log(req.businessId, { automation: 'quote_generation', stage: 'quote_generated', outcome: 'success', actor: req.userId, summary: `Recommended $${out.quote.recommendedExGst} ex GST (minimum $${out.quote.minimumExGst})`, detail: { quoteRef: req.body?.quoteRef || null, recommendedExGst: out.quote.recommendedExGst, confidence: out.pricingConfidence } })
    return out
  }))

  app.get(`${base}/quote/accuracy`, ...guard, route(async (req) => {
    const records = await pricingRecords(req.businessId)
    const services = {}
    for(const r of records){
      const f=r.features||{},s=r.service||f.service
      const b=services[s]||= { records:0, measured:0, missingQuantity:0, missingUnit:0, missingStoreys:0, missingAccess:0, missingPropertyGroup:0, unverifiedQuantity:0, legacyTaxBasis:0 }
      if(f.quantityVerified!==true)b.unverifiedQuantity++
      if(!hasKnownPriceBasis(r))b.legacyTaxBasis++
      b.records++;if(f.quantity>0)b.measured++;else b.missingQuantity++
      if(!f.unit||f.unit==='lump')b.missingUnit++
      if(!(f.storeys>=1))b.missingStoreys++
      if(!f.access)b.missingAccess++
      if(!f.siteKey)b.missingPropertyGroup++
    }
    return { policy:'calibrated_size_rates_until_independent_validation',services,
      learnedModelRequirement:{minTrainingProperties:8,minEvaluationProperties:8,maxP90ErrorPct:20,minImprovementPct:10},
      note:'Counts describe available labels, not demonstrated accuracy. Historical lump sums do not establish a property-size rate.' }
  }))

  app.post(`${base}/duration/predict`, ...guard, route(async (req) => {
    const f = validateJobInput(req.body || {})
    return predictJob(await durationModelFor(req.businessId), { ...f, lines: f.lines.map((l) => ({ ...l, quantity: l.quantity ?? 0 })) })
  }))

  app.post(`${base}/quote/adjustment`, ...guard, route(async (req) => {
    const b = req.body || {}
    const vals = ['recommendedExGst', 'finalExGst', 'minimumExGst'].map((k) => Number(b[k]))
    if (vals.some((v) => !(v >= 0)) || !b.quoteRef) throw fail('quoteRef and prices are required')
    const check = checkManualPrice({ finalExGst: vals[1], minimumExGst: vals[2], recommendedExGst: vals[0] })
    await unwrap(db.from('ai_quote_adjustments').insert({ business_id: req.businessId, quote_ref: String(b.quoteRef).slice(0, 120), recommended_ex_gst: vals[0], final_ex_gst: vals[1], minimum_ex_gst: vals[2], reason: b.reason ? String(b.reason).slice(0, 500) : null, adjusted_by: req.userId }))
    await log(req.businessId, { automation: 'quote_generation', stage: 'price_adjusted', outcome: check.belowMinimum ? 'escalated' : 'success', actor: req.userId, summary: `Price changed from $${vals[0]} to $${vals[1]} ex GST${b.reason ? ` (${String(b.reason).slice(0, 80)})` : ''}`, detail: { ...check, quoteRef: b.quoteRef } })
    if (check.belowMinimum) await enqueueApproval(req.businessId, { kind: 'pricing_anomaly', automation: 'quote_generation', idempotency_key: `below-min:${b.quoteRef}:${vals[1]}`, priority: 'high', title: `Quote ${b.quoteRef} below minimum margin`, reason: `$${vals[1]} ex GST is under the $${vals[2]} minimum`, payload: { quoteRef: b.quoteRef, ...Object.fromEntries(['recommendedExGst', 'finalExGst', 'minimumExGst'].map((k, i) => [k, vals[i]])), reason: b.reason || null } })
    return check
  }))

  // ---------- settings / kill switches ----------
  app.get(`${base}/automations`, ...guard, route(async (req) => {
    const [g, map] = await Promise.all([globalControls(req.businessId), settingsMap(req.businessId)])
    const since = new Date(now() - 30 * 86400000).toISOString()
    const acts = await pageAll(() => db.from('ai_activity_log').select('automation,outcome,created_at,stage').eq('business_id', req.businessId).gte('created_at', since).order('created_at', { ascending: false }), 1000, 20000)
    const automations = AUTOMATIONS.map(([key, label]) => {
      const mine = acts.filter((a) => a.automation === key && a.stage !== 'settings_changed')
      const done = mine.filter((a) => ['success', 'failed', 'escalated'].includes(a.outcome))
      return {
        key, label, ...map[key], rules: { ...DEFAULT_RULES, ...(map[key].rules || {}) },
        lastExecution: mine[0]?.created_at || null, executions30d: done.length,
        successRate: done.length ? Math.round((done.filter((a) => a.outcome !== 'failed').length / done.length) * 1000) / 10 : null,
        errors30d: mine.filter((a) => a.outcome === 'failed').length,
      }
    })
    return { global: g, automations, modes: MODES }
  }))

  app.put(`${base}/automations/:key`, ...guard, route(async (req) => {
    const key = req.params.key
    if (!AUTOMATION_KEYS.includes(key)) throw fail('Unknown automation', 404)
    const b = req.body || {}
    const cur = (await settingsMap(req.businessId))[key]
    const next = { ...cur, business_id: req.businessId, automation: key, updated_by: req.userId, updated_at: new Date(now()).toISOString() }
    if (typeof b.enabled === 'boolean') next.enabled = b.enabled
    if (typeof b.autonomous_unlocked === 'boolean') {
      if (req.businessRole !== 'owner') throw fail('Only an owner can unlock autonomous mode', 403)
      next.autonomous_unlocked = b.autonomous_unlocked
      if (!b.autonomous_unlocked && next.mode === 'autonomous') next.mode = 'assisted'
    }
    if (b.mode) {
      if (!MODES.includes(b.mode)) throw fail('Mode must be draft, assisted or autonomous')
      if (b.mode === 'autonomous' && !next.autonomous_unlocked) throw fail('Autonomous mode must be unlocked by an owner first', 409)
      next.mode = b.mode
    }
    if (b.rules && typeof b.rules === 'object') {
      const allowed = Object.keys(DEFAULT_RULES)
      next.rules = { ...(cur.rules || {}), ...Object.fromEntries(Object.entries(b.rules).filter(([k]) => allowed.includes(k))) }
    }
    delete next.created_at
    await unwrap(db.from('ai_automation_settings').upsert(next, { onConflict: 'business_id,automation' }))
    await log(req.businessId, { automation: key, stage: 'settings_changed', actor: req.userId, summary: `${key}: ${next.enabled ? 'on' : 'off'}, ${next.mode} mode`, detail: { enabled: next.enabled, mode: next.mode } })
    return { ok: true, setting: next }
  }))

  app.post(`${base}/emergency-stop`, ...guard, route(async (req) => {
    const stop = req.body?.stop !== false
    const row = { business_id: req.businessId, emergency_stop: stop, emergency_stop_reason: stop ? String(req.body?.reason || 'Stopped from dashboard').slice(0, 300) : null, emergency_stop_at: stop ? new Date(now()).toISOString() : null, emergency_stop_by: stop ? req.userId : null, updated_at: new Date(now()).toISOString() }
    await unwrap(db.from('ai_global_controls').upsert(row, { onConflict: 'business_id' }))
    await log(req.businessId, { automation: 'global', stage: stop ? 'emergency_stop' : 'emergency_resume', outcome: stop ? 'escalated' : 'success', actor: req.userId, summary: stop ? 'Emergency stop: all AI automations halted' : 'Emergency stop lifted' })
    return { ok: true, emergency_stop: stop }
  }))

  app.put(`${base}/global`, ...guard, route(async (req) => {
    const b = req.body || {}
    const g = await globalControls(req.businessId)
    const row = { business_id: req.businessId, emergency_stop: g.emergency_stop, target_margin: g.target_margin, shadow_mode: g.shadow_mode, updated_at: new Date(now()).toISOString() }
    if (b.target_margin != null) {
      const m = Number(b.target_margin)
      if (!(m >= 0 && m < 0.95)) throw fail('Target margin must be between 0% and 95%')
      row.target_margin = m
    }
    if (typeof b.shadow_mode === 'boolean') {
      if (!b.shadow_mode && req.businessRole !== 'owner') throw fail('Only an owner can leave shadow mode', 403)
      row.shadow_mode = b.shadow_mode
    }
    await unwrap(db.from('ai_global_controls').upsert(row, { onConflict: 'business_id' }))
    await log(req.businessId, { automation: 'global', stage: 'settings_changed', actor: req.userId, summary: `Target margin ${Math.round(row.target_margin * 100)}%, shadow mode ${row.shadow_mode ? 'on' : 'off'}` })
    return { ok: true, global: row }
  }))

  // ---------- approval inbox ----------
  app.get(`${base}/approvals`, ...guard, route(async (req) => {
    const status = ['pending', 'approved', 'edited', 'rejected', 'executed', 'failed'].includes(req.query.status) ? req.query.status : 'pending'
    const rows = await unwrap(db.from('ai_approval_items').select('*').eq('business_id', req.businessId).eq('status', status).order('created_at', { ascending: false }).limit(100))
    return { items: rows }
  }))

  /** One approval decision. The Approvals screen and Radar chat both come through here. */
  async function decideApproval(businessId, userId, id, body) {
    const decision = String(body?.decision || '')
    if (!['approved', 'edited', 'rejected', 'regenerating'].includes(decision)) throw fail('Decision must be approved, edited, rejected or regenerating')
    if ((await globalControls(businessId)).emergency_stop && decision !== 'rejected') throw fail('Emergency stop is on. Lift it before approving actions.', 409)
    const edited = decision === 'edited' && body?.editedPayload && typeof body.editedPayload === 'object' ? body.editedPayload : null
    const { data, error } = await db.rpc('decide_ai_approval', { p_business: businessId, p_id: id, p_actor: userId, p_status: decision, p_edited: edited, p_note: body?.note ? String(body.note).slice(0, 500) : null })
    if (error?.code === 'P0002') throw fail('This item was already handled', 409)
    if (error) throw error
    if (decision === 'regenerating' && data?.kind === 'email_draft' && data.email_id) queueMicrotask(() => triageEmail(businessId, data.email_id, { regenerate: true }).catch(() => {}))
    // Journey-driven items: the engine performs the approved action itself (send, quote, book) and moves on.
    if (data?.journey_id && decision !== 'regenerating') {
      try {
        const jr = await journeys.engine.onApprovalDecision(data.journey_id, { status: decision === 'rejected' ? 'rejected' : 'approved', editedPayload: edited, actor: userId })
        const result = jr?.lastActionResult && typeof jr.lastActionResult === 'object' ? { delivery: jr.lastActionResult.delivery || null, servicem8Url: jr.lastActionResult.servicem8Url || null, servicem8State: jr.lastActionResult.servicem8State || null, jobId: jr.lastActionResult.jobId || null } : null
        if (decision !== 'rejected') await db.from('ai_approval_items').update({ status: 'executed', executed_at: new Date(now()).toISOString(), execution_result: { ok: true, by: 'journey', ...(result || {}) } }).eq('id', data.id).eq('business_id', businessId)
        return { item: { ...data, status: decision === 'rejected' ? 'rejected' : 'executed', journeyHandled: true, result } }
      } catch (e) {
        await db.from('ai_approval_items').update({ status: 'failed', executed_at: new Date(now()).toISOString(), execution_result: { ok: false, error: String(e.message).slice(0, 300), ...(e.willRetry ? { retrying: true } : {}) } }).eq('id', data.id).eq('business_id', businessId)
        throw fail(e.willRetry ? `Approved, but ServiceM8 did not take the quote yet. Radar will retry and send it automatically: ${e.message}` : `Approved, but the action failed: ${e.message}`, 502)
      }
    }
    return { item: data }
  }
  app.post(`${base}/approvals/:id/decision`, ...guard, route(async (req) => decideApproval(req.businessId, req.userId, req.params.id, req.body || {})))

  app.post(`${base}/approvals/:id/executed`, ...guard, route(async (req) => {
    const ok = req.body?.ok !== false
    const rows = await unwrap(db.from('ai_approval_items').update({ status: ok ? 'executed' : 'failed', executed_at: new Date(now()).toISOString(), execution_result: { ok, ref: req.body?.ref ? String(req.body.ref).slice(0, 200) : null, error: req.body?.error ? String(req.body.error).slice(0, 300) : null }, updated_at: new Date(now()).toISOString() })
      .eq('business_id', req.businessId).eq('id', req.params.id).in('status', ['approved', 'edited']).select('id,automation,title,kind,customer_id,email_id,created_at'))
    if (!rows.length) throw fail('Item is not approved or was already executed', 409)
    const r = rows[0]
    const responseMinutes = r.kind === 'email_draft' ? Math.round((now() - Date.parse(r.created_at)) / 60000) : null
    await log(req.businessId, { automation: r.automation, stage: r.kind === 'email_draft' ? 'email_sent' : 'action_executed', outcome: ok ? 'success' : 'failed', approval_id: r.id, customer_id: r.customer_id, email_id: r.email_id, actor: req.userId, summary: `${r.title} — ${ok ? 'sent/applied after approval' : 'failed'}`, detail: { responseMinutes } })
    return { ok }
  }))

  // ---------- activity ----------
  app.get(`${base}/activity`, ...guard, route(async (req) => {
    let q = db.from('ai_activity_log').select('*').eq('business_id', req.businessId).order('created_at', { ascending: false }).limit(Math.min(200, Number(req.query.limit) || 50))
    if (req.query.before) q = q.lt('created_at', String(req.query.before))
    if (req.query.automation) q = q.eq('automation', String(req.query.automation))
    if (req.query.jobId) q = q.eq('job_id', String(req.query.jobId))
    return { items: await unwrap(q) }
  }))

  // ---------- overview metrics ----------
  app.get(`${base}/overview`, ...guard, route(async (req) => {
    const to = req.query.to ? Date.parse(req.query.to) : now()
    const from = req.query.from ? Date.parse(req.query.from) : to - 30 * 86400000
    if (!(to > from) || to - from > 400 * 86400000) throw fail('Choose a date range of up to 400 days')
    const prevFrom = from - (to - from)
    const acts = await pageAll(() => db.from('ai_activity_log').select('automation,stage,outcome,created_at,detail,summary,job_id').eq('business_id', req.businessId).gte('created_at', new Date(prevFrom).toISOString()).lt('created_at', new Date(to).toISOString()))
    const preds = await pageAll(() => db.from('ml_predictions').select('model_kind,error_pct,error_minutes,prediction,actual,resolved_at').eq('business_id', req.businessId).not('resolved_at', 'is', null).gte('resolved_at', new Date(prevFrom).toISOString()).lt('resolved_at', new Date(to).toISOString()))
    // Attention describes work still outstanding, not failures in the activity
    // history. Handling an approval must clear it even when its old log remains.
    const attentionCounts = await Promise.all(['pending', 'failed'].map(status =>
      db.from('ai_approval_items').select('id', { count: 'exact', head: true })
        .eq('business_id', req.businessId).eq('status', status)))
    for (const result of attentionCounts) if (result.error) throw result.error
    const pending = attentionCounts[0].count ?? 0
    const unresolvedFailures = attentionCounts[1].count ?? 0
    // The figures that matter come from the job records, so ServiceM8 quotes and bookings count too.
    const lookback = new Date(prevFrom - 120 * 86400000).toISOString()
    const radarJobIds = new Set((await pageAll(() => db.from('ai_activity_log').select('job_id').eq('business_id', req.businessId).not('job_id', 'is', null).gte('created_at', lookback)).catch(() => [])).map((r) => String(r.job_id)))
    const jobRows = await pageAll(() => db.from('jobs').select('id,status,details,scheduled_date').eq('business_id', req.businessId).gte('created_at', lookback)).catch(() => [])
    const period = (lo, hi) => {
      const a = acts.filter((x) => { const t = Date.parse(x.created_at); return t >= lo && t < hi })
      const p = preds.filter((x) => { const t = Date.parse(x.resolved_at); return t >= lo && t < hi })
      const stage = (s, outcome = 'success') => a.filter((x) => x.stage === s && x.outcome === outcome)
      const sent = stage('email_sent')
      const resp = sent.map((x) => x.detail?.responseMinutes).filter(Number.isFinite)
      const records = recordStats(jobRows, a, radarJobIds, lo, hi)
      const dur = p.filter((x) => x.model_kind === 'duration' && Number.isFinite(Number(x.error_pct)))
      const price = p.filter((x) => x.model_kind === 'pricing' && Number.isFinite(Number(x.error_pct)))
      const margins = p.filter((x) => x.model_kind === 'pricing' && Number.isFinite(x.actual?.marginExGst) && Number.isFinite(x.prediction?.margin))
      const savedMin = a.filter((x) => x.outcome === 'success').reduce((t, x) => t + (ADMIN_MINUTES[x.stage] || 0), 0)
      const avg = (xs) => (xs.length ? Math.round((xs.reduce((s, v) => s + v, 0) / xs.length) * 10) / 10 : null)
      return {
        emailsAnswered: sent.length,
        avgResponseMinutes: avg(resp),
        ...records,
        quotesApproved: a.filter((x) => x.automation === 'quote_generation' && ['approval_approved', 'approval_edited'].includes(x.stage)).length,
        adminHoursSavedEstimate: Math.round((savedMin / 60) * 10) / 10,
        durationMapePct: avg(dur.map((x) => Math.abs(Number(x.error_pct)))),
        durationSample: dur.length,
        quotingErrorPct: avg(price.map((x) => Math.abs(Number(x.error_pct)))),
        quotingSample: price.length,
        predictedMarginPct: avg(margins.map((x) => x.prediction.margin * 100)),
        actualMarginPct: avg(margins.map((x) => x.actual.marginExGst * 100)),
      }
    }
    const current = period(from, to)
    const previous = period(prevFrom, from)
    const change = Object.fromEntries(Object.keys(current).map((k) => {
      const c = current[k], p = previous[k]
      return [k, Number.isFinite(c) && Number.isFinite(p) && p !== 0 ? Math.round(((c - p) / Math.abs(p)) * 1000) / 10 : null]
    }))
    return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), current, previous, change, attention: { pendingApprovals: pending, failures: unresolvedFailures }, notes: { adminHoursSaved: 'Estimate: minutes per automated action (email 6, quote 15, booking 10).', margin: 'Actual margin needs recorded job costs; shown only where they exist.' } }
  }))

  // ---------- ML: import, summary, train, promote ----------
  let importRunning = new Set()
  async function runImport(businessId, actor) {
    if (importRunning.has(businessId)) throw fail('An import is already running', 409)
    importRunning.add(businessId)
    const started = now()
    try {
      const records = []
      if (readServiceM8List) {
        // Some ServiceM8 accounts reject the active filter on bulk lists with a 400; read unfiltered and keep active rows.
        const readActive = async (resource, optional = false) => {
          const keep = (rows) => rows.filter((r) => r.active === undefined || Number(r.active) === 1)
          try { return keep(await readServiceM8List(businessId, `/${resource}.json?$filter=` + encodeURIComponent('active eq 1'))) }
          catch (e) {
            if (optional && e.status === 403) return []
            if (e.status !== 400) throw Object.assign(e, { message: `${resource}: ${e.message}` })
            try { return keep(await readServiceM8List(businessId, `/${resource}.json`)) }
            catch (e2) { if (optional && e2.status === 403) return []; throw Object.assign(e2, { message: `${resource}: ${e2.message}` }) }
          }
        }
        const [jobs, materials, activities] = await Promise.all([readActive('job'), readActive('jobmaterial'), readActive('jobactivity', true)])
        const byJob = (rows) => rows.reduce((m, r) => (m.get(r.job_uuid) || m.set(r.job_uuid, []).get(r.job_uuid)).push(r) && m, new Map())
        const mats = byJob(materials), acts = byJob(activities)
        for (const job of jobs) {
          records.push(...pricingRecordsForJob(job, mats.get(job.uuid) || []))
          if (job.status === 'Completed') { const d = durationRecordForJob(job, mats.get(job.uuid) || [], acts.get(job.uuid) || []); if (d) records.push(d) }
        }
      }
      const logs = await pageAll(() => db.from('job_work_logs').select('job_id,user_id,start_at,end_at').eq('business_id', businessId))
      if (logs.length) {
        const ids = [...new Set(logs.map((l) => l.job_id))]
        const jobs = []
        for (let i = 0; i < ids.length; i += 200) jobs.push(...await unwrap(db.from('jobs').select('id,details').eq('business_id', businessId).in('id', ids.slice(i, i + 200))))
        records.push(...durationRecordsFromWorkLogs(logs, new Map(jobs.map((j) => [j.id, j]))))
      }
      // One row per (dataset, source, source_ref): a repeated key inside one upsert chunk is a Postgres error.
      const unique = [...new Map(records.map((r) => [`${r.dataset}|${r.source}|${r.source_ref}`, r])).values()]
      // Upsert keeps staff corrections: corrected rows are skipped. Read them once; an in() list of
      // hundreds of refs makes a URL the API gateway rejects with a bare 400.
      const corrected = new Set((await pageAll(() => db.from('ml_training_records').select('source,source_ref').eq('business_id', businessId).not('corrected_at', 'is', null))).map((r) => r.source + r.source_ref))
      for (let i = 0; i < unique.length; i += 500) {
        const chunk = unique.slice(i, i + 500).map((r) => ({ business_id: businessId, ...r }))
        const rows = chunk.filter((r) => !corrected.has(r.source + r.source_ref))
        if (rows.length) await unwrap(db.from('ml_training_records').upsert(rows, { onConflict: 'business_id,dataset,source,source_ref' }))
      }
      const quality = qualityReport(records)
      await log(businessId, { automation: 'ml_training', stage: 'data_imported', outcome: 'success', actor, summary: `Imported ${quality.pricing.lines} price lines and ${quality.duration.jobs} completed jobs (${quality.duration.verified} with verified times)`, detail: { quality, seconds: Math.round((now() - started) / 1000), servicem8: !!readServiceM8List } })
      return quality
    } catch (e) {
      await log(businessId, { automation: 'ml_training', stage: 'data_imported', outcome: 'failed', actor, summary: `Import failed: ${String(e.code || e.message || 'unexpected error').slice(0, 200)}`, detail: { code: e.code || null, message: String(e.message || '').slice(0, 500), hint: e.hint || null } }).catch(() => {})
      throw e
    } finally { importRunning.delete(businessId) }
  }

  app.post(`${base}/ml/import`, ...guard, route(async (req, res) => {
    if ((await globalControls(req.businessId)).emergency_stop) throw fail('Emergency stop is on', 409)
    // Long-running: start in the background and report through the activity log.
    runImport(req.businessId, req.userId).catch((e) => console.warn('[AI import]', e.code || e.message))
    res.status(202)
    return { started: true, servicem8: !!readServiceM8List }
  }))

  app.get(`${base}/ml/summary`, ...guard, route(async (req) => {
    const recs = await pageAll(() => db.from('ml_training_records').select('dataset,service,occurred_at,reliability,quality_flags,review_status,features,target').eq('business_id', req.businessId))
    const models = await unwrap(db.from('ml_model_versions').select('id,model_kind,version,algorithm,status,metrics,train_count,holdout_count,trained_through,promoted_at,created_at,notes').eq('business_id', req.businessId).order('created_at', { ascending: false }).limit(50))
    const preds = await pageAll(() => db.from('ml_predictions').select('model_kind,prediction,actual,error_minutes,error_pct,discrepancy_causes,resolved_at,inputs').eq('business_id', req.businessId).not('resolved_at', 'is', null).order('resolved_at'), 1000, 5000)
    const pricing = recs.filter((r) => r.dataset === 'pricing' && r.reliability === 'verified')
    const byService = {}
    for (const r of pricing) (byService[r.service] ||= []).push(r)
    const monthly = (rows) => Object.entries(rows.reduce((m, r) => { const k = r.occurred_at.slice(0, 7); (m[k] ||= []).push(r.target.priceExGst); return m }, {})).sort().map(([month, v]) => ({ month, median: v.sort((a, b) => a - b)[Math.floor(v.length / 2)], n: v.length }))
    const durationRecs = recs.filter((r) => r.dataset === 'duration')
    const verifiedDur = durationRecs.filter((r) => r.reliability === 'verified')
    const revPerHour = verifiedDur.length ? null : null // needs job value joined to verified time; filled when both exist
    return {
      counts: {
        pricingLines: pricing.length, pricingNeedsReview: recs.filter((r) => r.dataset === 'pricing' && r.review_status === 'needs_review').length,
        durationJobs: durationRecs.length, verifiedDuration: verifiedDur.length,
        scheduledOnly: durationRecs.filter((r) => (r.quality_flags || []).includes('scheduled_only')).length,
      },
      pricingByService: Object.entries(byService).map(([service, rows]) => ({ service, label: SERVICES[service]?.label || service, n: rows.length, monthly: monthly(rows) })),
      acceptanceByPrice: acceptanceByBand(recs.filter((r) => r.dataset === 'pricing').map((r) => ({ ...r, occurredAt: r.occurred_at })), fitPricing(recs.filter((r) => r.dataset === 'pricing').map((r) => ({ ...r, occurredAt: r.occurred_at })), { now: now() })),
      predictedVsActual: preds.filter((p) => p.model_kind === 'duration').map((p) => ({ predicted: p.prediction?.elapsedMin, actual: p.actual?.elapsedMin, errorPct: p.error_pct, at: p.resolved_at })),
      quotingErrors: preds.filter((p) => p.model_kind === 'pricing').map((p) => ({ errorPct: p.error_pct, at: p.resolved_at })),
      revenuePerLabourHour: revPerHour,
      models,
    }
  }))

  app.post(`${base}/ml/train`, ...guard, route(async (req) => {
    const kind = req.body?.kind === 'pricing' ? 'pricing' : 'duration'
    const g = await globalControls(req.businessId)
    if (g.emergency_stop) throw fail('Emergency stop is on', 409)
    const latest = await unwrap(db.from('ml_model_versions').select('version').eq('business_id', req.businessId).eq('model_kind', kind).order('version', { ascending: false }).limit(1))
    const version = (latest[0]?.version || 0) + 1
    let row
    if (kind === 'duration') {
      const recs = (await pageAll(() => db.from('ml_training_records').select('occurred_at,features,target,reliability').eq('business_id', req.businessId).eq('dataset', 'duration').eq('reliability', 'verified'))).map((r) => ({ ...r, occurredAt: r.occurred_at }))
      const active = await activeModel(req.businessId, 'duration')
      const pp = priorParams(await pricingConfig(req.businessId))
      const result = trainDuration(recs, { active: active ? { ...active.params, version: active.version } : null, prior: priorModel(pp.rates, pp.setupMin, pp.baseCrew) })
      if (result.status !== 'trained') {
        await log(req.businessId, { automation: 'ml_training', stage: 'training_skipped', outcome: 'skipped', actor: req.userId, summary: result.message })
        return result
      }
      row = { business_id: req.businessId, model_kind: 'duration', version, algorithm: result.candidate.algorithm, params: { ...result.candidate, version }, metrics: { holdout: result.metrics, comparison: result.comparison, alpha: result.alpha }, train_count: result.trainCount, holdout_count: result.holdoutCount, trained_through: result.trainedThrough, notes: result.message }
      const saved = (await unwrap(db.from('ml_model_versions').insert(row).select('id').maybeSingle()))
      let promoted = false
      if (result.promote) { await unwrap(db.rpc('promote_ml_model', { p_business: req.businessId, p_id: saved.id, p_actor: 'auto:holdout' })); promoted = true }
      await log(req.businessId, { automation: 'ml_training', stage: 'model_trained', outcome: 'success', actor: req.userId, summary: `Duration v${version} (${row.algorithm}): ${result.message}`, detail: { promoted, mae: result.metrics?.labour?.mae ?? null } })
      return { ...result, version, promoted, id: saved.id }
    }
    const recs = await pricingRecords(req.businessId)
    const model = fitPricing(recs, { now: now() })
    const n = recs.length
    row = { business_id: req.businessId, model_kind: 'pricing', version, algorithm: model.algorithm, params: model, metrics: { services: Object.fromEntries(Object.entries(model.services).map(([k, v]) => [k, { n: v.n, method: v.method, confidence: v.confidence }])) }, train_count: n, holdout_count: 0, trained_through: recs.at(-1)?.occurredAt || null, notes: 'Pricing estimates are refit on demand; this version records the snapshot.' }
    const saved = await unwrap(db.from('ml_model_versions').insert(row).select('id').maybeSingle())
    await log(req.businessId, { automation: 'ml_training', stage: 'model_trained', outcome: 'success', actor: req.userId, summary: `Pricing snapshot v${version} from ${n} price lines` })
    return { status: 'trained', version, id: saved.id, services: row.metrics.services }
  }))

  app.post(`${base}/ml/models/:id/promote`, ...guard, route(async (req) => {
    const { data, error } = await db.rpc('promote_ml_model', { p_business: req.businessId, p_id: req.params.id, p_actor: req.userId })
    if (error) throw fail(error.message.includes('not found') ? 'Model version not found' : 'This version cannot be activated', 409)
    return { model: data }
  }))

  app.patch(`${base}/ml/records/:id`, ...guard, route(async (req) => {
    const b = req.body || {}
    const patch = { corrected_by: req.userId, corrected_at: new Date(now()).toISOString(), review_status: 'reviewed' }
    if (['verified', 'unverified', 'excluded'].includes(b.reliability)) patch.reliability = b.reliability
    if (b.target && typeof b.target === 'object') patch.target = b.target
    if (b.features && typeof b.features === 'object') patch.features = b.features
    const rows = await unwrap(db.from('ml_training_records').update(patch).eq('business_id', req.businessId).eq('id', req.params.id).select('id'))
    if (!rows.length) throw fail('Record not found', 404)
    await log(req.businessId, { automation: 'ml_training', stage: 'record_corrected', outcome: 'success', actor: req.userId, summary: 'Training record corrected by staff' })
    return { ok: true }
  }))

  // Record an actual outcome against a prediction (called when a job completes).
  app.post(`${base}/ml/outcome`, ...guard, route(async (req) => {
    const b = req.body || {}
    const pred = await unwrap(db.from('ml_predictions').select('*').eq('business_id', req.businessId).eq('id', String(b.predictionId || '')).maybeSingle())
    if (!pred) throw fail('Prediction not found', 404)
    const actual = { elapsedMin: Number(b.elapsedMin), labourMin: Number(b.labourMin) || null, crew: Number(b.crew) || null, extraWork: !!b.extraWork, weatherDelay: !!b.weatherDelay, accessIssue: !!b.accessIssue }
    if (!(actual.elapsedMin > 0)) throw fail('Actual elapsed minutes are required')
    const cmp = compareOutcome(pred.prediction, actual)
    await unwrap(db.from('ml_predictions').update({ actual, error_minutes: cmp.errorMinutes, error_pct: cmp.errorPct, discrepancy_causes: cmp.causes, resolved_at: new Date(now()).toISOString() }).eq('id', pred.id).eq('business_id', req.businessId))
    await log(req.businessId, { automation: 'duration_prediction', stage: 'outcome_recorded', outcome: cmp.significant ? 'escalated' : 'success', job_id: pred.job_id, actor: req.userId, summary: `Predicted ${pred.prediction.elapsedMin} min, actual ${actual.elapsedMin} min (${cmp.errorPct > 0 ? '+' : ''}${cmp.errorPct}%)`, detail: cmp })
    return cmp
  }))

  // ---------- property measurements ----------
  const SURFACES = ['building_footprint', 'wall', 'roof', 'driveway', 'path', 'deck', 'fence', 'gutter', 'window', 'detached_building', 'patio', 'other']
  app.get(`${base}/measurements`, ...guard, route(async (req) => {
    let q = db.from('property_measurements').select('*, property_surfaces(*)').eq('business_id', req.businessId).order('updated_at', { ascending: false }).limit(50)
    if (req.query.customerId) q = q.eq('customer_id', String(req.query.customerId))
    if (req.query.address) q = q.ilike('address', `%${String(req.query.address).replace(/[\\%_]/g, (c) => '\\' + c).slice(0, 120)}%`)
    return { items: await unwrap(q) }
  }))
  app.post(`${base}/measurements`, ...guard, route(async (req) => {
    const b = req.body || {}
    if (!b.address || String(b.address).length > 300) throw fail('Address is required')
    const row = { business_id: req.businessId, customer_id: b.customerId || null, address: String(b.address), lat: Number.isFinite(b.lat) ? b.lat : null, lng: Number.isFinite(b.lng) ? b.lng : null, storeys: b.storeys ? Math.round(b.storeys) : null, roof_complexity: b.roofComplexity || null, access: b.access || null, slope: b.slope || null, notes: b.notes ? String(b.notes).slice(0, 1000) : null, created_by: req.userId }
    const saved = await unwrap(db.from('property_measurements').insert(row).select('*').maybeSingle())
    await log(req.businessId, { automation: 'property_measurement', stage: 'measurement_created', outcome: 'success', customer_id: row.customer_id, actor: req.userId, summary: 'Property measurement started' })
    return { item: saved }
  }))
  app.post(`${base}/measurements/:id/surfaces`, ...guard, route(async (req) => {
    const b = req.body || {}
    if (!SURFACES.includes(b.surface)) throw fail('Unknown surface')
    if (!['m2', 'm', 'count'].includes(b.unit)) throw fail('Unit must be m2, m or count')
    if (!['measured', 'estimated', 'unknown'].includes(b.provenance)) throw fail('Say whether the value is measured, estimated or unknown')
    const qty = b.provenance === 'unknown' ? null : Number(b.quantity)
    if (b.provenance !== 'unknown' && !(qty >= 0)) throw fail('Quantity must be a positive number')
    const m = await unwrap(db.from('property_measurements').select('id').eq('business_id', req.businessId).eq('id', req.params.id).maybeSingle())
    if (!m) throw fail('Measurement not found', 404)
    const verified = b.provenance === 'measured' && b.verify === true
    const row = { business_id: req.businessId, measurement_id: m.id, surface: b.surface, service: isKnownService(b.service) ? b.service : null, quantity: qty, unit: b.unit, provenance: b.provenance, source: b.source || 'manual_map', geometry: b.geometry && typeof b.geometry === 'object' ? b.geometry : null, verified_by: verified ? req.userId : null, verified_at: verified ? new Date(now()).toISOString() : null, training_permitted: verified && b.source !== 'manual_google' }
    const saved = await unwrap(db.from('property_surfaces').insert(row).select('*').maybeSingle())
    await unwrap(db.from('property_measurements').update({ updated_at: new Date(now()).toISOString() }).eq('id', m.id).eq('business_id', req.businessId))
    if (b.provenance !== 'measured') await enqueueApproval(req.businessId, { kind: 'measurement', automation: 'property_measurement', idempotency_key: `surface:${saved.id}`, priority: 'low', title: `${b.surface.replace('_', ' ')} is ${b.provenance}`, reason: 'Not a verified measurement: check on the map before quoting', confidence: b.provenance === 'estimated' ? 0.5 : 0, payload: { measurementId: m.id, surfaceId: saved.id, surface: b.surface, quantity: qty, unit: b.unit } })
    return { item: saved }
  }))
  app.patch(`${base}/surfaces/:id`, ...guard, route(async (req) => {
    const b = req.body || {}
    const patch = { updated_at: new Date(now()).toISOString() }
    if (b.quantity != null) { const q = Number(b.quantity); if (!(q >= 0)) throw fail('Quantity must be positive'); patch.quantity = q }
    if (b.geometry && typeof b.geometry === 'object') patch.geometry = b.geometry
    if (b.verify === true) { patch.provenance = 'measured'; patch.verified_by = req.userId; patch.verified_at = new Date(now()).toISOString(); patch.training_permitted = b.source !== 'manual_google' }
    const rows = await unwrap(db.from('property_surfaces').update(patch).eq('business_id', req.businessId).eq('id', req.params.id).select('*'))
    if (!rows.length) throw fail('Surface not found', 404)
    return { item: rows[0] }
  }))

  // ---------- email assistant ----------
  async function styleExamples(businessId) {
    const rows = await unwrap(db.from('emails').select('body_text,subject').eq('business_id', businessId).eq('direction', 'sent').not('customer_id', 'is', null).order('sent_at', { ascending: false }).limit(25))
    // Short, personal replies only: skip automated quote/invoice templates and bulk outreach.
    return rows.map((r) => (r.body_text || '').split(/\nOn .+wrote:/)[0].trim()).filter((t) => t.length > 60 && t.length < 1500 && !/sm8\.link|Please find (a copy|your quote)|unsubscribe/i.test(t)).slice(0, 4)
  }

  async function triageEmail(businessId, emailId, { regenerate = false } = {}) {
    const g = await globalControls(businessId)
    const setting = (await settingsMap(businessId)).email_assistant
    if (g.emergency_stop || !setting.enabled) return { skipped: true }
    const email = await unwrap(db.from('emails').select('*').eq('business_id', businessId).eq('id', emailId).maybeSingle())
    if (!email || email.direction !== 'received') return { skipped: true }
    const customer = email.customer_id ? await unwrap(db.from('customers').select('id,name,address').eq('business_id', businessId).eq('id', email.customer_id).maybeSingle()) : null
    const thread = email.thread_id ? await unwrap(db.from('emails').select('direction,sent_at,body_text,snippet').eq('business_id', businessId).eq('thread_id', email.thread_id).lt('sent_at', email.sent_at).order('sent_at').limit(10)) : []
    const t = await assistant.triage({
      subject: email.subject || '', from: email.from_address || '', bodyText: email.body_text || email.snippet || '',
      thread: thread.map((m) => ({ direction: m.direction, sentAt: m.sent_at, text: m.body_text || m.snippet || '' })), customer,
    })
    await unwrap(db.from('ai_email_triage').upsert({ business_id: businessId, email_id: email.id, category: t.category, confidence: t.confidence, extracted: t.extracted, missing_fields: t.missingFields, escalation_reasons: t.escalations, injection_suspected: t.injectionSuspected, model: t.model, prompt_version: t.promptVersion }, { onConflict: 'business_id,email_id,prompt_version' }))
    await log(businessId, { automation: 'email_assistant', stage: 'email_classified', outcome: 'success', email_id: email.id, customer_id: email.customer_id, summary: `${t.category.replace('_', ' ')} (${Math.round(t.confidence * 100)}%): ${t.summary}`, detail: { escalations: t.escalations, missing: t.missingFields } })
    if (t.category === 'spam') return { triage: t }
    // Facts the draft may use. Prices and slots only ever come from Duet's engines.
    const facts = { business: 'Nova Exterior', phone: '022 091 1825', services_requested: t.extracted.services, missing_information: t.missingFields, note: 'No prices or booking times have been calculated yet for this email.' }
    const decision = decide({ global: g, setting, confidence: t.confidence, escalations: t.escalations, category: t.category })
    const sender = (await unwrap(db.from('email_accounts').select('email_address').eq('id', email.account_id).maybeSingle()))?.email_address || 'Nova Exterior'
    const firstName = (t.extracted.customer?.name || customer?.name || '').split(' ')[0] || null
    let d = null
    if (decision.action !== 'blocked') {
      d = await assistant.draft({ triage: t, customerFirstName: firstName, senderName: /luca/i.test(sender) ? 'Luca' : 'Elliot', facts, styleExamples: await styleExamples(businessId), incomingText: email.body_text || email.snippet || '', subject: email.subject || '' })
    }
    const reasons = [...decision.reasons, ...(d?.needsHuman ? [d.needsHumanReason || 'Assistant asked for a human'] : [])]
    // Sending without a person is not wired in this release: execute/shadow both land in the inbox.
    if (decision.action === 'execute' && !d?.needsHuman && process.env.AI_ALLOW_AUTONOMOUS_SEND !== '1') reasons.push('Autonomous sending is disabled on this server (AI_ALLOW_AUTONOMOUS_SEND)')
    const key = `email-draft:${email.id}${regenerate ? ':' + now() : ''}`
    await enqueueApproval(businessId, {
      kind: t.escalations.includes('complaint') ? 'complaint' : 'email_draft', automation: 'email_assistant', idempotency_key: key,
      priority: decision.priority, title: `Reply to ${firstName || email.from_address || 'customer'}: ${email.subject || '(no subject)'}`.slice(0, 200),
      reason: reasons.join('; '), confidence: t.confidence, customer_id: email.customer_id, email_id: email.id,
      payload: { to: email.from_address, subject: d?.subject || `Re: ${email.subject || ''}`, bodyText: d?.body || '', threadId: email.thread_id, inReplyTo: email.provider_message_id, triage: { category: t.category, summary: t.summary, extracted: t.extracted, missing: t.missingFields, escalations: t.escalations }, unsupportedClaims: d?.unsupportedClaims || [], policyAction: decision.action },
    })
    return { triage: t, decision }
  }

  app.post(`${base}/email/triage/:emailId`, ...guard, route(async (req) => {
    if (!aiTriageOn()) throw fail('Paid AI is off (DUET_AI_PROVIDER); replies are read by a person and new enquiries get the intake link', 501)
    return triageEmail(req.businessId, req.params.emailId)
  }))

  // Background worker: triage new inbound customer email for businesses with the assistant on.
  let ticking = false
  const aiTriageOn = () => !!journeys?.deps?.ai?.enabled('triage')
  async function tick() {
    if (ticking || !aiTriageOn()) return
    ticking = true
    try {
      const enabled = await unwrap(db.from('ai_automation_settings').select('business_id').eq('automation', 'email_assistant').eq('enabled', true).limit(500))
      for (const { business_id: businessId } of enabled) {
        const since = new Date(now() - 3 * 86400000).toISOString()
        const recent = await unwrap(db.from('emails').select('id').eq('business_id', businessId).eq('direction', 'received').gte('sent_at', since).order('sent_at').limit(50))
        if (!recent.length) continue
        const done = new Set((await unwrap(db.from('ai_email_triage').select('email_id').eq('business_id', businessId).in('email_id', recent.map((r) => r.id)))).map((r) => r.email_id))
        for (const r of recent.filter((x) => !done.has(x.id)).slice(0, 10)) {
          await triageEmail(businessId, r.id).catch(async (e) => {
            await log(businessId, { automation: 'email_assistant', stage: 'email_classified', outcome: 'failed', email_id: r.id, summary: `Could not process email: ${e.code || 'error'}` }).catch(() => {})
          })
        }
      }
    } catch (e) { console.warn('[AI email worker]', e.code || e.message) } finally { ticking = false }
  }
  const journeys = installJourneyRoutes(app, { db, base, guard, route, requireBusiness, globalControls, settingsMap, log, enqueueApproval, now, assistant, recommend, readServiceM8List, getValidAccessToken, gmail, salesPlatform, frontendOrigin, weatherFetch, styleExamples, sendNotification, workerPollMs, decideApproval, deps: journeyDeps })
  let timer = null
  // Inbound email triage keeps its two-minute poll; lead events and due journeys run on the durable worker
  // (outbox claims, leases, immediate wake from the DB trigger, 15 s recovery poll).
  if (startWorkers) { timer = setInterval(() => journeys.tick(), 120000); timer.unref?.(); journeys.worker.start() }

  return { tick, triageEmail, runImport, recommend, journeys, worker: journeys.worker, stop: () => { if (timer) clearInterval(timer); journeys.worker.stop() } }
}
