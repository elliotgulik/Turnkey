// Duet AI, part 2: the end-to-end journey API, readiness and activation, crew
// profiles, the measurement validation set, bookings, and the worker that
// feeds new customer emails into the journey engine.
import { createJourneyEngine } from './ai/journey.js'
import { createJourneyDeps } from './ai/journeyDeps.js'
import { createDuetWorker, MAX_ATTEMPTS } from './ai/duetWorker.js'
import { installNoPaidRoutes } from './ai/noPaidRoutes.js'
import { sessionsFromCheckins, sessionsFromLocations, summariseJob, locationRowsFromStaff } from './ai/jobTime.js'
import { createQuoteReplyHandler } from './ai/quoteReplies.js'
import { createInfoReplies } from './ai/infoReplies.js'
import { createBookingReminders } from './ai/bookingReminders.js'
import { createNightlySummary } from './ai/nightlySummary.js'
import { createQuoteFollowUps, followUpSteps, sm8Wall } from './ai/quoteFollowUps.js'
import { createExternalAutomations } from './ai/externalAutomations.js'
import { createRepliedBadge } from './ai/repliedBadge.js'
import { createQuoteAnswerer } from './ai/quoteAnswers.js'
import { classifyLine } from './ai/serviceTaxonomy.js'
import { createLeadConverter } from './ai/leadConversion.js'
import { assembleStoreys, storeyPriceImpact, SIDES, STOREY_PIPELINE_VERSION } from './ai/storeys.js'
import { scoreStoreys, calibration } from './ai/storeyEval.js'
import { configuredEstimate } from './ai/sharedEngines.js'
import { readiness, LOCKED_ESCALATIONS, FORCED_ESCALATIONS, DEFAULT_RULES } from './ai/automationPolicy.js'
import { compareOutcome } from './ai/durationModel.js'
import { durationRecordsFromWorkLogs } from './ai/historicalImport.js'
import { SERVICE_TOLERANCE_PCT, estimateUnknowns, quantityFor } from './ai/propertyAssessment.js'
import { createValidation } from './ai/validation.js'
import { leadFromJob, isNewLeadJob, verifyWebhookSecret } from './ai/leadIntake.js'
import { applyQuoteChange } from './ai/quoteChanges.js'
import { createActivityFeed } from './ai/activityFeed.js'
import { createLeadProgress } from './ai/leadProgress.js'
import { createLearning } from './ai/learning.js'
import { createRecordSync } from './ai/recordSync.js'
import { createEmailRecaps } from './ai/emailRecaps.js'
import { createRadarChat } from './ai/radarChat.js'

const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }
const fail = (message, status = 400) => Object.assign(new Error(message), { status })

