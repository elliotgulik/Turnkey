// Duet AI, part 2: the end-to-end journey API, readiness and activation, crew
// profiles, the measurement validation set, bookings, and the worker that
// feeds new customer emails into the journey engine.
import { createJourneyEngine } from './ai/journey.js'
import { createJourneyDeps } from './ai/journeyDeps.js'
import { readiness, LOCKED_ESCALATIONS, FORCED_ESCALATIONS, DEFAULT_RULES } from './ai/automationPolicy.js'
import { compareOutcome } from './ai/durationModel.js'
import { durationRecordsFromWorkLogs } from './ai/historicalImport.js'
import { SERVICE_TOLERANCE_PCT } from './ai/propertyAssessment.js'
import { createValidation } from './ai/validation.js'
import { leadFromJob, isNewLeadJob, verifyWebhookSecret } from './ai/leadIntake.js'

const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }
const fail = (message, status = 400) => Object.assign(new Error(message), { status })

export function installJourneyRoutes(app, h) {
  const { db, base, guard, route, globalControls, settingsMap, log, enqueueApproval, now } = h
  const deps = h.deps || createJourneyDeps({ db, assistant: h.assistant, recommend: h.recommend, globalControls, settingsMap, log, enqueueApproval, now, getValidAccessToken: h.getValidAccessToken, gmail: h.gmail, salesPlatform: h.salesPlatform, frontendOrigin: h.frontendOrigin, weatherFetch: h.weatherFetch, fetchImpl: h.fetchImpl, styleExamples: h.styleExamples })
  const engine = createJourneyEngine(deps)
  const owner = (req) => { if (req.businessRole !== 'owner') throw fail('Only an owner can do this', 403) }

  // ---------- readiness and activation ----------
  async function readinessFor(businessId) {
    const [g, settings, accts, sm8, staff, validation] = await Promise.all([
      globalControls(businessId), settingsMap(businessId),
      unwrap(db.from('email_accounts').select('id,email_address,status,user_id').eq('business_id', businessId).eq('provider', 'gmail')),
      h.salesPlatform?.connection ? h.salesPlatform.connection(businessId).catch(() => null) : null,
      unwrap(db.from('ai_staff_profiles').select('staff_key', { count: 'exact', head: true }).eq('business_id', businessId).eq('active', true)),
      deps.validation.latest(businessId),
    ])
    const services = validation?.report?.services || {}
    const demonstrated = Object.entries(services).filter(([, s]) => s.verdict === 'demonstrated').map(([k]) => k)
    const ctx = {
      global: g, settings,
      env: { anthropicKey: !!process.env.ANTHROPIC_API_KEY, linzKey: deps.linz.configured(), basemapsKey: !!process.env.LINZ_BASEMAPS_KEY, liveLock: process.env.AI_LIVE_ACTIONS_LOCK === '1' },
      senderConnected: accts.some((a) => a.status !== 'needs_reconnect'), servicem8Connected: !!sm8, staffProfiles: staff?.length ?? 0,
      validation: { evaluated: !!validation, meetsTolerance: demonstrated.length > 0, demonstratedServices: demonstrated, runId: validation?.id || null, finishedAt: validation?.finished_at || null, sampleSize: validation?.sample_size || 0 },
    }
    const r = readiness(ctx)
    const rules = { ...DEFAULT_RULES, ...(settings.email_assistant?.rules || {}) }
    const snapshot = {
      takenAt: new Date(now()).toISOString(),
      eligible: {
        services: demonstrated, jobTypes: 'residential only' + (rules.autoBookCommercial ? ' and commercial' : ''),
        maxAutoQuoteInclGst: rules.maxAutoQuoteInclGst, maxAutoBookingValueInclGst: rules.maxAutoBookingValueInclGst,
        minConfidence: rules.autonomousMinConfidence, maxUncertaintyPct: rules.maxAutoUncertaintyPct, requireValidatedMeasurement: rules.requireValidatedMeasurement,
      },
      alwaysEscalated: [...LOCKED_ESCALATIONS, ...Object.keys(FORCED_ESCALATIONS).filter((k) => !LOCKED_ESCALATIONS.includes(k) && g.escalation_rules?.[k] !== false)],
      modes: Object.fromEntries(Object.entries(settings).map(([k, s]) => [k, { enabled: s.enabled, mode: s.mode }])),
      global: { target_margin: g.target_margin, shadow_mode: g.shadow_mode, monthly_spend_limit_nzd: g.monthly_spend_limit_nzd, sender_user_id: g.sender_user_id },
      validation: ctx.validation, crew: ctx.staffProfiles,
    }
    return { ...r, snapshot, live: !!g.live_actions_enabled, activatedAt: g.activated_at, activatedBy: g.activated_by }
  }
  app.get(`${base}/readiness`, ...guard, route((req) => readinessFor(req.businessId)))

  app.post(`${base}/activate`, ...guard, route(async (req) => {
    owner(req)
    const enabled = req.body?.enabled === true
    const r = await readinessFor(req.businessId)
    if (enabled && !r.ready) throw fail(`Not ready: ${r.blockers.map((b) => b.label).join('; ')}`, 409)
    if (enabled && req.body?.confirm !== 'ACTIVATE') throw fail('Type ACTIVATE to confirm you have reviewed the settings and validation results')
    const { data, error } = await db.rpc('activate_ai_live_actions', { p_business: req.businessId, p_actor: req.userId, p_enabled: enabled, p_snapshot: enabled ? r.snapshot : null })
    if (error) throw error
    return { ok: true, live: data?.live_actions_enabled, snapshot: data?.activation_snapshot }
  }))

  app.put(`${base}/escalation-rules`, ...guard, route(async (req) => {
    owner(req)
    const g = await globalControls(req.businessId)
    const rules = { ...(g.escalation_rules || {}) }
    for (const [k, v] of Object.entries(req.body?.rules || {})) {
      if (!(k in FORCED_ESCALATIONS)) continue
      if (LOCKED_ESCALATIONS.includes(k) && v === false) throw fail(`${k} always escalates and cannot be switched off`)
      rules[k] = v !== false
    }
    await unwrap(db.from('ai_global_controls').upsert({ business_id: req.businessId, escalation_rules: rules, updated_at: new Date(now()).toISOString() }, { onConflict: 'business_id' }))
    await log(req.businessId, { automation: 'global', stage: 'settings_changed', actor: req.userId, summary: `Escalation rules: ${Object.entries(rules).map(([k, v]) => `${k} ${v ? 'on' : 'off'}`).join(', ')}` })
    return { rules, locked: LOCKED_ESCALATIONS }
  }))

  app.put(`${base}/sender`, ...guard, route(async (req) => {
    owner(req)
    const userId = req.body?.userId ? String(req.body.userId) : null
    if (userId) { const a = await unwrap(db.from('email_accounts').select('id').eq('business_id', req.businessId).eq('user_id', userId).eq('provider', 'gmail').limit(1)); if (!a.length) throw fail('That user has no connected Gmail account') }
    await unwrap(db.from('ai_global_controls').upsert({ business_id: req.businessId, sender_user_id: userId, updated_at: new Date(now()).toISOString() }, { onConflict: 'business_id' }))
    return { ok: true }
  }))

  app.put(`${base}/spend-limit`, ...guard, route(async (req) => {
    owner(req)
    const v = Number(req.body?.monthlyNzd)
    if (!(v >= 0 && v <= 5000)) throw fail('Monthly limit must be between $0 and $5,000')
    await unwrap(db.from('ai_global_controls').upsert({ business_id: req.businessId, monthly_spend_limit_nzd: v, updated_at: new Date(now()).toISOString() }, { onConflict: 'business_id' }))
    return { ok: true }
  }))
  app.get(`${base}/spend`, ...guard, route(async (req) => ({ monthNzd: Math.round(await deps.monthSpend(req.businessId) * 100) / 100, limitNzd: (await globalControls(req.businessId)).monthly_spend_limit_nzd })))

  // ---------- journeys ----------
  app.get(`${base}/journeys`, ...guard, route(async (req) => {
    let q = db.from('ai_journeys').select('id,state,channel,customer_id,job_id,quote_id,email_address,waiting_on,blocked_reason,next_action_at,created_at,updated_at,data').eq('business_id', req.businessId).order('updated_at', { ascending: false }).limit(200)
    if (req.query.state === 'open') q = q.not('state', 'in', '("closed","declined")')
    else if (req.query.state) q = q.eq('state', String(req.query.state))
    const rows = await unwrap(q)
    return { items: rows.map(summary) }
  }))
  app.get(`${base}/journeys/:id`, ...guard, route(async (req) => {
    const j = await unwrap(db.from('ai_journeys').select('*').eq('business_id', req.businessId).eq('id', req.params.id).maybeSingle())
    if (!j) throw fail('Journey not found', 404)
    const [activity, approvals, bookings] = await Promise.all([
      unwrap(db.from('ai_activity_log').select('*').eq('business_id', req.businessId).eq('journey_id', j.id).order('created_at', { ascending: false }).limit(100)),
      unwrap(db.from('ai_approval_items').select('id,kind,status,title,reason,created_at,decided_at').eq('business_id', req.businessId).eq('journey_id', j.id).order('created_at', { ascending: false })),
      unwrap(db.from('ai_bookings').select('*').eq('business_id', req.businessId).eq('journey_id', j.id)),
    ])
    return { journey: redact(j), activity, approvals, bookings }
  }))
  app.post(`${base}/journeys/start`, ...guard, route(async (req) => {
    const email = await unwrap(db.from('emails').select('*').eq('business_id', req.businessId).eq('id', String(req.body?.emailId || '')).maybeSingle())
    if (!email || email.direction !== 'received') throw fail('Choose a received customer email')
    const r = await engine.onInboundEmail(req.businessId, email)
    return { journey: summary(r.journey), duplicate: !!r.duplicate }
  }))
  app.post(`${base}/journeys/:id/takeover`, ...guard, route(async (req) => {
    const j = await deps.store.getJourney(req.params.id)
    if (!j || j.business_id !== req.businessId) throw fail('Journey not found', 404)
    j.data = { ...(j.data || {}), resumeState: ['escalated', 'failed'].includes(j.state) ? j.data?.resumeState : j.state, takenOverBy: req.userId }
    await deps.store.saveJourney(Object.assign(j, { state: 'escalated', waiting_on: 'approval', blocked_reason: 'Taken over by staff', next_action_at: null }))
    await log(req.businessId, { automation: 'email_assistant', stage: 'journey_takeover', outcome: 'info', actor: req.userId, journey_id: j.id, summary: 'A person took over this enquiry' })
    return { journey: summary(j) }
  }))
  app.post(`${base}/journeys/:id/resume`, ...guard, route(async (req) => {
    const j = await deps.store.getJourney(req.params.id)
    if (!j || j.business_id !== req.businessId) throw fail('Journey not found', 404)
    if (['escalated', 'failed'].includes(j.state)) j.state = j.data?.resumeState || 'identified'
    j.data = { ...(j.data || {}), resumeState: null, failures: 0, pendingAction: null }
    await deps.store.saveJourney(Object.assign(j, { waiting_on: null, blocked_reason: null, next_action_at: new Date(now()).toISOString() }))
    await log(req.businessId, { automation: 'email_assistant', stage: 'journey_resumed', outcome: 'info', actor: req.userId, journey_id: j.id, summary: `Resumed at ${j.state}` })
    await engine.advance(j)
    return { journey: summary(j) }
  }))
  app.post(`${base}/journeys/:id/close`, ...guard, route(async (req) => {
    const j = await deps.store.getJourney(req.params.id)
    if (!j || j.business_id !== req.businessId) throw fail('Journey not found', 404)
    await deps.store.saveJourney(Object.assign(j, { state: 'closed', waiting_on: null, next_action_at: null, blocked_reason: String(req.body?.reason || 'Closed by staff').slice(0, 200) }))
    return { journey: summary(j) }
  }))

  // ---------- crew profiles ----------
  app.get(`${base}/staff`, ...guard, route(async (req) => ({ items: await unwrap(db.from('ai_staff_profiles').select('*').eq('business_id', req.businessId).order('display_name')) })))
  app.post(`${base}/staff/import`, ...guard, route(async (req) => {
    if (!h.readServiceM8List) throw fail('ServiceM8 is not available on this server', 501)
    const staff = await h.readServiceM8List(req.businessId, '/staff.json?$filter=' + encodeURIComponent('active eq 1'))
    const rows = staff.map((s) => ({ business_id: req.businessId, staff_key: `servicem8:${s.uuid}`, display_name: [s.first, s.last].filter(Boolean).join(' ') || s.email || s.uuid, email: s.email || null, updated_at: new Date(now()).toISOString() }))
    for (const r of rows) await unwrap(db.from('ai_staff_profiles').upsert(r, { onConflict: 'business_id,staff_key', ignoreDuplicates: true }))
    // keep names current without resetting skills
    for (const r of rows) await db.from('ai_staff_profiles').update({ display_name: r.display_name, email: r.email }).eq('business_id', req.businessId).eq('staff_key', r.staff_key)
    return { imported: rows.length }
  }))
  app.put(`${base}/staff/:key`, ...guard, route(async (req) => {
    const b = req.body || {}
    const patch = { updated_at: new Date(now()).toISOString() }
    if (Array.isArray(b.skills)) patch.skills = b.skills.map(String).filter((s) => s in SERVICE_TOLERANCE_PCT || s === 'commercial')
    for (const k of ['independent', 'roof_certified', 'has_vehicle', 'active']) if (typeof b[k] === 'boolean') patch[k] = b[k]
    if (Number.isFinite(Number(b.max_daily_minutes))) patch.max_daily_minutes = Math.max(60, Math.min(720, Number(b.max_daily_minutes)))
    if (Array.isArray(b.unavailable_days)) patch.unavailable_days = b.unavailable_days.map(String).slice(0, 60)
    const rows = await unwrap(db.from('ai_staff_profiles').update(patch).eq('business_id', req.businessId).eq('staff_key', decodeURIComponent(req.params.key)).select('*'))
    if (!rows.length) throw fail('Staff profile not found', 404)
    return { item: rows[0] }
  }))

  // ---------- validation set ----------
  app.get(`${base}/validation/properties`, ...guard, route(async (req) => ({ items: await unwrap(db.from('ai_validation_properties').select('*').eq('business_id', req.businessId).order('created_at')) })))
  app.post(`${base}/validation/properties`, ...guard, route(async (req) => {
    const b = req.body || {}
    if (!b.address || typeof b.truth !== 'object' || !Object.keys(b.truth).length) throw fail('Address and at least one verified measurement are required')
    const truth = {}
    for (const [k, v] of Object.entries(b.truth)) {
      const val = Number(v?.value ?? v)
      if (!Number.isFinite(val)) continue
      truth[k] = { value: val, source: String(v?.source || b.source || 'site_measurement').slice(0, 60), verified_by: req.userId, verified_at: new Date(now()).toISOString() }
    }
    if (!Object.keys(truth).length) throw fail('Measurements must be numbers')
    // Split assignment is deterministic from the address so re-adding never moves a property between splits.
    const split = b.split === 'development' || b.split === 'evaluation' ? b.split : hashSplit(b.address)
    const row = { business_id: req.businessId, address: String(b.address).slice(0, 200), property_type: b.propertyType ? String(b.propertyType).slice(0, 40) : null, split, truth, source_job_id: b.sourceJobId || null, notes: b.notes ? String(b.notes).slice(0, 500) : null }
    const saved = await unwrap(db.from('ai_validation_properties').upsert(row, { onConflict: 'business_id,address' }).select('*').single())
    return { item: saved }
  }))
  app.delete(`${base}/validation/properties/:id`, ...guard, route(async (req) => { await unwrap(db.from('ai_validation_properties').delete().eq('business_id', req.businessId).eq('id', req.params.id)); return { ok: true } }))
  app.post(`${base}/validation/run`, ...guard, route(async (req) => {
    if (!deps.linz.configured()) throw fail('LINZ_API_KEY is not set on the backend', 501)
    const split = req.body?.split === 'development' ? 'development' : 'evaluation'
    const quoteFn = async (quantities) => {
      const lines = []
      if (quantities.perimeter_m != null) lines.push({ service: 'house_wash', quantity: Number(quantities.perimeter_m?.value ?? quantities.perimeter_m), status: 'measured' })
      if (quantities.roof_footprint_m2 != null || quantities.footprint_m2 != null) lines.push({ service: 'roof_treatment', quantity: Number((quantities.roof_footprint_m2 ?? quantities.footprint_m2)?.value ?? (quantities.roof_footprint_m2 ?? quantities.footprint_m2)) / Math.cos(20 * Math.PI / 180), status: 'measured' })
      if (quantities.driveway_m2 != null) lines.push({ service: 'driveway', quantity: Number(quantities.driveway_m2?.value ?? quantities.driveway_m2), status: 'measured' })
      if (!lines.length) return { ok: false }
      return deps.quote.build({ businessId: req.businessId, lines, storeys: Number(quantities.storeys?.value ?? quantities.storeys) || 1, access: 'standard' })
    }
    const { id, report } = await createValidation({ db, assessor: deps.assessor, quoteFn, now }).run(req.businessId, { split, createdBy: req.userId })
    await log(req.businessId, { automation: 'property_measurement', stage: 'validation_run', outcome: 'success', actor: req.userId, summary: `${split} validation on ${report.sampleSize} properties: ${Object.entries(report.services).filter(([, s]) => s.verdict === 'demonstrated').map(([k]) => k).join(', ') || 'nothing demonstrated yet'}` })
    return { id, report }
  }))
  app.get(`${base}/validation/latest`, ...guard, route(async (req) => {
    const rows = await unwrap(db.from('ai_validation_runs').select('*').eq('business_id', req.businessId).order('finished_at', { ascending: false }).limit(10))
    return { runs: rows, tolerances: SERVICE_TOLERANCE_PCT }
  }))

  // ---------- bookings ----------
  app.get(`${base}/bookings`, ...guard, route(async (req) => ({ items: await unwrap(db.from('ai_bookings').select('*').eq('business_id', req.businessId).gte('start_utc', new Date(now() - 7 * 86400000).toISOString()).order('start_utc')) })))

  // ---------- manual assess (for staff to check a property) ----------
  app.post(`${base}/assess`, ...guard, route(async (req) => {
    if (!deps.linz.configured()) throw fail('LINZ_API_KEY is not set on the backend', 501)
    const address = String(req.body?.address || '').slice(0, 200)
    if (!address) throw fail('Address is required')
    const requested = Array.isArray(req.body?.services) ? req.body.services.filter((s) => s in SERVICE_TOLERANCE_PCT || s === 'commercial') : Object.keys(SERVICE_TOLERANCE_PCT)
    return deps.assessor.run({ businessId: req.businessId, address, requested, customerAnswers: req.body?.answers || {} })
  }))

  // ---------- outcomes from completed jobs ----------
  async function captureOutcomes(businessId) {
    const journeys = await unwrap(db.from('ai_journeys').select('id,job_id,data').eq('business_id', businessId).eq('state', 'confirmed').not('job_id', 'is', null).limit(200))
    if (!journeys.length) return 0
    const ids = journeys.map((j) => j.job_id)
    const [logs, jobs, existing] = await Promise.all([
      unwrap(db.from('job_work_logs').select('job_id,user_id,start_at,end_at').eq('business_id', businessId).in('job_id', ids)),
      unwrap(db.from('jobs').select('id,details,status').eq('business_id', businessId).in('id', ids)),
      unwrap(db.from('ml_predictions').select('job_id').eq('business_id', businessId).eq('model_kind', 'duration').in('job_id', ids.map(String)).not('resolved_at', 'is', null)),
    ])
    const done = new Set(existing.map((e) => e.job_id))
    const records = durationRecordsFromWorkLogs(logs, new Map(jobs.map((j) => [j.id, j])))
    let n = 0
    for (const j of journeys) {
      if (done.has(String(j.job_id))) continue
      const rec = records.find((r) => r.source_ref === String(j.job_id))
      const pred = j.data?.quote?.duration
      if (!rec || !pred || rec.reliability === 'excluded') continue
      const actual = { elapsedMin: rec.target.elapsedMin, labourMin: rec.target.labourMin, crew: rec.features.crew }
      const cmp = compareOutcome(pred, actual)
      const job = jobs.find((x) => x.id === j.job_id)
      await unwrap(db.from('ml_predictions').insert({ business_id: businessId, model_kind: 'duration', job_id: String(j.job_id), inputs: { lines: (j.data.quote.lines || []).map((l) => ({ service: l.service, quantity: l.quantity, status: l.status })), storeys: j.data.assessment?.attributes?.storeys?.value ?? null, source: 'duet_journey' }, prediction: pred, actual: { ...actual, quotedScope: (j.data.quote.lines || []).map((l) => l.service), finalScope: (job?.details?.services || []).map((s) => s.svc || s.name), scopeChanged: (job?.details?.services || []).length !== (j.data.quote.lines || []).length }, error_minutes: cmp.errorMinutes, error_pct: cmp.errorPct, discrepancy_causes: cmp.causes, resolved_at: new Date(now()).toISOString() }))
      await log(businessId, { automation: 'duration_prediction', stage: 'outcome_recorded', outcome: cmp.significant ? 'escalated' : 'success', job_id: String(j.job_id), journey_id: j.id, summary: `Predicted ${pred.elapsedMin} min, actual ${actual.elapsedMin} min from crew timesheets (${cmp.errorPct > 0 ? '+' : ''}${cmp.errorPct}%)` })
      n++
    }
    return n
  }
  app.post(`${base}/outcomes/capture`, ...guard, route(async (req) => ({ captured: await captureOutcomes(req.businessId) })))

  // ---------- instant lead intake ----------
  // Called by the Supabase trigger in 20261216090000_duet_lead_webhook.sql the
  // moment a jobs row with status 'new' is inserted. The body carries ids only;
  // the lead itself is read here with the service key. Secret per business.
  // ---------- one-call quote-and-transfer workflow ----------
  // POST starts (or resumes) a run and answers at once; the stages continue in
  // the background. GET reports which of quote saved / transfer queued /
  // transfer verified / customer message sent are actually true.
  app.post(`${base}/quote-workflow`, ...guard, route(async (req, res) => {
    const jobId = String(req.body?.jobId || '')
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) throw fail('jobId is required')
    const out = await deps.workflow.start({ businessId: req.businessId, jobId, inputs: req.body?.inputs || {}, fresh: req.body?.fresh === true })
    res.status(202)
    return out
  }))
  app.get(`${base}/quote-workflow/:runId`, ...guard, route((req) => deps.workflow.status({ businessId: req.businessId, runId: String(req.params.runId) })))
  app.post(`${base}/quote-workflow/:runId/resume`, ...guard, route(async (req, res) => {
    const out = await deps.workflow.resume({ businessId: req.businessId, runId: String(req.params.runId), inputs: req.body?.inputs || {} })
    res.status(202)
    return out
  }))

  app.post(`${base}/leads/webhook`, route(async (req, res) => {
    const businessId = String(req.body?.business_id || '')
    const jobId = String(req.body?.job_id || '')
    if (!businessId || !jobId) throw fail('business_id and job_id are required')
    const hook = await unwrap(db.from('ai_lead_webhooks').select('secret,enabled').eq('business_id', businessId).maybeSingle())
    if (!hook?.enabled || !verifyWebhookSecret(req.get('x-duet-webhook-secret'), hook.secret)) throw fail('Unauthorised', 401)
    const g = await globalControls(businessId)
    if (g.emergency_stop) return { accepted: false, reason: 'emergency_stop' }
    const settings = await settingsMap(businessId)
    if (!settings.quote_generation?.enabled) return { accepted: false, reason: 'quote_generation_disabled' }
    const job = await unwrap(db.from('jobs').select('id,business_id,customer_id,status,details,created_at,customer:customers!jobs_customer_id_fkey(id,name,email,phone,address,suburb,notes,source)').eq('business_id', businessId).eq('id', jobId).maybeSingle())
    if (!job) throw fail('Job not found', 404)
    if (!isNewLeadJob(job)) return { accepted: false, reason: 'not_a_new_lead' }
    const lead = leadFromJob(job)
    // Answer inside the trigger's 5 s budget; the journey (LINZ, pricing, drafting) runs on.
    res.status(202)
    setImmediate(() => engine.onInboundLead(businessId, lead).catch(async (e) => {
      console.warn('[AI lead webhook]', businessId, jobId, e.code || e.message)
      await log(businessId, { automation: 'quote_generation', stage: 'journey_error', outcome: 'failed', job_id: jobId, summary: `Could not process lead: ${e.code || e.message}` }).catch(() => {})
    }))
    return { accepted: true, jobId, requested: lead.requested }
  }))

  // ---------- worker ----------
  let running = false
  async function tick() {
    if (running) return
    running = true
    try {
      const enabled = await unwrap(db.from('ai_automation_settings').select('business_id').eq('automation', 'email_assistant').eq('enabled', true).limit(500))
      for (const { business_id: businessId } of enabled) {
        const g = await globalControls(businessId)
        if (g.emergency_stop) continue
        const since = new Date(now() - 3 * 86400000).toISOString()
        const recent = await unwrap(db.from('emails').select('*').eq('business_id', businessId).eq('direction', 'received').gte('sent_at', since).order('sent_at').limit(50))
        if (recent.length) {
          const handled = new Set((await unwrap(db.from('ai_email_triage').select('email_id').eq('business_id', businessId).in('email_id', recent.map((r) => r.id)))).map((r) => r.email_id))
          for (const email of recent.filter((e) => !handled.has(e.id)).slice(0, 10)) {
            if (!looksLikeCustomer(email)) { await db.from('ai_email_triage').upsert({ business_id: businessId, email_id: email.id, category: 'spam', confidence: 1, extracted: {}, missing_fields: [], escalation_reasons: [], injection_suspected: false, model: 'rule', prompt_version: 'filter-v1' }, { onConflict: 'business_id,email_id' }); continue }
            await engine.onInboundEmail(businessId, email).catch(async (e) => { await log(businessId, { automation: 'email_assistant', stage: 'journey_error', outcome: 'failed', email_id: email.id, summary: `Could not process email: ${e.code || e.message}` }).catch(() => {}) })
          }
        }
        await engine.tick(businessId).catch((e) => console.warn('[AI journeys]', businessId, e.code || e.message))
        if (new Date(now()).getUTCHours() === 14) await captureOutcomes(businessId).catch(() => {}) // ~03:00 NZDT, once per two-minute tick in that hour is cheap and idempotent
      }
    } catch (e) { console.warn('[AI journey worker]', e.code || e.message) } finally { running = false }
  }

  return { engine, deps, tick, captureOutcomes, readinessFor }
}

function looksLikeCustomer(email) {
  const from = String(email.from_address || '').toLowerCase()
  if (!from || /no-?reply|noreply|mailer-daemon|notification|newsletter|@servicem8\.com|@xero\.com|@google\.com|@stripe\.com|@facebookmail\.com/.test(from)) return false
  if (/unsubscribe|view in browser/i.test(email.body_text || '')) return false
  return true
}
function summary(j) {
  const d = j.data || {}
  return { id: j.id, state: j.state, waitingOn: j.waiting_on, blockedReason: j.blocked_reason, nextActionAt: j.next_action_at, createdAt: j.created_at, updatedAt: j.updated_at, email: j.email_address, customerId: j.customer_id, jobId: j.job_id, quoteId: j.quote_id, name: d.facts?.name || null, address: d.facts?.property_address || null, requested: d.requested || [], quoteTotalInclGst: d.quote?.customerTotalInclGst ?? null, uncertaintyPct: d.quote?.uncertaintyPct ?? null, booking: d.booking?.slot?.label || null, pendingAction: d.pendingAction ? { step: d.pendingAction.step, title: d.pendingAction.title } : null, lastTriage: d.lastTriage || null, questionsAsked: d.questions?.rounds || 0 }
}
function redact(j) {
  // Staff may see internal cost; the journey is staff-only, so return it whole, minus noisy step records.
  const { data, ...rest } = j
  const { steps, ...d } = data || {}
  return { ...rest, data: { ...d, stepCount: Object.keys(steps || {}).length } }
}
function hashSplit(address) {
  let h = 0
  for (const c of String(address).toLowerCase().replace(/\s+/g, ' ')) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return h % 5 === 0 ? 'evaluation' : h % 5 === 1 ? 'evaluation' : 'development' // 40% held out for evaluation
}