export function installJourneyRoutes(app, h) {
  const { db, base, guard, route, requireBusiness, globalControls, settingsMap, log, enqueueApproval, now } = h
  const deps = h.deps || createJourneyDeps({ db, assistant: h.assistant, recommend: h.recommend, globalControls, settingsMap, log, enqueueApproval, now, getValidAccessToken: h.getValidAccessToken, gmail: h.gmail, salesPlatform: h.salesPlatform, frontendOrigin: h.frontendOrigin, weatherFetch: h.weatherFetch, fetchImpl: h.fetchImpl, styleExamples: h.styleExamples })
  // A job that already has a booking coming up is never offered times again (Louise #848, 1 Jan 2027).
  if (!deps.jobBooked && h.readServiceM8List) deps.jobBooked = async (businessId, jobUuid) => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland' }).format(new Date(now()))
    const acts = await h.readServiceM8List(businessId, `/jobactivity.json?$filter=${encodeURIComponent(`job_uuid eq '${jobUuid}' and active eq 1 and activity_was_scheduled eq 1`)}`)
    return (acts || []).some((a) => String(a.start_date || '').slice(0, 10) >= today)
  }
  const engine = createJourneyEngine(deps)
  const converter = h.converter || createLeadConverter({ db, now })
  const worker = h.worker || createDuetWorker({ db, engine, converter, globalControls, settingsMap, log, sendNotification: h.sendNotification || null, now, pollMs: h.workerPollMs, version: h.version })
  const owner = (req) => { if (req.businessRole !== 'owner') throw fail('Only an owner can do this', 403) }

  // ---------- readiness and activation ----------
  async function readinessFor(businessId) {
    const [g, settings, accts, sm8, staff, validation] = await Promise.all([
      globalControls(businessId), settingsMap(businessId),
      unwrap(db.from('email_accounts').select('id,email_address,status,user_id').eq('business_id', businessId).eq('provider', 'gmail')),
      h.salesPlatform?.connection ? h.salesPlatform.connection(businessId).catch(() => null) : null,
      // Rows, not a head-only count: unwrap returns data, which is null for a head request, so the check always read 0.
      unwrap(db.from('ai_staff_profiles').select('staff_key').eq('business_id', businessId).eq('active', true)),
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
    // The 'live' item is what this call switches on, so it can't be a precondition for it.
    const pre = r.blockers.filter((b) => b.key !== 'live')
    if (enabled && pre.length) throw fail(`Not ready: ${pre.map((b) => b.label).join('; ')}`, 409)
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

  // ---------- the assistant's name ----------
  app.get(`${base}/assistant`, ...guard, route(async (req) => {
    const biz = await unwrap(db.from('businesses').select('pricing_config').eq('id', req.businessId).maybeSingle())
    return { signOff: await (deps.senderName ? deps.senderName(req.businessId) : 'Elliot'), assistant: biz?.pricing_config?.assistant || {} }
  }))
  /** Owner only: the name Radar signs customer emails with, and (optionally) a matching ServiceM8 staff record without a login. */
  app.put(`${base}/assistant`, ...guard, route(async (req) => {
    owner(req)
    const name = String(req.body?.signOff || '').trim()
    if (name && !/^[A-Za-z][A-Za-z' -]{0,39}$/.test(name)) throw fail('Use a plain first name for the sign-off')
    const biz = await unwrap(db.from('businesses').select('pricing_config').eq('id', req.businessId).maybeSingle())
    const pc = biz?.pricing_config && typeof biz.pricing_config === 'object' ? biz.pricing_config : {}
    const assistant = { ...(pc.assistant || {}), signOff: name || null, updatedAt: new Date(now()).toISOString(), updatedBy: req.userId }
    let staff = null
    if (name && req.body?.servicem8Staff && h.salesPlatform?.request) {
      const q = encodeURIComponent(`first eq '${name.replace(/'/g, '')}' and active eq 1`).replace(/%24/g, '$')
      const found = await h.salesPlatform.request(req.businessId, `/staff.json?$filter=${q}`).then((r) => (Array.isArray(r.data) ? r.data : [])).catch(() => [])
      if (found[0]?.uuid) staff = { uuid: found[0].uuid, created: false }
      else {
        try {
          const r = await h.salesPlatform.request(req.businessId, '/staff.json', { method: 'POST', body: { first: name, last: String(req.body?.lastName || 'Nova Exterior').slice(0, 40), job_title: 'Assistant (Radar)', active: 1 } })
          staff = { uuid: r.recordUuid || r.data?.uuid || null, created: true }
        } catch (e) { staff = { error: `ServiceM8 would not add the staff member: ${e.message}` } }
      }
      if (staff?.uuid) assistant.servicem8StaffUuid = staff.uuid
    }
    await unwrap(db.from('businesses').update({ pricing_config: { ...pc, assistant } }).eq('id', req.businessId))
    await log(req.businessId, { automation: 'email_assistant', stage: 'settings', outcome: 'success', actor: req.userId, summary: `Radar now signs customer emails as ${name || 'the sender'}${staff?.created ? '; ServiceM8 staff member added' : ''}`.slice(0, 300) })
    return { signOff: name || null, staff }
  }))

  // ---------- sending through ServiceM8 ----------
  // Owner-only: one test email through ServiceM8 to the business's own address, to learn whether this connection can send.
  app.post(`${base}/servicem8/messaging/test`, ...guard, route(async (req) => {
    owner(req)
    if (!deps.sm8Messaging) throw Object.assign(new Error('ServiceM8 messaging is not configured'), { status: 503 })
    return deps.sm8Messaging.probeEmail(req.businessId, { to: String(req.body?.to || '').trim(), jobUuid: req.body?.jobUuid || null })
  }))

  app.get(`${base}/servicem8/messaging`, ...guard, route(async (req) => {
    const caps = deps.sm8Messaging ? await deps.sm8Messaging.capabilities(req.businessId) : { email: false, sms: false, reason: 'ServiceM8 is not connected' }
    return { ...caps, emailVia: caps.email ? 'servicem8' : 'gmail' }
  }))

  /** Send an approved email draft: through ServiceM8 on the job when the connection may send, else Gmail with a copy on the job. */
  /** Send an approved email draft. The Approvals screen and Radar chat both come through here. */
  async function sendApproved(businessId, userId, id) {
    const rows = await unwrap(db.from('ai_approval_items').select('*').eq('business_id', businessId).eq('id', id).limit(1))
    const item = rows[0]
    if (!item) throw fail('Approval item not found', 404)
    if (!['approved', 'edited'].includes(item.status)) throw fail(item.status === 'executed' ? 'This one was already sent' : 'Approve it first', 409)
    const p = { ...(item.payload || {}), ...(item.edited_payload || {}) }
    if (!p.to || !String(p.bodyText || '').trim()) throw fail('Add a recipient and a message first')
    const jobUuid = p.servicem8?.jobUuid || p.command?.jobUuid || p.jobUuid || null
    const stamp = new Date(now()).toISOString()
    let quoteApplied = null, pdf = null
    try {
      // 1. The quote change the owner just approved goes onto the ServiceM8 job, then 2. the updated PDF rides with the email.
      if (p.quoteChange && jobUuid && h.salesPlatform?.request) {
        quoteApplied = await applyQuoteChange({ request: (path, opts) => h.salesPlatform.request(businessId, path, opts), jobUuid, plan: p.quoteChange, actor: 'approved in TurnKey' })
        if (deps.sm8Messaging) pdf = await deps.sm8Messaging.quoteDocument(businessId, jobUuid, p.servicem8?.jobNumber || null).catch((e) => ({ error: String(e.message).slice(0, 200) }))
      }
      // A "quote not received" reply carries the quote PDF itself.
      if (!pdf && p.attachQuote && jobUuid && deps.sm8Messaging) pdf = await deps.sm8Messaging.quoteDocument(businessId, jobUuid, p.servicem8?.jobNumber || null).catch((e) => ({ error: String(e.message).slice(0, 200) }))
      if (p.attachQuote && !pdf?.attachmentUuid && !pdf?.bytes) throw fail('Could not attach the quote PDF. Open the job in ServiceM8 and press Send Quote instead.', 502)
      const files = pdf?.bytes ? [{ filename: pdf.filename, mimeType: 'application/pdf', contentBase64: Buffer.from(pdf.bytes).toString('base64') }] : []
      const r = await deps.email.send({ businessId: businessId, customerId: item.customer_id || null, attachments: pdf?.attachmentUuid ? [pdf.attachmentUuid] : [], files, kind: p.servicem8?.kind ? 'quote_reply' : (p.command?.template || 'reply'), to: p.to, subject: p.subject || 'Nova Exterior', bodyText: p.bodyText, threadId: p.threadId || null, jobUuid, jobNumber: p.servicem8?.jobNumber || null, idempotencyKey: `approval:${item.id}` })
      await unwrap(db.from('ai_approval_items').update({ status: 'executed', executed_at: stamp, updated_at: stamp, execution_result: { ok: true, via: r?.via || 'gmail', ref: r?.id || null, jobUuid, diaryCopy: r?.diaryCopy ?? null, servicem8Reason: r?.servicem8Reason || null, quoteApplied, quotePdf: pdf?.attachmentUuid ? 'attached' : pdf?.error || null } }).eq('id', item.id).eq('business_id', businessId))
      await log(businessId, { automation: item.automation, stage: 'email_sent', outcome: 'success', approval_id: item.id, customer_id: item.customer_id, email_id: item.email_id, actor: userId, summary: `${item.title} — sent after approval ${r?.via === 'servicem8' ? 'through ServiceM8' : 'from Gmail'}`.slice(0, 300), detail: { via: r?.via || 'gmail', jobUuid, responseMinutes: Math.round((now() - Date.parse(item.created_at)) / 60000) } })
      return { ok: true, via: r?.via || 'gmail', diaryCopy: r?.diaryCopy ?? null, relay: r?.relay || null, servicem8Reason: r?.servicem8Reason || null, quoteApplied, quotePdf: pdf?.attachmentUuid ? 'attached' : pdf?.error || null }
    } catch (e) {
      await db.from('ai_approval_items').update({ status: 'failed', executed_at: stamp, updated_at: stamp, execution_result: { ok: false, error: String(e.message).slice(0, 300), jobUuid, quoteApplied } }).eq('id', item.id).eq('business_id', businessId)
      throw fail(`Approved, but the email did not go: ${e.message}`, 502)
    }
  }
  app.post(`${base}/approvals/:id/send`, ...guard, route(async (req) => sendApproved(req.businessId, req.userId, req.params.id)))

  /** Email a ServiceM8 job's quote from ServiceM8: quote PDF, Service Guide and T&Cs, linked to the job (the Send Quote button, by API). */
  app.post(`${base}/servicem8/send-quote`, ...guard, route(async (req) => {
    if (!deps.sm8Messaging) throw fail('ServiceM8 is not connected', 409)
    const caps = await deps.sm8Messaging.capabilities(req.businessId)
    if (!caps.email) throw fail(caps.reason || 'ServiceM8 cannot send email for TurnKey', 409)
    const jobUuid = String(req.body?.jobUuid || '')
    const r = await deps.sm8Messaging.sendQuote(req.businessId, { jobUuid, to: req.body?.to || undefined, confirmAddress: req.body?.confirmAddress === true, sender: await (deps.senderName ? deps.senderName(req.businessId) : 'Elliot') })
    await log(req.businessId, { automation: 'quoting', stage: 'quote_sent', outcome: 'success', actor: req.userId, summary: `Quote emailed to ${r.to} through ServiceM8`, detail: { jobUuid, documents: r.documents, quoteFlagged: r.quoteFlagged } })
    return r
  }))

  /** Mark a ServiceM8 job's quote as sent when it went out without the flag (so ServiceM8's follow-ups run). No email. */
  app.post(`${base}/servicem8/mark-quote-sent`, ...guard, route(async (req) => {
    owner(req)
    if (!deps.sm8Messaging?.markQuoteSent) throw fail('ServiceM8 is not connected', 409)
    const jobUuid = String(req.body?.jobUuid || '')
    const r = await deps.sm8Messaging.markQuoteSent(req.businessId, jobUuid)
    await log(req.businessId, { automation: 'quoting', stage: 'quote_flagged_sent', outcome: r.verified ? 'success' : 'failed', actor: req.userId, summary: r.verified ? 'ServiceM8 quote marked as sent' : 'ServiceM8 did not keep the quote-sent flag', detail: { jobUuid, stamp: r.stamp, stampKept: r.stampKept, tried: r.tried } })
    return r
  }))

  /** Owner-only, read-only: the quote-send fields ServiceM8 holds for a job. */
  app.get(`${base}/servicem8/quote-fields/:jobUuid`, ...guard, route(async (req) => {
    owner(req)
    if (!deps.sm8Messaging?.quoteFields) throw fail('ServiceM8 is not connected', 409)
    return deps.sm8Messaging.quoteFields(req.businessId, String(req.params.jobUuid || ''))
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
    // A closed enquiry has nothing left to approve: its waiting items leave the inbox instead of lingering.
    const { data: expired } = await db.from('ai_approval_items').update({ status: 'expired' }).eq('business_id', req.businessId).eq('journey_id', j.id).eq('status', 'pending').select('id')
    return { journey: summary(j), expiredApprovals: (expired || []).length }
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
  // Staff-only dry run: assess an address with the same providers a journey uses (LINZ when keyed,
  // otherwise the open outline and geocoder sources) and, with quote: true, price it the same way.
  // Nothing is saved to a job, sent or transferred.
  // Staff diagnostic for the LINZ key: which layers it can query. Reports a fingerprint, never the key.
  app.get(`${base}/linz/status`, ...guard, route(async (req) => req.query.describe ? { layer: String(req.query.describe).slice(0, 12), fields: await deps.linz.describe(String(req.query.describe).slice(0, 12)) } : deps.linz.capabilities ? deps.linz.capabilities({ find: req.query.find ? String(req.query.find).slice(0, 40) : null, around: req.query.around ? String(req.query.around).slice(0, 40) : null }) : { configured: deps.linz.configured(), ok: null }))

  app.post(`${base}/assess`, ...guard, route(async (req) => assessQuote(req.businessId, req.body || {})))
  /** Measure a property and (quote:true) price it with the live engines. A dry run: nothing is saved or sent. */
  async function assessQuote(businessId, body) {
    const req = { businessId, body }
    const address = String(req.body?.address || '').slice(0, 200)
    if (!address) throw fail('Address is required')
    const requested = Array.isArray(req.body?.services) ? req.body.services.filter((s) => s in SERVICE_TOLERANCE_PCT || s === 'commercial') : Object.keys(SERVICE_TOLERANCE_PCT)
    const answers = req.body?.answers || {}
    const hint = Number.isFinite(Number(req.body?.hint?.lat)) && Number.isFinite(Number(req.body?.hint?.lng)) ? { lat: Number(req.body.hint.lat), lng: Number(req.body.hint.lng) } : undefined
    const a = await deps.assessor.run({ businessId: req.businessId, address, requested, customerAnswers: answers, hint })
    if (!req.body?.quote) return a
    // As for a live lead: anything the imagery could not measure is estimated and labelled, so every
    // requested service gets a line. Pass estimate:false to see only what was measured.
    let estimated = []
    if (req.body?.estimate !== false && requested.some((s) => a.quantities?.[s]?.quantity == null || a.quantities?.[s]?.status === 'unknown')) {
      const est = estimateUnknowns(a.attributes || {}, requested, { notes: String(req.body?.notes || '').slice(0, 2000) })
      a.attributes = est.attributes
      a.quantities = Object.fromEntries(requested.map((s) => [s, quantityFor(s, a.attributes, answers)]))
      estimated = est.assumptions
    }
    const storeys = Number(answers.storeys) || a.attributes?.storeys?.value || null
    const lines = requested.map((s) => { const q = a.quantities?.[s]; return { service: s, quantity: q?.quantity ?? null, unit: q?.unit, status: q?.status || 'unknown', uncertaintyPct: q?.uncertaintyPct } })
    const quote = a.propertyMatch?.ambiguous ? { ok: false, reason: a.propertyMatch.reason || 'property match ambiguous' }
      : await deps.quote.build({ businessId: req.businessId, lines, storeys: storeys || 1, access: answers.access || 'standard', lat: a.lat, lng: a.lng })
    return { ...a, quote, estimated, storeysUsed: storeys, storeysSource: Number(answers.storeys) ? 'answer' : a.attributes?.storeys?.value != null ? 'assessed' : 'assumed single' }
  }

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

  // Staff backfill: queue existing new-lead jobs (from before the trigger) exactly as the trigger would.
  /** Queue existing new leads for Radar. The Leads screen and Radar chat both come through here. */
  async function queueLeads(businessId, userId, jobIds) {
    const ids = [...new Set((Array.isArray(jobIds) ? jobIds : []).map(String).filter((x) => /^[0-9a-f-]{36}$/i.test(x)))].slice(0, 100)
    if (!ids.length) throw fail('jobIds is required')
    const jobs = await unwrap(db.from('jobs').select('id,status,details,created_at').eq('business_id', businessId).in('id', ids))
    const queued = [], skipped = []
    for (const job of jobs) {
      if (!isNewLeadJob(job)) { skipped.push({ jobId: job.id, reason: 'not_a_new_lead' }); continue }
      await unwrap(db.from('ai_lead_events').upsert({ business_id: businessId, source_table: 'jobs', source_id: job.id, job_id: job.id, origin: job.details?.historicalImport ? 'import' : 'live', source: String(job.details?.externalSource || job.details?.source || 'manual').toLowerCase(), source_created_at: job.created_at }, { onConflict: 'business_id,source_table,source_id', ignoreDuplicates: true }))
      // A lead Radar already handled once keeps its finished event, so queueing it again did nothing (Karl Purvis,
      // 22 Dec 2026). Staff asking again means run it again.
      await db.from('ai_lead_events').update({ state: 'pending', attempts: 0, next_attempt_at: new Date(now()).toISOString(), lease_until: null, lease_token: null, last_error: null, skip_reason: null }).eq('business_id', businessId).eq('job_id', job.id).in('state', ['succeeded', 'failed', 'skipped'])
      queued.push(job.id)
    }
    await log(businessId, { automation: 'quote_generation', stage: 'leads_queued', actor: userId, summary: `${queued.length} existing lead(s) queued for Duet by staff` })
    return { queued, skipped, missing: ids.filter((id) => !jobs.some((j) => j.id === id)), woke: worker.wake() }
  }
  app.post(`${base}/leads/queue`, ...guard, route(async (req, res) => { const r = await queueLeads(req.businessId, req.userId, req.body?.jobIds); res.status(202); return r }))

  app.post(`${base}/leads/webhook`, route(async (req, res) => {
    const businessId = String(req.body?.business_id || '')
    if (!businessId) throw fail('business_id is required')
    const hook = await unwrap(db.from('ai_lead_webhooks').select('secret,enabled').eq('business_id', businessId).maybeSingle())
    if (!hook?.enabled || !verifyWebhookSecret(req.get('x-duet-webhook-secret'), hook.secret)) throw fail('Unauthorised', 401)
    // Legacy trigger body ({job_id}) from before the outbox: make the durable row the new trigger would have made.
    if (req.body?.job_id && !req.body?.event_id) {
      const job = await unwrap(db.from('jobs').select('id,status,details,created_at').eq('id', String(req.body.job_id)).eq('business_id', businessId).maybeSingle())
      if (!job) throw fail('Job not found', 404)
      if (!isNewLeadJob(job)) return { accepted: false, reason: 'not_a_new_lead' }
      await db.from('ai_lead_events').upsert({ business_id: businessId, source_table: 'jobs', source_id: job.id, job_id: job.id, origin: job.details?.historicalImport ? 'import' : 'live', source: String(job.details?.externalSource || job.details?.source || 'manual').toLowerCase(), source_created_at: job.created_at }, { onConflict: 'business_id,source_table,source_id', ignoreDuplicates: true })
    }
    // The outbox row is the durable record; this only shortens the wait until the next poll.
    res.status(202)
    return { accepted: true, woke: worker.wake() }
  }))

  // ---------- operations: queue, workers, failures, latency ----------
  const opsBase = `${base}/worker`
  app.get(`${opsBase}/status`, ...guard, route(async (req) => {
    const nowMs = now()
    const [events, beats, g] = await Promise.all([
      unwrap(db.from('ai_lead_events').select('id,state,origin,attempts,created_at,source_created_at,started_at,completed_at,next_attempt_at,last_error,skip_reason,job_id,journey_id,source').eq('business_id', req.businessId).gte('created_at', new Date(nowMs - 7 * 86400000).toISOString()).order('created_at', { ascending: false }).limit(2000)),
      unwrap(db.from('ai_worker_heartbeats').select('*').gte('last_beat_at', new Date(nowMs - 3600000).toISOString())),
      globalControls(req.businessId),
    ])
    const pending = events.filter((e) => ['pending', 'failed'].includes(e.state) && e.attempts < MAX_ATTEMPTS)
    const running = events.filter((e) => e.state === 'running')
    const dead = events.filter((e) => e.state === 'failed' && e.attempts >= MAX_ATTEMPTS)
    const oldestPending = pending.length ? Math.min(...pending.map((e) => Date.parse(e.created_at))) : null
    const live = events.filter((e) => e.origin === 'live' && e.state === 'succeeded' && e.started_at)
    const startLatency = live.map((e) => Date.parse(e.started_at) - Date.parse(e.source_created_at)).filter((x) => x >= 0).sort((a, b) => a - b)
    const pctl = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(p * arr.length))] : null)
    const journeyIds = live.map((e) => e.journey_id).filter(Boolean).slice(0, 500)
    const journeys = journeyIds.length ? await unwrap(db.from('ai_journeys').select('id,state,data,created_at').in('id', journeyIds)) : []
    const e2e = journeys.map((j) => { const m = j.data?.metrics || {}; return m.quoteReadyAt && m.leadSavedAt ? Date.parse(m.quoteReadyAt) - Date.parse(m.leadSavedAt) : null }).filter((x) => x != null && x >= 0).sort((a, b) => a - b)
    const stageMs = {}
    for (const j of journeys) for (const [k, v] of Object.entries(j.data?.timings || {})) { const b = stageMs[k] || (stageMs[k] = { n: 0, totalMs: 0 }); b.n++; b.totalMs += Number(v.ms) || 0 }
    const freshBeat = beats.filter((b) => nowMs - Date.parse(b.last_beat_at) < 120000)
    const alerts = []
    if (!freshBeat.length) alerts.push({ level: 'critical', code: 'no_worker_heartbeat', message: 'No Duet worker has reported in the last two minutes. Leads are queuing but not processed.' })
    if (oldestPending && nowMs - oldestPending > 120000) alerts.push({ level: 'warning', code: 'queue_stalled', message: `Oldest pending lead has waited ${Math.round((nowMs - oldestPending) / 60000)} min.` })
    if (pending.length > 10) alerts.push({ level: 'warning', code: 'queue_growing', message: `${pending.length} leads waiting.` })
    const recentFailures = events.filter((e) => e.state === 'failed' && Date.parse(e.next_attempt_at || e.created_at) > nowMs - 3600000)
    if (recentFailures.length >= 3) alerts.push({ level: 'warning', code: 'repeated_failures', message: `${recentFailures.length} lead events failed in the last hour: ${recentFailures[0].last_error || ''}`.slice(0, 200) })
    if (g.emergency_stop) alerts.push({ level: 'info', code: 'paused', message: 'Automation is paused (emergency stop).' })
    return {
      paused: !!g.emergency_stop, workers: freshBeat.map((b) => ({ id: b.worker_id, host: b.host, version: b.version, startedAt: b.started_at, lastBeatAt: b.last_beat_at, stats: b.stats })),
      queue: { pending: pending.length, running: running.length, dead: dead.length, oldestPendingAgeSec: oldestPending ? Math.round((nowMs - oldestPending) / 1000) : null, skipped7d: events.filter((e) => e.state === 'skipped').length, succeeded7d: events.filter((e) => e.state === 'succeeded').length },
      latency: {
        leadSavedToProcessingStartMs: { n: startLatency.length, p50: pctl(startLatency, 0.5), p95: pctl(startLatency, 0.95), max: startLatency.at(-1) ?? null, within5sPct: startLatency.length ? Math.round((startLatency.filter((x) => x <= 5000).length / startLatency.length) * 1000) / 10 : null },
        leadSavedToQuoteReadyMs: { n: e2e.length, p50: pctl(e2e, 0.5), p95: pctl(e2e, 0.95), within60sPct: e2e.length ? Math.round((e2e.filter((x) => x <= 60000).length / e2e.length) * 1000) / 10 : null },
        stages: Object.fromEntries(Object.entries(stageMs).map(([k, b]) => [k, { n: b.n, avgMs: Math.round(b.totalMs / b.n) }])),
        note: 'Measured from the lead row\'s saved time (source_created_at) to the worker\'s first claim, and to the journey\'s quoteReadyAt. Meta leads also wait on Meta\'s own sync before the row exists; that is not included.',
      },
      alerts, maxAttempts: MAX_ATTEMPTS,
    }
  }))
  app.get(`${opsBase}/events`, ...guard, route(async (req) => {
    let q = db.from('ai_lead_events').select('*').eq('business_id', req.businessId).order('created_at', { ascending: false }).limit(200)
    if (req.query.state === 'dead') q = q.eq('state', 'failed').gte('attempts', MAX_ATTEMPTS)
    else if (req.query.state) q = q.eq('state', String(req.query.state))
    return { items: await unwrap(q) }
  }))
  app.post(`${opsBase}/events/:id/retry`, ...guard, route(async (req) => {
    const rows = await unwrap(db.from('ai_lead_events').update({ state: 'pending', attempts: 0, next_attempt_at: new Date(now()).toISOString(), lease_until: null, lease_token: null, last_error: null, skip_reason: null }).eq('business_id', req.businessId).eq('id', req.params.id).in('state', ['failed', 'skipped']).select('id'))
    if (!rows.length) throw fail('Event is not failed or skipped', 409)
    await log(req.businessId, { automation: 'quote_generation', stage: 'lead_event_retried', actor: req.userId, summary: `Lead event ${req.params.id} queued again by staff` })
    worker.wake()
    return { ok: true }
  }))
  app.post(`${opsBase}/sweep`, ...guard, route(async () => ({ ok: true, woke: worker.wake() })))

  // ---------- storeys: labels, evaluation, crew corrections ----------
  const storeyTruth = (b) => {
    const elevations = {}
    for (const side of SIDES) { const v = b.elevations?.[side]; if (v != null && v !== '') { const n = Number(v?.levels ?? v); if (n >= 1 && n <= 4) elevations[side] = { levels: n, ...(v?.garageUnder ? { garageUnder: true } : {}), ...(v?.exposedBasement ? { exposedBasement: true } : {}) } } }
    const levels = Object.values(elevations).map((e) => e.levels)
    let classification = String(b.classification || '')
    if (!classification && levels.length) classification = Math.max(...levels) !== Math.min(...levels) || Object.values(elevations).some((e) => e.exposedBasement || e.garageUnder) ? 'split_level' : Math.max(...levels) === 1 ? 'single_storey' : Math.max(...levels) === 2 ? 'two_storey' : 'three_plus'
    if (!['single_storey', 'two_storey', 'three_plus', 'split_level'].includes(classification)) throw fail('classification must be single_storey, two_storey, three_plus or split_level, or give levels per side')
    const maxExposed = levels.length ? Math.max(...levels) : classification === 'single_storey' ? 1 : classification === 'two_storey' ? 2 : classification === 'three_plus' ? 3 : Number(b.maxExposedLevels) || null
    return { classification, elevations, maxExposedLevels: maxExposed, difficultAccess: Array.isArray(b.difficultAccess) ? b.difficultAccess.map(String).slice(0, 8) : [], notes: b.notes ? String(b.notes).slice(0, 500) : null }
  }
  app.get(`${base}/storeys/labels`, ...guard, route(async (req) => ({ items: await unwrap(db.from('ai_storey_labels').select('*').eq('business_id', req.businessId).order('created_at', { ascending: false }).limit(500)) })))
  app.post(`${base}/storeys/labels`, ...guard, route(async (req) => {
    const b = req.body || {}
    if (!b.address) throw fail('Address is required')
    const truth = storeyTruth(b)
    const split = b.split === 'holdout' || b.split === 'development' ? b.split : hashSplit(b.address) === 'evaluation' ? 'holdout' : 'development'
    const existing = await unwrap(db.from('ai_storey_labels').select('id,prediction').eq('business_id', req.businessId).eq('address', String(b.address).slice(0, 200)).maybeSingle())
    const row = { business_id: req.businessId, address: String(b.address).slice(0, 200), property_type: b.propertyType ? String(b.propertyType).slice(0, 40) : truth.classification, split, truth, truth_source: ['crew_verified', 'staff_verified', 'customer_reported'].includes(b.truthSource) ? b.truthSource : 'staff_verified', verified_by: req.userId, verified_at: new Date(now()).toISOString(), source_job_id: b.sourceJobId || null, notes: b.notes ? String(b.notes).slice(0, 500) : null, updated_at: new Date(now()).toISOString(), lat: Number.isFinite(Number(b.lat)) ? Number(b.lat) : null, lng: Number.isFinite(Number(b.lng)) ? Number(b.lng) : null }
    // The prediction is what Duet believed BEFORE this correction; never overwritten by a later label.
    if (!existing?.prediction && b.prediction && typeof b.prediction === 'object') row.prediction = b.prediction
    const saved = await unwrap(db.from('ai_storey_labels').upsert(row, { onConflict: 'business_id,address' }).select('*').single())
    return { item: saved }
  }))
  app.post(`${base}/storeys/evaluate`, ...guard, route(async (req) => {
    const split = req.body?.split === 'holdout' ? 'holdout' : 'development'
    if (split === 'holdout' && req.body?.confirm !== 'HOLDOUT') throw fail('Type HOLDOUT to confirm: the holdout set is for a final check, not tuning')
    const labels = await unwrap(db.from('ai_storey_labels').select('*').eq('business_id', req.businessId).eq('split', split))
    const config = (await unwrap(db.from('businesses').select('pricing_config').eq('id', req.businessId).maybeSingle()))?.pricing_config || {}
    const rows = []
    for (const l of labels) {
      let prediction = l.prediction || null
      if (!prediction || req.body?.repredict === true) {
        // Re-run the detector with the live providers and no customer answer: what Duet would have said cold.
        try {
          const a = await deps.assessor.run({ businessId: req.businessId, address: l.address, requested: ['house_wash'], customerAnswers: {} }).catch(() => ({ attributes: {}, lat: l.lat, lng: l.lng }))
          prediction = await deps.storeys.assess({ lat: a.lat ?? l.lat, lng: a.lng ?? l.lng, attributes: a.attributes || {}, requested: ['house_wash'] })
        } catch (e) { prediction = { classification: 'unknown', error: e.code || e.message, decision: { action: 'ask' } } }
      }
      const impact = storeyPriceImpact({ requested: ['house_wash'], lines: [{ service: 'house_wash', quantity: 60 }], pricingConfig: config, estimate: configuredEstimate })
      rows.push({ address: l.address, property_type: l.property_type, truth: l.truth, prediction, requested: ['house_wash'], priceImpactPct: impact.pct })
    }
    const report = { ...scoreStoreys(rows), calibration: calibration(rows), split, pipelineVersion: STOREY_PIPELINE_VERSION, providers: { streetView: !!deps.streetView?.configured?.(), vision: !!h.assistant?.describeElevation && !!process.env.ANTHROPIC_API_KEY, linz: deps.linz.configured() } }
    const saved = await unwrap(db.from('ai_validation_runs').insert({ business_id: req.businessId, split, pipeline_version: STOREY_PIPELINE_VERSION, finished_at: new Date(now()).toISOString(), sample_size: rows.length, report, created_by: req.userId }).select('id').single())
    await log(req.businessId, { automation: 'property_measurement', stage: 'storey_evaluation', outcome: 'success', actor: req.userId, summary: `Storey evaluation (${split}): ${report.n} labels, ${report.firm} firm predictions, accuracy ${report.classificationAccuracyPct ?? 'n/a'}%, verdict ${report.verdict}` })
    return { id: saved.id, report }
  }))
  // Crew close-out: actual storeys by side, access difficulty. Any staff member assigned to the job may record it.
  app.post(`${base}/storeys/jobs/:jobId/correction`, requireBusiness, route(async (req) => {
    const job = await unwrap(db.from('jobs').select('id,customer_id,assigned_to,details,customer:customers!jobs_customer_id_fkey(address,suburb)').eq('business_id', req.businessId).eq('id', req.params.jobId).maybeSingle())
    if (!job) throw fail('Job not found', 404)
    if (!['owner', 'manager'].includes(req.businessRole) && job.assigned_to !== req.userId) throw fail('Only staff assigned to this job can record it', 403)
    const truth = storeyTruth({ ...req.body, classification: req.body?.classification })
    const address = [job.customer?.address || job.details?.address, job.customer?.suburb || job.details?.suburb].filter(Boolean).join(', ')
    if (!address) throw fail('The job has no address to label')
    const journey = job.details?.duetJourneyId ? await unwrap(db.from('ai_journeys').select('data').eq('id', job.details.duetJourneyId).maybeSingle()) : null
    const prediction = journey?.data?.assessment?.storeys || (journey?.data?.assessment?.attributes?.storeys ? { classification: journey.data.assessment.attributes.storeys.value === 1 ? 'single_storey' : journey.data.assessment.attributes.storeys.value === 2 ? 'two_storey' : 'three_plus', maxExposedLevels: journey.data.assessment.attributes.storeys.value, basis: journey.data.assessment.attributes.storeys.source } : null)
    const existing = await unwrap(db.from('ai_storey_labels').select('id,prediction').eq('business_id', req.businessId).eq('address', address.slice(0, 200)).maybeSingle())
    const row = { business_id: req.businessId, address: address.slice(0, 200), property_type: truth.classification, split: existing ? undefined : (hashSplit(address) === 'evaluation' ? 'holdout' : 'development'), truth, truth_source: 'crew_verified', verified_by: req.userId, verified_at: new Date(now()).toISOString(), source_job_id: job.id, notes: req.body?.accessNotes ? String(req.body.accessNotes).slice(0, 500) : null, updated_at: new Date(now()).toISOString() }
    if (row.split === undefined) delete row.split
    if (!existing?.prediction && prediction) row.prediction = prediction
    const saved = await unwrap(db.from('ai_storey_labels').upsert(row, { onConflict: 'business_id,address' }).select('*').single())
    // Staff-verified fact for future quotes at this address (strongest evidence tier).
    const verifiedEvidence = Object.entries(truth.elevations).map(([side, e]) => ({ side, levels: e.levels, source: 'staff_verified', provider: 'crew_closeout', date: new Date(now()).toISOString().slice(0, 10), confidence: 1, garageUnder: !!e.garageUnder, exposedBasement: !!e.exposedBasement }))
    if (!verifiedEvidence.length && truth.maxExposedLevels) verifiedEvidence.push({ levels: truth.maxExposedLevels, classification: truth.classification, source: 'staff_verified', provider: 'crew_closeout', date: new Date(now()).toISOString().slice(0, 10), confidence: 1 })
    await db.from('ai_property_attributes').insert({ business_id: req.businessId, attribute: 'storeys_by_side', value: { ...truth, address, verifiedEvidence }, unit: 'storeys', status: 'measured', source: 'crew_closeout', captured_at: new Date(now()).toISOString().slice(0, 10), reliable_for: ['house_wash', 'windows', 'gutter', 'spider'] }).then(() => {}, () => {})
    if (deps.cache?.markVerified) await deps.cache.markVerified({ businessId: req.businessId, key: deps.cache.key({ address }), by: req.userId, note: `storeys ${truth.classification}` }).catch(() => {})
    await log(req.businessId, { automation: 'property_measurement', stage: 'storeys_corrected', outcome: 'info', actor: req.userId, job_id: job.id, summary: `Crew recorded ${truth.classification}${prediction ? ` (Duet had ${prediction.classification})` : ''} at ${address}`, detail: { assembled: assembleStoreys(verifiedEvidence) } })
    return { item: saved, predictionWas: prediction }
  }))

  // ---------- Radar chat: ask Radar in plain words; tasks run here, under the same gates ----------
  const late = { commands: null } // the command runner is built just below
  const chat = h.chat || createRadarChat({
    db, log, now, globalControls, settingsMap, enqueueApproval, email: deps.email, senderName: deps.senderName,
    recordSpend: deps.recordSpend, monthSpend: deps.monthSpend, readList: h.readServiceM8List || null,
    assessQuote, notify: h.sendNotification ? (n) => h.sendNotification(db, n) : null, client: h.chatClient,
    // Actions: the same functions the Approvals screen, the Leads queue and the command box use.
    sm8Request: h.salesPlatform?.request ? (b, path, opts) => h.salesPlatform.request(b, path, opts) : null,
    messaging: deps.sm8Messaging || null,
    decideApproval: h.decideApproval || null, sendApproved,
    queueLeads, startLead: (b, lead) => engine.onInboundLead(b, lead),
    runCommand: (b, text) => late.commands.run(b, text), proposeCommand: (b, proposals, userId) => late.commands.propose(b, proposals, { userId }),
  })
  app.get(`${base}/chat/conversations`, ...guard, route(async (req) => ({ conversations: await chat.conversations(req.businessId) })))
  app.get(`${base}/chat/conversations/:id`, ...guard, route(async (req) => chat.conversation(req.businessId, req.params.id)))
  app.post(`${base}/chat/messages`, ...guard, route(async (req) => chat.post(req.businessId, req.userId, req.body || {})))
  app.get(`${base}/chat/search`, ...guard, route(async (req) => chat.tools.search_records(req.businessId, { query: String(req.query.q || ''), kind: String(req.query.kind || 'any') })))
  app.get(`${base}/chat/status`, ...guard, route(async (req) => {
    const gate = await chat.sendGate(req.businessId)
    const tables = !(await db.from('ai_chat_conversations').select('id').limit(1)).error
    return { tables, model: !!process.env.ANTHROPIC_API_KEY || !!h.chatClient, sendsNow: gate.allow, held: gate.allow ? null : gate.why }
  }))

  late.commands = installNoPaidRoutes(app, { base, guard, route, db, deps, engine, worker, log, now, readServiceM8List: h.readServiceM8List || null, salesPlatform: h.salesPlatform || null, enqueueApproval })

  // ---------- replies to ServiceM8 quotes ----------
  // Every inbound email on a Quote job gets an answer: declines mark the job Unsuccessful,
  // objections get Nova's reply, the rest a short acknowledgement. Gated by the email assistant's mode.
  const quoteReplies = h.readServiceM8List && h.salesPlatform?.request ? createQuoteReplyHandler({ db, readList: h.readServiceM8List, sm8Request: (b, path, opts) => h.salesPlatform.request(b, path, opts), email: deps.email, gate: deps.gate, enqueueApproval, senderName: deps.senderName || (async () => 'Elliot'), log, now, ai: deps.ai || null, corrections: deps.corrections || null,
    // A customer confirming a day books through the same checked action the chat uses (capacity, crew, hard stop).
    bookJob: chat?.tools?.book_job ? async (b, { jobNumber, date, startTime }) => chat.tools.book_job(b, { job_number: jobNumber, date, start_time: startTime || undefined, unless_booked: true }, { userId: null, receipts: [] }) : null, onAccepted: async (b, jobUuid) => {
      // The Radar journey that quoted this ServiceM8 job, if any.
      const { data } = await db.from('ai_journeys').select('id,data').eq('business_id', b).order('created_at', { ascending: false }).limit(1000)
      const j = (data || []).find((x) => ['quote', 'approved'].some((k) => String(x.data?.handoff?.[k]?.url || '').toLowerCase().includes(String(jobUuid).toLowerCase())))
      return j ? engine.onAcceptedByReply(j.id) : { started: false }
    }, applyQuoteChange: h.salesPlatform?.request ? (b, jobUuid, plan) => applyQuoteChange({ request: (path, opts) => h.salesPlatform.request(b, path, opts), jobUuid, plan, actor: 'Radar (automatic reply)' }) : null, quotePdf: deps.sm8Messaging?.quoteDocument ? (b, jobUuid, jobNumber) => deps.sm8Messaging.quoteDocument(b, jobUuid, jobNumber) : null, answerer: deps.ai ? createQuoteAnswerer({ ai: deps.ai, readList: h.readServiceM8List, db, cache: deps.cache, classifyLine, corrections: deps.corrections || null, slots: deps.slots || null, assessor: deps.assessor || null, now }) : null }) : null
  // A 'Replied' badge on ServiceM8 jobs whose latest customer email has been answered.
  const repliedBadge = h.readServiceM8List && h.salesPlatform?.request ? createRepliedBadge({ readList: h.readServiceM8List, request: (b, path, opts) => h.salesPlatform.request(b, path, opts), wall: sm8Wall, now }) : null
  app.post(`${base}/replied-badges/sync`, ...guard, route(async (req) => {
    if (!repliedBadge) throw fail('ServiceM8 is not available on this server', 501)
    return repliedBadge.sync(req.businessId)
  }))
  app.post(`${base}/quote-replies/scan`, ...guard, route(async (req) => {
    if (!quoteReplies) throw fail('ServiceM8 is not available on this server', 501)
    return quoteReplies.scan(req.businessId, { dryRun: req.body?.dryRun === true })
  }))
  // Read some replies again (after a rule change): retire their pending items, forget them, rescan.
  app.post(`${base}/quote-replies/reread`, ...guard, route(async (req) => {
    if (!quoteReplies) throw fail('ServiceM8 is not available on this server', 501)
    const ids = (Array.isArray(req.body?.emailUuids) ? req.body.emailUuids : []).map(String).filter((x) => /^[\w-]{8,64}$/.test(x)).slice(0, 50)
    if (!ids.length) throw fail('emailUuids required', 400)
    // Retire the old items under a new key: the unique (business, key) index would otherwise block the re-read.
    const old = await unwrap(db.from('ai_approval_items').select('id, idempotency_key, status').eq('business_id', req.businessId).in('idempotency_key', ids.map((x) => `sm8reply:${x}`)))
    for (const it of old) await unwrap(db.from('ai_approval_items').update({ status: it.status === 'pending' ? 'expired' : it.status, idempotency_key: `${it.idempotency_key}:superseded:${Date.now()}`.slice(0, 200) }).eq('id', it.id))
    await unwrap(db.from('ai_quote_replies').delete().eq('business_id', req.businessId).in('email_uuid', ids))
    return quoteReplies.scan(req.businessId)
  }))
  app.get(`${base}/quote-replies`, ...guard, route(async (req) => ({ items: await unwrap(db.from('ai_quote_replies').select('*').eq('business_id', req.businessId).order('created_at', { ascending: false }).limit(100)) })))

  // ---------- quote follow-ups (quotes TurnKey emailed by API; ServiceM8's own automation skips them) ----------
  const followUpConfig = async (businessId) => (await unwrap(db.from('businesses').select('pricing_config').eq('id', businessId).maybeSingle()))?.pricing_config?.quoteFollowUps || {}
  // Answered leads leave "New": quotes and questions Radar sent move the TurnKey lead on.
  const leadProgress = createLeadProgress({ db, sm8Request: h.salesPlatform?.request ? (b, path, opts) => h.salesPlatform.request(b, path, opts) : null, log, now })
  // A decline by email marks the linked ServiceM8 job Unsuccessful (only while it is still a quote).
  if (h.salesPlatform?.request && !deps.markJobUnsuccessful) deps.markJobUnsuccessful = async (j) => {
    const urls = Object.values(j.data?.handoff || {}).map((x) => String(x?.url || '')).join(' ')
    let uuid = (urls.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i) || [])[0] || null
    if (!uuid && j.job_id) uuid = (await db.from('external_object_mappings').select('external_uuid').eq('business_id', j.business_id).eq('object_type', 'job').eq('local_id', String(j.job_id)).limit(1)).data?.[0]?.external_uuid || null
    if (!uuid) return null
    const job = await h.salesPlatform.request(j.business_id, `/job/${uuid}.json`)
    const status = (job?.data || job)?.status
    if (status !== 'Quote') return `left as ${status || 'unknown'}`
    await h.salesPlatform.request(j.business_id, `/job/${uuid}.json`, { method: 'POST', body: { status: 'Unsuccessful' } })
    await h.salesPlatform.request(j.business_id, '/note.json', { method: 'POST', body: { related_object: 'job', related_object_uuid: uuid, note: 'Customer declined the quote by email; marked Unsuccessful by Radar.' } }).catch(() => {})
    return 'was Quote'
  }
  const recordSync = createRecordSync({ db, log, now, notify: h.sendNotification ? (n) => h.sendNotification(db, n) : null })
  app.post(`${base}/records/sync`, ...guard, route(async (req) => recordSync.sweep(req.businessId, { dryRun: req.body?.dryRun === true })))
  app.post(`${base}/leads/progress`, ...guard, route(async (req) => leadProgress.sync(req.businessId, { dryRun: req.body?.dryRun === true })))

  // A notification for every customer email sent: what they asked and what went out.
  const emailRecaps = h.readServiceM8List && h.sendNotification ? createEmailRecaps({ db, readList: h.readServiceM8List, notify: h.sendNotification, log, now, summarise: deps.ai?.summariseExchange ? (p) => (deps.ai.enabled?.('triage') ? deps.ai.summariseExchange(p) : null) : null }) : null
  app.post(`${base}/email-recaps/scan`, ...guard, route(async (req) => { if (!emailRecaps) throw fail('ServiceM8 or notifications are not available on this server', 501); return emailRecaps.scan(req.businessId, { dryRun: req.body?.dryRun === true }) }))

  // One timeline: Radar's actions, ServiceM8 job emails both ways and (where ServiceM8 allows) texts.
  const activityFeed = createActivityFeed({ db, readList: h.readServiceM8List || null, now })
  // Learning: every correction (edited/rejected approval, price changed in ServiceM8, a person's follow-up
  // after Radar) becomes a lesson with its reason; the owner can add facts and fix or retire any lesson.
  const learning = createLearning({ db, ai: deps.ai || null, readList: h.readServiceM8List || null, classifyLine: (n) => { const c = classifyLine(n); return c.confidence >= 0.7 ? c.service : null }, log, now })
  app.post(`${base}/learning/sweep`, ...guard, route(async (req) => learning.sweep(req.businessId, { feed: activityFeed.feed })))
  app.get(`${base}/learning/lessons`, ...guard, route(async (req) => {
    const { data, error } = await db.from('ai_lessons').select('id,source,kind,service,title,before_text,after_text,why,why_source,rule,ratio,active,created_at').eq('business_id', req.businessId).order('created_at', { ascending: false }).limit(Math.min(500, Number(req.query.limit) || 200))
    if (error) throw error
    return { lessons: data || [], priceFactors: await learning.factors(req.businessId) }
  }))
  app.post(`${base}/learning/lessons`, ...guard, route(async (req) => {
    const rule = String(req.body?.rule || '').trim().slice(0, 600)
    if (!rule) throw fail('Write the rule or fact Radar should know', 400)
    const kind = ['reply', 'quote', 'booking', 'general'].includes(req.body?.kind) ? req.body.kind : 'general'
    const row = { business_id: req.businessId, source: 'owner', source_ref: `owner:${Date.now()}`, kind, title: rule.slice(0, 200), rule, why: String(req.body?.why || '').trim().slice(0, 400) || null, why_source: 'owner' }
    const { data, error } = await db.from('ai_lessons').insert(row).select('id').single()
    if (error) throw error
    return { ok: true, id: data.id }
  }))
  app.patch(`${base}/learning/lessons/:id`, ...guard, route(async (req) => {
    const patch = { updated_at: new Date().toISOString() }
    if (typeof req.body?.why === 'string') { patch.why = req.body.why.trim().slice(0, 400) || null; patch.why_source = 'owner' }
    if (typeof req.body?.rule === 'string') patch.rule = req.body.rule.trim().slice(0, 600) || null
    if (typeof req.body?.active === 'boolean') patch.active = req.body.active
    const { error } = await db.from('ai_lessons').update(patch).eq('business_id', req.businessId).eq('id', req.params.id)
    if (error) throw error
    return { ok: true }
  }))
  app.get(`${base}/activity/feed`, ...guard, route(async (req) => activityFeed.feed(req.businessId, { days: req.query.days, type: req.query.type || null, automation: req.query.automation || null, q: req.query.q || null, limit: req.query.limit })))

  const quoteFollowUps = h.readServiceM8List && h.salesPlatform?.request ? createQuoteFollowUps({ db, readList: h.readServiceM8List, sm8Request: (b, path, opts) => h.salesPlatform.request(b, path, opts), email: deps.email, gate: deps.gate, enqueueApproval, senderName: deps.senderName || (async () => 'Elliot'), log, now, settings: followUpConfig }) : null
  app.post(`${base}/quote-followups/scan`, ...guard, route(async (req) => {
    if (!quoteFollowUps) throw fail('ServiceM8 is not available on this server', 501)
    const jobUuids = Array.isArray(req.body?.jobUuids) ? req.body.jobUuids.map(String).filter((x) => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 50) : null
    return quoteFollowUps.scan(req.businessId, { dryRun: req.body?.dryRun === true, jobUuids })
  }))
  // Replies to Radar's address question arrive in ServiceM8's inbound email: hand them to the waiting enquiry.
  // The ServiceM8 Inbox pages by offset, not by cursor, so it is read through the plain authenticated call (GET only).
  const readInbox = h.salesPlatform?.request ? async (businessId, offset, limit) => (await h.salesPlatform.request(businessId, `/inboxmessage.json?limit=${Number(limit) || 200}&offset=${Number(offset) || 0}&filter=all`)).data : null
  const infoReplies = h.readServiceM8List ? createInfoReplies({ db, readList: h.readServiceM8List, readInbox, engine, log, now, notify: h.sendNotification || null }) : null
  app.post(`${base}/info-replies/scan`, ...guard, route(async (req) => { if (!infoReplies) throw fail('ServiceM8 is not available on this server', 501); return infoReplies.scan(req.businessId, { dryRun: req.body?.dryRun === true, days: req.body?.days }) }))
  // Radar's own pre-booking reminder text (ServiceM8's needs a badge on the job).
  const reminderConfig = async (businessId) => (await unwrap(db.from('businesses').select('pricing_config').eq('id', businessId).maybeSingle()))?.pricing_config?.bookingReminders || {}
  const bookingReminders = h.readServiceM8List && deps.sm8Messaging?.sendSms ? createBookingReminders({ db, readList: h.readServiceM8List, sendSms: (b, m) => deps.sm8Messaging.sendSms(b, m), email: deps.email, gate: deps.gate, log, now, settings: reminderConfig }) : null
  app.post(`${base}/booking-reminders/scan`, ...guard, route(async (req) => { if (!bookingReminders) throw fail('ServiceM8 texting is not available on this server', 501); return bookingReminders.scan(req.businessId, { dryRun: req.body?.dryRun === true }) }))
  // One evening notification listing the day's follow-ups, reminders and review requests.
  const nightlySummary = h.sendNotification ? createNightlySummary({ db, notify: h.sendNotification, log, now }) : null
  app.post(`${base}/nightly-summary`, ...guard, route(async (req) => { if (!nightlySummary) throw fail('Notifications are not available on this server', 501); return nightlySummary.run(req.businessId, { dryRun: req.body?.send !== true, force: true }) }))
  // ---------- automations outside Radar (Claude scheduled tasks, ServiceM8's own) ----------
  // Radar records an owner's change; a Claude session applies it and reports back through sync.
  const external = createExternalAutomations({ db, now, log })
  app.get(`${base}/automations/external`, ...guard, route(async (req) => external.list(req.businessId)))
  app.get(`${base}/automations/external/requests`, ...guard, route(async (req) => external.requests(req.businessId)))
  app.put(`${base}/automations/external/:source/:id`, ...guard, route(async (req) => { owner(req); return external.request(req.businessId, req.userId, req.params.source, req.params.id, req.body || {}) }))
  app.post(`${base}/automations/external/sync`, ...guard, route(async (req) => { owner(req); return external.sync(req.businessId, req.body || {}) }))

  app.get(`${base}/quote-followups/settings`, ...guard, route(async (req) => {
    const cfg = await followUpConfig(req.businessId)
    return { enabled: cfg.enabled !== false, steps: followUpSteps(cfg) }
  }))
  // Owner-only: switch the sequence off, or set a step's wording and timing (day 14 stays off until it has wording).
  app.put(`${base}/quote-followups/settings`, ...guard, route(async (req) => {
    owner(req)
    const steps = (Array.isArray(req.body?.steps) ? req.body.steps : []).filter((x) => [1, 2, 3, 4].includes(Number(x?.step))).map((x) => ({
      step: Number(x.step),
      ...(Number(x.days) > 0 && Number(x.days) <= 60 ? { days: Number(x.days) } : {}),
      ...(typeof x.subject === 'string' ? { subject: x.subject.slice(0, 200) } : {}),
      ...(typeof x.body === 'string' ? { body: x.body.slice(0, 4000) } : {}),
      ...(typeof x.enabled === 'boolean' ? { enabled: x.enabled } : {}),
    }))
    const biz = await unwrap(db.from('businesses').select('pricing_config').eq('id', req.businessId).maybeSingle())
    const pc = biz?.pricing_config || {}
    const cur = pc.quoteFollowUps || {}
    const merged = { ...cur, ...(typeof req.body?.enabled === 'boolean' ? { enabled: req.body.enabled } : {}), steps: [1, 2, 3, 4].map((n) => ({ ...((cur.steps || []).find((x) => Number(x.step) === n) || {}), ...(steps.find((x) => x.step === n) || {}), step: n })) }
    await unwrap(db.from('businesses').update({ pricing_config: { ...pc, quoteFollowUps: merged } }).eq('id', req.businessId))
    await log(req.businessId, { automation: 'quote_followups', stage: 'settings', outcome: 'success', actor: req.userId, summary: 'Quote follow-up wording or timing changed' })
    return { enabled: merged.enabled !== false, steps: followUpSteps(merged) }
  }))

  // ---------- time on jobs (ServiceM8 check-ins and crew positions) ----------
  const geocodeCache = new Map()
  async function coordsFor(address) {
    if (!address || !deps.geocoder) return null
    if (!geocodeCache.has(address)) geocodeCache.set(address, deps.geocoder.geocode(address).then((r) => (r?.[0] && Number.isFinite(r[0].lat) ? { lat: r[0].lat, lng: r[0].lng } : null), () => null))
    return geocodeCache.get(address)
  }
  async function jobTimeReport(businessId, { from, to }) {
    const [events, bookings] = await Promise.all([
      unwrap(db.from('ai_job_time_events').select('event,job_uuid,staff_uuid,at,lat,lng,source').eq('business_id', businessId).gte('at', from).lte('at', to).order('at')),
      unwrap(db.from('calendar_events').select('external_id,title,start_time,end_time,details').eq('business_id', businessId).eq('source', 'servicem8').gte('start_time', from).lte('start_time', to).order('start_time')),
    ])
    const checkins = sessionsFromCheckins(events)
    const pings = events.filter((e) => e.event === 'location')
    const byJob = new Map()
    for (const b of bookings) { const k = b.details?.jobUuid; if (!k) continue; const j = byJob.get(k) || { jobUuid: k, title: b.details?.personName || b.title, address: b.details?.address || '', scheduledMin: 0, staff: b.details?.assignedStaff || [], dayStartUtc: b.start_time, dayEndUtc: b.end_time }; j.scheduledMin += Math.max(0, Math.round((Date.parse(b.end_time) - Date.parse(b.start_time)) / 60000)); j.dayStartUtc = j.dayStartUtc < b.start_time ? j.dayStartUtc : b.start_time; j.dayEndUtc = j.dayEndUtc > b.end_time ? j.dayEndUtc : b.end_time; byJob.set(k, j) }
    for (const s of checkins) if (!byJob.has(s.job_uuid)) byJob.set(s.job_uuid, { jobUuid: s.job_uuid, title: 'Job ' + s.job_uuid.slice(0, 8), address: '', scheduledMin: 0, staff: [], dayStartUtc: s.startAt, dayEndUtc: s.endAt || s.startAt })
    const jobs = []
    for (const j of byJob.values()) {
      let sessions = checkins.filter((s) => s.job_uuid === j.jobUuid)
      if (!sessions.length && pings.length && j.address) {
        const c = await coordsFor(j.address)
        if (c) sessions = sessionsFromLocations(pings, { job_uuid: j.jobUuid, ...c, dayStartUtc: new Date(Date.parse(j.dayStartUtc) - 2 * 3600000).toISOString(), dayEndUtc: new Date(Date.parse(j.dayEndUtc) + 4 * 3600000).toISOString() })
      }
      const sum = summariseJob(sessions)
      jobs.push({ ...j, actual: sum, variancePct: sum.elapsedMin != null && j.scheduledMin ? Math.round(((sum.elapsedMin - j.scheduledMin) / j.scheduledMin) * 100) : null, sessions: sessions.map((s) => ({ staff: s.staff_uuid, startAt: s.startAt, endAt: s.endAt, minutes: s.minutes, source: s.source, open: s.open })) })
    }
    const measured = jobs.filter((j) => j.actual.elapsedMin != null)
    return {
      jobs: jobs.sort((a, b) => String(b.dayStartUtc).localeCompare(String(a.dayStartUtc))),
      totals: { jobs: jobs.length, measured: measured.length, fromCheckins: measured.filter((j) => j.actual.source === 'checkin').length, fromLocations: measured.filter((j) => j.actual.source === 'location').length, avgVariancePct: measured.filter((j) => j.variancePct != null).length ? Math.round(measured.filter((j) => j.variancePct != null).reduce((n, j) => n + j.variancePct, 0) / measured.filter((j) => j.variancePct != null).length) : null },
      events: { checkins: events.filter((e) => e.event === 'checked_in').length, checkouts: events.filter((e) => e.event === 'checked_out').length, locations: pings.length, lastLocationAt: pings.at(-1)?.at || null },
    }
  }
  app.get(`${base}/job-time`, ...guard, route(async (req) => {
    const to = req.query.to ? new Date(String(req.query.to)) : new Date(now()), from = req.query.from ? new Date(String(req.query.from)) : new Date(to.getTime() - 14 * 86400000)
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime())) throw fail('from and to must be dates')
    const g = await globalControls(req.businessId)
    const staff = h.readServiceM8List && g.track_crew_location ? await h.readServiceM8List(req.businessId, '/staff.json?$filter=' + encodeURIComponent('active eq 1')).catch(() => []) : []
    return { ...(await jobTimeReport(req.businessId, { from: from.toISOString(), to: to.toISOString() })), tracking: !!g.track_crew_location, servicem8: !!h.readServiceM8List,
      crew: staff.map((s) => ({ uuid: s.uuid, name: [s.first, s.last].filter(Boolean).join(' '), lat: Number(s.lat) || null, lng: Number(s.lng) || null, at: s.geo_timestamp || null, navigatingTo: s.navigating_to_job_uuid || null })) }
  }))
  app.put(`${base}/job-time/settings`, ...guard, route(async (req) => {
    owner(req)
    const on = req.body?.trackCrewLocation === true
    await unwrap(db.from('ai_global_controls').upsert({ business_id: req.businessId, track_crew_location: on, updated_at: new Date(now()).toISOString() }, { onConflict: 'business_id' }))
    await log(req.businessId, { automation: 'duration_prediction', stage: 'tracking_setting', outcome: 'info', actor: req.userId, summary: `Crew position tracking turned ${on ? 'on' : 'off'}` })
    return { trackCrewLocation: on }
  }))
  /** Store each crew member's last-known position; same geo_timestamp twice is stored once. */
  async function pollCrewLocations() {
    if (!h.readServiceM8List) return 0
    const on = await unwrap(db.from('ai_global_controls').select('business_id').eq('track_crew_location', true).limit(200))
    let n = 0
    for (const { business_id: businessId } of on) {
      const staff = await h.readServiceM8List(businessId, '/staff.json?$filter=' + encodeURIComponent('active eq 1')).catch(() => null)
      if (!staff) continue
      const rows = locationRowsFromStaff(staff, { now }).map((r) => ({ ...r, business_id: businessId }))
      if (rows.length) { const { error } = await db.from('ai_job_time_events').upsert(rows, { onConflict: 'business_id,staff_uuid,at', ignoreDuplicates: true }); if (!error) n += rows.length }
    }
    return n
  }

  // ---------- worker ----------
  let running = false
  async function tick() {
    if (running) return
    running = true
    try {
      await chat.resume().catch((e) => console.warn('[Radar chat]', e.code || e.message))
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
        if (Math.floor(now() / 60000) % 5 === 0) await pollCrewLocations().catch((e) => console.warn('[AI job time]', e.code || e.message))
        if (infoReplies && Math.floor(now() / 60000) % 4 < 2) await infoReplies.scan(businessId).catch((e) => console.warn('[AI info replies]', businessId, e.code || e.message))
        if (bookingReminders && Math.floor(now() / 60000) % 10 < 2) await bookingReminders.scan(businessId).catch((e) => console.warn('[AI booking reminders]', businessId, e.code || e.message))
        if (nightlySummary) await nightlySummary.run(businessId).catch((e) => console.warn('[AI nightly summary]', businessId, e.code || e.message))
        if (quoteReplies) await quoteReplies.scan(businessId).catch((e) => console.warn('[AI quote replies]', businessId, e.code || e.message))
        if (emailRecaps && Math.floor(now() / 60000) % 4 < 2) await emailRecaps.scan(businessId).catch((e) => console.warn('[AI email recaps]', businessId, e.code || e.message))
        if (Math.floor(now() / 60000) % 30 < 2) await learning.sweep(businessId, { feed: activityFeed.feed }).catch((e) => console.warn('[AI learning]', businessId, e.code || e.message))
        if (Math.floor(now() / 60000) % 10 >= 5 && Math.floor(now() / 60000) % 10 < 7) await recordSync.sweep(businessId).catch((e) => console.warn('[AI record sync]', businessId, e.code || e.message))
        if (Math.floor(now() / 60000) % 10 < 2) await leadProgress.sync(businessId).catch((e) => console.warn('[AI lead progress]', businessId, e.code || e.message))
        if (repliedBadge && Math.floor(now() / 60000) % 10 >= 2 && Math.floor(now() / 60000) % 10 < 4) await repliedBadge.sync(businessId).catch((e) => console.warn('[AI replied badge]', businessId, e.code || e.message))
        // Every ~30 minutes: two email-list reads per sweep is plenty for a day-scale sequence.
        if (quoteFollowUps && Math.floor(now() / 60000) % 15 < 2) await quoteFollowUps.scan(businessId).catch((e) => console.warn('[AI quote follow-ups]', businessId, e.code || e.message))
        if (new Date(now()).getUTCHours() === 14) await captureOutcomes(businessId).catch(() => {}) // ~03:00 NZDT, once per two-minute tick in that hour is cheap and idempotent
      }
    } catch (e) { console.warn('[AI journey worker]', e.code || e.message) } finally { running = false }
  }

  return { engine, deps, tick, captureOutcomes, readinessFor, worker, converter, jobTimeReport, pollCrewLocations }
}

/** False for senders that are never a customer writing in: system mail, marketing, and ServiceM8's relay (its replies are read from the job by the quote-reply scan). */
export function looksLikeCustomer(email) {
  const from = String(email.from_address || '').toLowerCase()
  if (!from || /no-?reply|noreply|mailer-daemon|notification|newsletter|[@.]servicem8\.com|@xero\.com|@google\.com|@stripe\.com|@facebookmail\.com|@apps\.myob\.com|@(engage|email|mailer|news|marketing|notify)\./.test(from)) return false
  // Canva <product@engage.canva.com>, marketing@…: a mailbox name no person writes from.
  if (/(^|[<\s])(marketing|product|donotreply|do-not-reply)@/.test(from)) return false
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
