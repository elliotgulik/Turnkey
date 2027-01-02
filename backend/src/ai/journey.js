// The customer journey: one resumable state machine per enquiry.
//
//   new → identified → (awaiting_info ⇄) assessing → quoting → quote_sent
//       → accepted → slots_offered → booking → confirmed → closed
//   any state → escalated (a person takes over) | failed (recoverable error)
//
// Design rules
//  - Every outward action (an email, a quote, a booking) passes through
//    deps.gate(). "execute" performs it; "approve" parks it as a pending action
//    on the journey and raises an approval item; "blocked" stops.
//  - Every side effect is recorded under data.steps[key] before anything else
//    happens, so re-running advance() after a crash or a duplicate webhook does
//    not repeat it.
//  - Facts come only from the customer's messages (as data), Duet's own
//    assessment and engines, and business settings. Nothing is invented.
//  - All external systems are injected (deps), so the whole workflow is
//    testable with fakes and the same code runs against Gmail, ServiceM8,
//    LINZ and Supabase in production.

export const STATES = Object.freeze(['new', 'identified', 'awaiting_info', 'assessing', 'quoting', 'quote_sent', 'accepted', 'slots_offered', 'booking', 'confirmed', 'closed', 'escalated', 'failed', 'declined'])
export const MAX_QUESTION_ROUNDS = 2
import { assembleStoreys, evidenceFromAttributes, evidenceFromCustomerAnswer, storeyDecision } from './storeys.js'
import { estimateUnknowns, quantityFor } from './propertyAssessment.js'
import { personalObjectionReply } from './objections.js'
import { contactReviewReason } from './handoffSync.js'
import { parseStreetOnly } from './linz.js'
import { isVagueRequest } from './leadIntake.js'

export const SLOT_OFFER_COUNT = 3
export const CUSTOMER_NUDGE_DAYS = 3
export const CUSTOMER_GIVE_UP_DAYS = 14

const REQUIRED_FOR_QUOTE = ['property_address', 'services']
/**
 * A quotable address has a street number, or at least a named street: Elliot (20 Dec 2026) wants "Royton Avenue"
 * quoted for a typical home on the street with a "please confirm the address" line. A suburb alone ('Drury') is asked about.
 */
export function hasStreetAddress(a) { return /\d/.test(String(a || '')) || !!parseStreetOnly(a) }
const STOREY_QUESTION = 'Is your house one or two storeys on every side, or does it have a lower level at the back? A photo of the rear and any elevated sides will help us quote accurately.'
const STOREY_SENSITIVE = ['house_wash', 'windows', 'gutter', 'spider']
// Measured on a vague "full exterior" request; kept only when the property shows them.
const SCOPE_WORDS = { roof_treatment: 'roof treatment', gutter: 'gutter clean', windows: 'exterior windows', driveway: 'driveway and paths', deck: 'deck', fence: 'fence' }
const VAGUE_EXTRAS = ['roof_treatment', 'gutter', 'windows', 'driveway', 'deck', 'fence']
const VAGUE_ALWAYS = ['windows', 'roof_treatment']
/**
 * The storey answer from a lead form's notes, e.g. Meta's "how_many_storeys_is_your_property?: two".
 * Returns a propertyDetails-style value ('one' | 'two' | 'three_plus' | 'split') or null.
 */
export function storeysFromNotes(notes) {
  const m = String(notes || '').match(/(?:how[_ ]many[_ ])?stor(?:e)?ys?[^:\n]{0,40}\?*\s*:\s*([^\n·]+)/i)
  if (!m) return null
  const v = m[1].trim().toLowerCase().replace(/[_-]+/g, ' ')
  if (/split/.test(v)) return 'split'
  if (/^(3|three|3\+|three plus|three or more|more)/.test(v)) return 'three_plus'
  if (/^(2|two|double)/.test(v)) return 'two'
  if (/^(1|one|single)/.test(v)) return 'one'
  return null
}

/** Structured property details from the booking form or clarification form become customer-reported facts. */
export function factsFromPropertyDetails(pd = {}) {
  const f = {}
  if (!pd || typeof pd !== 'object') return f
  if (pd.unit) f.unit = String(pd.unit).slice(0, 20)
  const s = pd.storeys, rear = pd.rear_lower_level ?? pd.rearLowerLevel
  if (s && s !== 'unsure') {
    const front = s === 'one' || s === '1' || s === 1 ? 'single storey' : s === 'two' || s === '2' || s === 2 ? 'two storey' : s === 'three_plus' || s === '3' || s === 3 ? 'three storey' : 'split level'
    f.storeys = rear === 'yes' || rear === true ? `${front} at the front with a lower level at the back` : s === 'split' ? 'split level' : `${front} on every side`
    f.storeys_source = 'customer'
  } else if (rear === 'yes' || rear === true) { f.storeys = 'lower level at the back'; f.storeys_source = 'customer' }
  const access = Array.isArray(pd.access) ? pd.access.filter((a) => a && a !== 'none') : []
  if (access.length) f.access_requirements = access.map((a) => String(a).replace(/_/g, ' ')).join(', ')
  if (pd.detached_buildings === 'yes' || pd.detachedBuildings === true || pd.detached_buildings === true) f.detached_buildings = true
  return f
}

/**
 * @typedef {object} Journey
 * @property {string} id
 * @property {string} business_id
 * @property {string} state
 * @property {string|null} customer_id
 * @property {string|null} job_id
 * @property {string|null} quote_id
 * @property {string|null} thread_id
 * @property {string|null} email_address
 * @property {object} data  requested, facts, questions, assessment, quote, slots, booking, steps, pendingAction
 * @property {string|null} waiting_on  'customer' | 'approval' | 'system' | null
 * @property {string|null} next_action_at
 */

// Minutes before each retry of an approved quote whose ServiceM8 transfer failed (about four hours in all).
const SEND_RETRY_MINUTES = [2, 5, 10, 20, 40, 60, 120]
const STALE_UNREAD_MS = 3 * 86400000 // matches the worker's three-day window for reading an email again
export function createJourneyEngine(deps) {
  const { store, log, gate, now = () => Date.now() } = deps
  const iso = (ms = now()) => new Date(ms).toISOString()

  // ---------- helpers ----------
  function data(j) { j.data ||= {}; j.data.steps ||= {}; j.data.facts ||= {}; j.data.questions ||= { rounds: 0, asked: [] }; return j.data }
  function stepDone(j, key) { return !!data(j).steps[key] }
  function markStep(j, key, result) { data(j).steps[key] = { at: iso(), ...(result || {}) } }
  async function save(j, patch = {}) {
    Object.assign(j, patch, { updated_at: iso() })
    // A queued ServiceM8 transfer is polled every couple of minutes for its
    // first hour, whatever the customer-facing cadence says.
    const poll = handoffPollAt(j)
    if (poll && j.waiting_on !== 'approval' && !['closed', 'declined', 'escalated'].includes(j.state) && (!j.next_action_at || Date.parse(j.next_action_at) > poll)) j.next_action_at = iso(poll)
    await store.saveJourney(j)
    return j
  }
  /** What the vague-request paragraph needs: the house wash alone, and the extras added (as the customer would say them). */
  function scopeNoteFor(j) {
    const added = data(j).vagueExpanded?.added || []
    const lines = data(j).quote?.lines || []
    const extras = added.filter((k) => lines.some((l) => l.service === k)).map((k) => SCOPE_WORDS[k] || k.replace(/_/g, ' '))
    if (!extras.length) return null
    const hw = lines.find((l) => l.service === 'house_wash')
    return { houseWash: hw ? (hw.listInclGst ?? hw.priceInclGst) : null, extras }
  }

  async function activity(j, stage, outcome, summary, detail) {
    await log(j.business_id, { automation: j.data?.automation || 'email_assistant', stage, outcome, summary: String(summary).slice(0, 300), journey_id: j.id, customer_id: j.customer_id, job_id: j.job_id, detail: detail || {} })
  }
  async function setState(j, state, patch = {}) {
    const from = j.state
    await save(j, { state, ...patch })
    if (from !== state) await activity(j, 'journey_state', 'info', `${from} → ${state}`)
    return j
  }
  async function escalate(j, reason, payload = {}) {
    await setState(j, 'escalated', { waiting_on: 'approval', blocked_reason: reason, next_action_at: null })
    await deps.approvals.request({
      journeyId: j.id, businessId: j.business_id, step: 'escalation', kind: payload.kind || 'failed_automation', priority: payload.priority || 'high',
      title: payload.title || `Enquiry needs a person: ${reason}`.slice(0, 200), reason, payload: { ...payload, journeyId: j.id, state: j.state },
      idempotencyKey: `journey:${j.id}:escalation:${payload.key || reason}`.slice(0, 200), customerId: j.customer_id, jobId: j.job_id,
    })
    await activity(j, 'escalated', 'escalated', reason)
    return j
  }

  // ---------- ServiceM8 transfer ----------
  // Duet never writes to ServiceM8 directly. deps.handoff queues TurnKey's own
  // handoff (company, contacts, priced lines, PDF) for the saved quote and the
  // journey tracks it to completion. Queueing is not success: the activity log
  // reports "complete" only when the status says every step has finished.
  const HANDOFF_POLL_MS = 2 * 60000, HANDOFF_POLL_WINDOW_MS = 60 * 60000, HANDOFF_QUEUE_ATTEMPTS = 6
  function handoffPollAt(j) {
    const h = j.data?.handoff
    if (!h) return null
    const pending = ['quote', 'approved'].map((m) => h[m]).filter((x) => x && ['queued', 'pending', 'running', 'failed', 'not_queued'].includes(x.state))
    if (!pending.some((x) => now() - (Date.parse(x.queuedAt || x.at) || 0) < HANDOFF_POLL_WINDOW_MS)) return null
    return now() + HANDOFF_POLL_MS
  }
  const handoffLabel = (mode) => (mode === 'quote' ? 'quote' : 'work order')
  function handoffState(j) { return (data(j).handoff ||= {}) }
  /** The ServiceM8 job behind this enquiry, once TurnKey's transfer has created it. */
  function sm8JobUuid(j) {
    const h = data(j).handoff || {}
    for (const mode of ['approved', 'quote']) { const m = String(h[mode]?.url || '').match(/\/OpenJob\/([0-9a-f-]{36})/i); if (m) return m[1] }
    return null
  }
  /** Email the quote from ServiceM8 (PDF, guide, T&Cs) once the job exists and the connection may send. */
  async function sendQuoteThroughServiceM8(j) {
    const pend = data(j).sm8QuoteSend
    if (!pend || pend.state !== 'pending' || !deps.sm8Messaging) return null
    const jobUuid = sm8JobUuid(j)
    if (!jobUuid) return null
    pend.state = 'sending'; await save(j)
    try {
      const sender = pend.sender || (deps.senderName ? await deps.senderName(j.business_id).catch(() => null) : null)
      const r = await deps.sm8Messaging.sendQuote(j.business_id, { jobUuid, to: pend.to || j.email_address, firstName: pend.firstName || null, sender, confirmAddress: !!data(j).addressToConfirm, estimateNote: Number(data(j).quote?.uncertaintyPct) > 15 || data(j).quote?.uncertaintyPct == null || data(j).quote?.reliable === false, scopeNote: scopeNoteFor(j), idempotencyKey: `journey:${j.id}:quote:${pend.key || ''}` })
      Object.assign(pend, { state: 'sent', at: iso(), messageId: r.id || null, documents: r.documents, quoteFlagged: r.quoteFlagged })
      if (deps.records?.markQuoteSent && j.job_id) await deps.records.markQuoteSent({ businessId: j.business_id, jobId: j.job_id }).catch(() => {})
      data(j).emails ||= []; data(j).emails.push({ id: r.id || null, at: iso(), direction: 'sent', kind: 'quote' })
      await activity(j, 'quote_sent_servicem8', 'success', `Quote emailed to ${r.to} through ServiceM8 (quote PDF${r.documents ? ` + ${r.documents} document${r.documents > 1 ? 's' : ''}` : ''})${r.documentsMissing ? '; the Service Guide or T&Cs were not found in ServiceM8, so check the email' : ''}`, { jobUuid, messageId: r.id || null })
      await save(j)
      return r
    } catch (e) {
      Object.assign(pend, { state: e.code === 'SEND_STATE_UNKNOWN' ? 'unknown' : 'failed', error: String(e.message).slice(0, 300), at: iso() })
      await activity(j, 'quote_send_failed', 'failed', `ServiceM8 could not email the quote: ${e.message}. Open the job and press Send Quote.`, { jobUuid })
      await save(j)
      return null
    }
  }
  async function queueHandoff(j, mode) {
    if (!deps.handoff || !j.job_id) return null
    const h = handoffState(j), cur = h[mode]
    if (cur && (cur.state === 'skipped' || (cur.key && ['queued', 'pending', 'running', 'failed', 'succeeded'].includes(cur.state)))) return cur
    const attempts = (cur?.attempts || 0) + 1
    const r = await deps.handoff.queue({ businessId: j.business_id, jobId: j.job_id, mode })
    if (r.queued) {
      h[mode] = { key: r.key, state: 'queued', queuedAt: iso(), attempts, url: null }
      await activity(j, 'servicem8_handoff_queued', 'info', `ServiceM8 ${handoffLabel(mode)} transfer queued`, { mode, key: r.key })
      const review = contactReviewReason([data(j).facts.special_instructions, data(j).facts.access_requirements])
      if (review && !h.contactReview) {
        h.contactReview = { reason: review, at: iso() }
        await activity(j, 'servicem8_contact_review', 'info', `Enquiry mentions "${review}": TurnKey stores one customer contact, so check the bill payer and site contact on the ServiceM8 job before invoicing`, { mode })
      }
      await save(j)
    } else {
      const terminal = r.retry === false || attempts >= HANDOFF_QUEUE_ATTEMPTS
      h[mode] = { ...(cur || {}), key: null, state: terminal ? 'skipped' : 'not_queued', reason: r.reason, at: iso(), attempts }
      await activity(j, 'servicem8_handoff_skipped', terminal && r.retry !== false ? 'failed' : 'info', `ServiceM8 ${handoffLabel(mode)} transfer not queued: ${r.reason}`, { mode, attempts, retry: !terminal })
      await save(j)
    }
    return h[mode]
  }
  async function trackHandoffs(j) {
    if (!deps.handoff || !data(j).handoff) return
    const h = handoffState(j)
    for (const mode of ['quote', 'approved']) {
      const cur = h[mode]
      if (!cur) continue
      if (cur.state === 'not_queued') { await queueHandoff(j, mode); continue }
      if (!cur.key || !['queued', 'pending', 'running', 'failed'].includes(cur.state)) continue
      const s = await deps.handoff.status({ businessId: j.business_id, key: cur.key })
      cur.checkedAt = iso()
      if (s.url) cur.url = s.url
      if (s.done) {
        cur.state = 'succeeded'; cur.completedAt = iso(); cur.message = null
        await activity(j, 'servicem8_handoff_complete', 'success', `ServiceM8 ${handoffLabel(mode)} ready: customer, contacts, ${mode === 'quote' ? 'quoted' : 'approved'} lines and PDF transferred`, { mode, key: cur.key, url: cur.url })
        await save(j)
        if (mode === 'quote') await sendQuoteThroughServiceM8(j)
        continue
      }
      if (s.state === 'missing') { cur.state = 'not_queued'; cur.key = null; cur.reason = 'transfer_missing'; await save(j); continue }
      if (s.failed) {
        if (cur.state !== 'failed' || cur.message !== s.message) await activity(j, 'servicem8_handoff_failed', 'failed', s.message || `ServiceM8 ${handoffLabel(mode)} transfer failed`, { mode, key: cur.key })
        cur.state = 'failed'; cur.message = s.message || null
      } else if (s.state !== 'unknown') cur.state = s.state
      await save(j)
    }
  }
  /** Email acceptances are recorded on the TurnKey quote first; only a recorded acceptance earns the approved transfer. */
  async function recordAcceptance(j, via) {
    if (!j.quote_id || !deps.records.recordAcceptance) return true
    const r = await deps.records.recordAcceptance({ businessId: j.business_id, quoteId: j.quote_id, jobId: j.job_id, via })
    data(j).acceptance = { ...(data(j).acceptance || {}), recorded: r }
    if (r.recorded) await activity(j, 'quote_accepted_recorded', 'success', 'Acceptance recorded on the TurnKey quote: quote accepted, job won')
    if (r.recorded || r.already) return true
    await activity(j, 'quote_accepted_unrecorded', 'failed', `Acceptance could not be recorded on the quote: ${r.reason}`)
    return false
  }

  /**
   * Run an outward action through the gate. Returns true if performed now.
   * When approval is needed the action is parked on the journey.
   */
  async function guarded(j, step, { confidence = 1, escalations = [], category, valueInclGst, uncertaintyPct, title, payload, perform, mustApprove = null }) {
    const key = `${step}:${payload?.idempotencyKey || ''}`
    if (stepDone(j, key)) return true
    // mustApprove: always parked for an owner, whatever the mode (complaints, damage, refunds).
    const decision = mustApprove ? { action: 'approve', reasons: [mustApprove], priority: 'high' } : await gate({ businessId: j.business_id, step, confidence, escalations, category, valueInclGst, uncertaintyPct, journey: j })
    if (decision.action === 'blocked') {
      await save(j, { waiting_on: 'system', blocked_reason: decision.reasons.join('; '), next_action_at: iso(now() + 15 * 60000) })
      // 'skipped' is the activity-log outcome for a blocked step (the log's check constraint has no 'blocked').
      await activity(j, step, 'skipped', `Blocked: ${decision.reasons.join('; ')}`)
      return false
    }
    if (decision.action === 'execute') {
      const result = await perform(payload)
      markStep(j, key, { result, decision: 'execute' })
      await save(j, { blocked_reason: null })
      return true
    }
    // approve (or shadow): park it.
    data(j).pendingAction = { step, key, payload, title, reasons: decision.reasons, requestedAt: iso() }
    await save(j, { waiting_on: 'approval', blocked_reason: null, next_action_at: null })
    await deps.approvals.request({
      journeyId: j.id, businessId: j.business_id, step, kind: payload?.approvalKind || 'email_draft', priority: decision.priority || 'normal',
      title: title || step, reason: decision.reasons.join('; '), confidence, payload: { ...payload, journeyId: j.id, step },
      idempotencyKey: `journey:${j.id}:${key}`.slice(0, 200), customerId: j.customer_id, jobId: j.job_id,
    })
    await activity(j, step, 'escalated', `Waiting for approval: ${decision.reasons.join('; ')}`)
    return false
  }

  // ---------- entry points ----------

  /** A new inbound customer email. Finds or opens the journey and handles it. */
  async function onInboundEmail(businessId, email) {
    const dedupeKey = `inbound:${email.id}`
    let j = (email.thread_id && await store.findJourneyByThread(businessId, email.thread_id))
      || (email.from_address && await store.findOpenJourneyByEmail(businessId, normaliseEmail(email.from_address)))
    if (j && stepDone(j, dedupeKey)) return { journey: j, duplicate: true }
    if (!j) {
      j = await store.createJourney({ business_id: businessId, state: 'new', channel: 'email', thread_id: email.thread_id || null, email_address: normaliseEmail(email.from_address), customer_id: email.customer_id || null, data: { automation: 'email_assistant', steps: {}, facts: {}, questions: { rounds: 0, asked: [] }, emails: [] }, waiting_on: null, next_action_at: iso() })
      await activity(j, 'journey_opened', 'success', `Enquiry from ${email.from_address || 'unknown sender'}`)
    }
    if (!j.thread_id && email.thread_id) j.thread_id = email.thread_id
    data(j).emails ||= []
    data(j).emails.push({ id: email.id, at: email.sent_at, direction: 'received' })
    markStep(j, dedupeKey, {})
    await save(j, { last_email_id: email.id })
    try { await handleInbound(j, email) } catch (e) {
      // Reading failed (the model call, usually): forget this attempt so the worker's next pass reads the email again,
      // rather than leaving an enquiry nobody classified (four sat at "new" from 17 to 22 Dec 2026).
      delete data(j).steps[dedupeKey]
      data(j).emails = data(j).emails.filter((x) => x.id !== email.id)
      await save(j, {}).catch(() => {})
      throw e
    }
    return { journey: j }
  }

  /**
   * A lead from the booking page, Wix or Meta: the facts arrive structured, so
   * there is nothing to triage. The journey starts at identification and runs
   * the same assess -> quote -> gate path as an email enquiry; the quote is
   * written back onto the lead's own job instead of a new one.
   */
  async function onInboundLead(businessId, lead) {
    const dedupeKey = `lead:${lead.id || lead.key}`
    const email = normaliseEmail(lead.email)
    let j = email ? await store.findOpenJourneyByEmail(businessId, email) : null
    if (j && stepDone(j, dedupeKey)) return { journey: j, duplicate: true }
    if (!j) {
      j = await store.createJourney({ business_id: businessId, state: 'new', channel: 'web_lead', thread_id: null, email_address: email, customer_id: lead.customerId || null, job_id: lead.id || null, data: { automation: 'quote_generation', steps: {}, facts: {}, questions: { rounds: 0, asked: [] }, emails: [], lead: { jobId: lead.id, source: lead.source || null, submittedAt: lead.submittedAt || null } }, waiting_on: null, next_action_at: iso() })
      await activity(j, 'journey_opened', 'success', `Lead from ${lead.source || 'online form'}: ${lead.name || email || 'unknown'}`)
    }
    markStep(j, dedupeKey, {})
    const f = data(j).facts
    if (lead.name && !f.name) f.name = lead.name
    if (lead.phone && !f.phone) f.phone = lead.phone
    if (lead.address && !f.property_address) f.property_address = lead.address
    if (lead.notes && !f.special_instructions) f.special_instructions = lead.notes
    if (lead.requested?.length) data(j).requested = uniq([...(data(j).requested || []), ...lead.requested])
    if (lead.vague) { data(j).vagueScope = true; data(j).requested = uniq(['house_wash', ...(data(j).requested || [])]) }
    for (const [k, v] of Object.entries(factsFromPropertyDetails(lead.propertyDetails))) if (f[k] == null) f[k] = v
    if (f.storeys == null) { const st = storeysFromNotes(lead.notes || f.special_instructions); if (st) Object.assign(f, factsFromPropertyDetails({ storeys: st })) }
    data(j).lead = { ...(data(j).lead || {}), jobId: lead.id || null, eventId: lead.leadEventId || null, source: lead.source || null }
    data(j).metrics = { ...(data(j).metrics || {}), leadSavedAt: lead.leadSavedAt || lead.submittedAt || null, processingStartedAt: lead.processingStartedAt || iso() }
    data(j).lastTriage = { category: 'quote_request', confidence: 1, summary: `Lead asked for ${(lead.requested || []).join(', ') || 'unspecified services'}`, escalations: [], at: iso() }
    if (!email) {
      await save(j)
      await escalate(j, 'Lead has no email address, so Duet cannot reply; quote it by phone', { key: 'no_email' })
      return { journey: j }
    }
    if (['new'].includes(j.state)) await setState(j, 'identified', { waiting_on: null, next_action_at: iso() })
    else await save(j, { waiting_on: null, next_action_at: iso() })
    await advance(j)
    return { journey: j }
  }

  /**
   * A recognised objection to the quote. Nova's reply for it is drafted (sent only when the
   * email assistant mode allows); an unhappy-with-current-cleaner reply is a hot lead for a call.
   */
  async function handleObjection(j, email, t) {
    const ob = t.objection
    data(j).objections = [...(data(j).objections || []), { key: ob.key, emailId: email.id, at: iso() }]
    if (ob.hot) return escalate(j, `Hot lead: ${ob.label}. Call ${data(j).facts.name || j.email_address} rather than emailing.`, { key: `hot:${email.id}`, kind: 'customer_reply', priority: 'high', emailId: email.id, triage: t })
    const sender = deps.senderName ? await deps.senderName(j.business_id).catch(() => 'Elliot') : 'Elliot'
    const reply = await personalObjectionReply(deps.ai, ob.key, { firstName: String(data(j).facts.name || '').split(' ')[0], sender, customerText: email.body_text || email.snippet || '', lessons: deps.corrections ? await deps.corrections.lessons(j.business_id).catch(() => []) : [] })
    if (!reply) return escalate(j, `Customer reply needs a person: ${t.summary}`, { key: `review:${email.id}`, kind: 'customer_reply', priority: 'normal' })
    await guarded(j, 'answer_question', {
      confidence: t.confidence, category: 'objection', escalations: [], title: `Reply to ${data(j).facts.name || j.email_address} (${ob.label.toLowerCase()})`,
      payload: { approvalKind: 'email_draft', to: j.email_address, subject: reply.subject, bodyText: reply.body, threadId: j.thread_id, idempotencyKey: `objection:${email.id}`, inReplyTo: email.id, objection: ob.key, adapted: !!reply.adapted },
      perform: (p) => sendEmail(j, 'answer', p),
    })
    markStep(j, `objection:${email.id}`, { key: ob.key })
    if (j.waiting_on !== 'approval') await save(j, { waiting_on: 'customer' })
  }

  /** A complaint, damage claim or refund request: Claude drafts the reply; an owner checks it before it goes. */
  async function handleSensitive(j, email, t) {
    const message = await deps.compose(j, 'answer', { question: email.body_text || email.snippet || '', quote: data(j).quote, sensitive: t.escalations }).catch(() => null)
    if (!message?.body?.trim()) return false
    mergeFacts(j, t, email)
    await guarded(j, 'answer_question', {
      confidence: t.confidence, category: t.category, escalations: t.escalations,
      title: `Reply to ${data(j).facts.name || j.email_address} (${t.escalations.join(', ')}): check before sending`, mustApprove: `Customer ${t.escalations.join(', ')}: an owner checks the reply`,
      payload: { approvalKind: 'email_draft', to: j.email_address, subject: message.subject, bodyText: message.body, threadId: j.thread_id, idempotencyKey: `sensitive:${email.id}`, inReplyTo: email.id, customerText: String(email.body_text || email.snippet || '').slice(0, 2000) },
      perform: (p) => sendEmail(j, 'answer', p),
    })
    markStep(j, `sensitive:${email.id}`, { escalations: t.escalations })
    if (j.waiting_on !== 'approval') await save(j, { waiting_on: 'customer' })
    return true
  }

  async function handleInbound(j, email) {
    const t = await deps.triage(j, email)
    data(j).lastTriage = { category: t.category, confidence: t.confidence, summary: t.summary, escalations: t.escalations, at: iso() }
    await activity(j, 'email_classified', 'success', `${t.category} (${Math.round(t.confidence * 100)}%): ${t.summary}`)
    if (t.category === 'spam') { await save(j, { waiting_on: null }); if (j.state === 'new') await setState(j, 'closed', { blocked_reason: 'spam' }); return }
    if (t.escalations.includes('needs_review')) return escalate(j, `Customer reply needs a person (automated reading is off): ${t.summary}`, { key: `review:${email.id}`, kind: 'customer_reply', priority: 'normal' })
    // Elliot (20 Dec 2026): every customer email gets a drafted reply. A complaint, damage claim or refund request is
    // drafted too and parked at high priority (the escalation keeps it from ever going out unseen).
    if (!t.injectionSuspected && !t.escalations.includes('prompt_injection') && t.escalations.some((e) => ['complaint', 'damage', 'refund'].includes(e))) {
      const drafted = await handleSensitive(j, email, t)
      if (drafted) return
    }
    if (t.injectionSuspected || t.escalations.some((e) => ['complaint', 'damage', 'refund', 'prompt_injection'].includes(e))) {
      return escalate(j, t.escalations.includes('prompt_injection') ? 'Email contains instructions aimed at the assistant' : `Customer message needs a person (${t.escalations.join(', ')})`, { kind: t.escalations.includes('complaint') ? 'complaint' : 'failed_automation', key: email.id, emailId: email.id, triage: t })
    }
    mergeFacts(j, t, email)
    const st = j.state
    if (t.category === 'objection' && t.objection?.key) return handleObjection(j, email, t)
    if (t.category === 'cancellation' && ['confirmed', 'booking', 'slots_offered', 'accepted'].includes(st)) return handleCancellation(j, email, t)
    if (t.category === 'reschedule_request' && ['confirmed', 'booking'].includes(st)) return handleReschedule(j, email, t)
    if (st === 'awaiting_info') {
      data(j).questions.pendingAnswers = t.answers || {}
      await setState(j, 'assessing', { waiting_on: null, next_action_at: iso() })
    } else if (st === 'quote_sent') {
      // A reply filed under quote_acceptance can still be a no: the acceptance field decides.
      if (t.acceptance === 'accepted' || (t.category === 'quote_acceptance' && !t.acceptance)) {
        data(j).acceptance = { via: 'email', emailId: email.id, at: iso() }
        if (!(await recordAcceptance(j, 'email'))) return escalate(j, `Customer accepted by email but the quote could not be marked accepted (${data(j).acceptance.recorded?.reason || 'unknown'})`, { key: 'acceptance' })
        await setState(j, 'accepted', { waiting_on: null, next_action_at: iso() })
        await queueHandoff(j, 'approved')
      }
      else if (t.acceptance === 'declined') {
        await setState(j, 'declined', { waiting_on: null, next_action_at: null }); await activity(j, 'quote_declined', 'info', 'Customer declined by email')
        // Elliot (21 Dec 2026): a declined quote is marked Unsuccessful in ServiceM8 too.
        if (deps.markJobUnsuccessful) await deps.markJobUnsuccessful(j).then((r) => r && activity(j, 'quote_marked_unsuccessful', 'success', `ServiceM8 job marked Unsuccessful (${r})`), (e) => activity(j, 'quote_marked_unsuccessful', 'failed', `Could not mark the ServiceM8 job Unsuccessful: ${e.message}`))
      }
      else if (t.scopeChange?.length) { data(j).requested = uniq([...(data(j).requested || []), ...t.scopeChange]); data(j).scopeChangedAt = iso(); await setState(j, 'assessing', { waiting_on: null, next_action_at: iso() }) }
      else { data(j).openQuestion = { emailId: email.id, text: t.summary }; await save(j, { waiting_on: null, next_action_at: iso() }) }
    } else if (st === 'slots_offered') {
      if (t.selectedSlot != null) { data(j).slots.selected = t.selectedSlot; await setState(j, 'booking', { waiting_on: null, next_action_at: iso() }) }
      else if (t.preferredTimes?.length) { data(j).facts.preferred_times = t.preferredTimes; data(j).slots = null; await setState(j, 'accepted', { waiting_on: null, next_action_at: iso() }) }
      else { data(j).openQuestion = { emailId: email.id, text: t.summary }; await save(j, { waiting_on: null, next_action_at: iso() }) }
    } else if (['new', 'identified'].includes(st)) {
      await setState(j, 'identified', { waiting_on: null, next_action_at: iso() })
    } else if (['confirmed', 'closed', 'declined'].includes(st)) {
      data(j).openQuestion = { emailId: email.id, text: t.summary }; await save(j, { waiting_on: null, next_action_at: iso() })
    } else {
      await save(j, { waiting_on: null, next_action_at: iso() })
    }
    await advance(j)
  }

  function mergeFacts(j, t, email = null) {
    const f = data(j).facts
    const x = t.extracted || {}
    if (x.property_address && !f.property_address) f.property_address = x.property_address
    if (x.customer?.name && !f.name) f.name = x.customer.name
    if (x.customer?.phone && !f.phone) f.phone = x.customer.phone
    if (x.preferred_times?.length) f.preferred_times = x.preferred_times
    if (x.access_requirements) f.access_requirements = x.access_requirements
    if (x.special_instructions) f.special_instructions = x.special_instructions
    if (x.services?.length) data(j).requested = uniq([...(data(j).requested || []), ...x.services.filter((s) => s !== 'other')])
    if (!data(j).quote && isVagueRequest([t.summary, x.special_instructions, email?.body_text, email?.snippet, email?.subject].filter(Boolean).join(' '))) { data(j).vagueScope = true; data(j).requested = uniq(['house_wash', ...(data(j).requested || [])]) }
    for (const [k, v] of Object.entries(t.answers || {})) if (v != null && v !== '') f[k] = v
    if (t.photos?.length) { f.photos = [...(f.photos || []), ...t.photos] }
  }

  /**
   * Answers from a secure form (clarification or slot choice). The authoritative
   * structured reply: applied to the journey and queued for the worker; nothing
   * is inferred from prose. Returns the journey, or null if it is not waiting.
   */
  async function onStructuredAnswers(journeyId, { purpose, answers = {} }) {
    const j = await store.getJourney(journeyId)
    if (!j) return null
    const f = data(j).facts
    if (purpose === 'slots') {
      if (!['slots_offered', 'accepted'].includes(j.state) || !data(j).slots?.offered) { await activity(j, 'form_answer_ignored', 'info', 'Slot choice arrived but no offer is open'); return j }
      if (answers.slot != null && data(j).slots.offered.some((o) => o.option === Number(answers.slot))) { data(j).slots.selected = Number(answers.slot); await activity(j, 'slot_chosen', 'success', `Customer chose option ${answers.slot} on the booking form`); await setState(j, 'booking', { waiting_on: null, next_action_at: iso() }) }
      else if (answers.preferred_times) { f.preferred_times = [String(answers.preferred_times)]; data(j).slots = null; await activity(j, 'slot_preference', 'info', `Customer asked for other times: ${answers.preferred_times}`); await setState(j, 'accepted', { waiting_on: null, next_action_at: iso() }) }
      return j
    }
    const pending = {}
    if (answers.property_address) f.property_address = answers.unit ? `${answers.unit}/${answers.property_address}` : answers.property_address
    if (answers.services?.length) data(j).requested = uniq([...(data(j).requested || []), ...answers.services.filter((s) => s !== 'other')])
    Object.assign(f, factsFromPropertyDetails(answers))
    if (f.storeys && f.storeys_source === 'customer') pending.storeys = f.storeys
    if (answers.perimeter_m) pending.perimeter_m = answers.perimeter_m
    if (answers.footprint_m2) pending.footprint_m2 = answers.footprint_m2
    if (answers.preferred_times) f.preferred_times = [String(answers.preferred_times)]
    if (answers.notes) f.special_instructions = [f.special_instructions, String(answers.notes)].filter(Boolean).join(' · ')
    data(j).questions.pendingAnswers = { ...(data(j).questions.pendingAnswers || {}), ...pending }
    data(j).questions.answeredForm = { at: iso(), keys: Object.keys(answers) }
    await activity(j, 'form_answered', 'success', `Customer answered on the form: ${Object.keys(answers).join(', ')}`)
    if (j.state === 'awaiting_info') await setState(j, 'assessing', { waiting_on: null, next_action_at: iso() })
    else if (['new', 'identified', 'escalated'].includes(j.state)) await setState(j, 'identified', { waiting_on: null, next_action_at: iso() })
    else await save(j, { next_action_at: iso() })
    return j
  }

  /** Approval decided in the inbox. */
  async function onApprovalDecision(journeyId, { status, editedPayload, actor }) {
    const j = await store.getJourney(journeyId)
    if (!j) return null
    const pending = data(j).pendingAction
    if (status === 'rejected') {
      data(j).pendingAction = null
      await setState(j, 'escalated', { waiting_on: 'approval', blocked_reason: 'Rejected in the approval inbox' })
      await activity(j, 'approval_rejected', 'info', `Rejected by ${actor || 'staff'}`)
      return j
    }
    if (!pending) { await save(j, { waiting_on: null, next_action_at: iso() }); await advance(j); return j }
    const payload = { ...pending.payload, ...(editedPayload || {}) }
    let result
    try { result = await performStep(j, pending.step, payload) }
    catch (e) {
      // A failed ServiceM8 transfer keeps retrying in the background (rate limits clear within minutes), but the
      // enquiry used to stay parked on its approval and never looked again, so the quote was never emailed
      // (three quotes on 27 Dec 2026). Keep the approved send and let the worker finish it.
      if (pending.step === 'send_quote' && e?.code === 'HANDOFF_FAILED' && handoffState(j).quote?.state === 'failed') {
        data(j).sendRetry = { attempts: 0, since: iso(), actor: actor || null, editedPayload: editedPayload || null, error: String(e.message).slice(0, 300) }
        await save(j, { waiting_on: 'system', blocked_reason: 'ServiceM8 transfer failed; Radar is retrying the send', next_action_at: iso(now() + SEND_RETRY_MINUTES[0] * 60000) })
        await activity(j, 'quote_send_retry', 'info', 'ServiceM8 transfer failed. Radar will check again and send the quote once the transfer lands')
        e.willRetry = true
      }
      throw e
    }
    Object.defineProperty(j, 'lastActionResult', { value: result, enumerable: false, configurable: true, writable: true })
    markStep(j, pending.key, { result, decision: 'approved', actor })
    data(j).pendingAction = null
    await save(j, { waiting_on: null, next_action_at: iso() })
    await activity(j, pending.step, 'success', `Approved by ${actor || 'staff'}`)
    await advance(j)
    return j
  }

  /**
   * A customer accepted by replying to the ServiceM8 quote email (also on a job already marked
   * Unsuccessful: Elliot, 21 Dec 2026, "book the unsuccessful jobs if they then respond they want to book").
   * Records the acceptance and runs the normal booking flow (times offered, booked on their reply).
   */
  async function onAcceptedByReply(journeyId, via = 'servicem8_reply') {
    const j = await store.getJourney(journeyId)
    if (!j || !['quote_sent', 'quoting', 'declined', 'closed', 'escalated', 'failed'].includes(j.state)) return { journey: j, started: false }
    const wasClosed = ['declined', 'closed', 'escalated', 'failed'].includes(j.state)
    data(j).acceptance = { via, at: iso(), reopened: wasClosed }
    if (j.quote_id) await recordAcceptance(j, 'email').catch(() => {})
    await setState(j, 'accepted', { waiting_on: null, next_action_at: iso() })
    await activity(j, 'quote_accepted', 'success', wasClosed ? 'Customer came back and accepted the quote by email (job reopened)' : 'Customer accepted the quote by email')
    await queueHandoff(j, 'approved')
    await advance(j)
    return { journey: j, started: true }
  }

  /** The public quote page recorded an acceptance (polled by the worker). */
  async function onQuoteAccepted(journeyId) {
    const j = await store.getJourney(journeyId)
    if (!j || !['quote_sent', 'quoting'].includes(j.state)) return j
    data(j).acceptance = { via: 'public_quote_page', at: iso() }
    await setState(j, 'accepted', { waiting_on: null, next_action_at: iso() })
    await activity(j, 'quote_accepted', 'success', 'Customer approved the quote online')
    await queueHandoff(j, 'approved')
    await advance(j)
    return j
  }

  // ---------- the state machine ----------
  async function advance(j) {
    if (j.waiting_on === 'approval' || ['closed', 'escalated', 'declined'].includes(j.state)) return j
    let guardLoops = 0
    let prev = null
    while (guardLoops++ < 12 && prev !== `${j.state}:${j.waiting_on}`) {
      prev = `${j.state}:${j.waiting_on}`
      try {
        switch (j.state) {
          case 'new':
          case 'identified': await stepIdentify(j); break
          case 'awaiting_info': await stepAwaiting(j); break
          case 'assessing': await stepAssess(j); break
          case 'quoting': await stepQuote(j); break
          case 'quote_sent': await stepQuoteSent(j); break
          case 'accepted': await stepOfferSlots(j); break
          case 'slots_offered': await stepSlotsOffered(j); break
          case 'booking': await stepBook(j); break
          case 'confirmed': await stepConfirmed(j); break
          case 'failed': await stepRetry(j); break
          default: return j
        }
      } catch (e) {
        // The paid-AI daily limit is not a fault in this enquiry: wait and try again, never hand it to a person for that.
        if (e?.code === 'AI_LIMIT') {
          await activity(j, 'journey_error', 'info', 'AI daily limit reached; retrying shortly', { state: j.state })
          await save(j, { state: 'failed', waiting_on: 'system', blocked_reason: e.message, next_action_at: iso(now() + 30 * 60000), data: { ...data(j), resumeState: j.state === 'failed' ? data(j).resumeState : j.state } })
          return j
        }
        const attempts = (data(j).failures = (data(j).failures || 0) + 1)
        await activity(j, 'journey_error', 'failed', `${e.code || e.message}`, { state: j.state })
        if (attempts >= 3 || e.permanent) return escalate(j, `Automation failed ${attempts} times at ${j.state}: ${e.message}`, { key: 'failure' })
        await save(j, { state: 'failed', waiting_on: 'system', blocked_reason: e.message, next_action_at: iso(now() + Math.min(60, 5 * 2 ** attempts) * 60000), data: { ...data(j), resumeState: j.state === 'failed' ? data(j).resumeState : j.state } })
        return j
      }
      if (j.waiting_on) return j
    }
    return j
  }

  async function stepRetry(j) {
    const back = data(j).resumeState || 'identified'
    data(j).resumeState = null
    await setState(j, back, { waiting_on: null })
  }

  async function stepIdentify(j) {
    const f = data(j).facts
    // Nothing has been read yet: wait, and make no customer record for an email nobody has classified.
    if (!data(j).requested?.length && !data(j).lastTriage) { await save(j, { waiting_on: 'system' }); return }
    if (!j.customer_id) {
      const r = await deps.identity.resolveCustomer({ businessId: j.business_id, email: j.email_address, name: f.name || null, phone: f.phone || null, address: f.property_address || null })
      j.customer_id = r.customerId
      if (r.created) await activity(j, 'customer_created', 'success', 'New customer record created from the enquiry')
      else if (r.customer) { f.name ||= r.customer.name; f.phone ||= r.customer.phone; if (!f.property_address && r.customer.address) { f.property_address = r.customer.address; f.addressFromRecord = true } }
    }
    const missing = REQUIRED_FOR_QUOTE.filter((k) => (k === 'services' ? !data(j).requested?.length : k === 'property_address' ? !hasStreetAddress(f[k]) : !f[k]))
    if (missing.length) return askCustomer(j, missing.map((m) => ({ key: m, why: m === 'property_address' && f.property_address ? 'the address given has no street number' : 'needed to prepare a quote', question: m === 'property_address' ? 'What is the full street address of the property (number, street and suburb)?' : undefined })))
    await setState(j, 'assessing', { waiting_on: null })
  }

  async function askCustomer(j, items) {
    const q = data(j).questions
    const fresh = items.filter((it) => !q.asked.some((a) => a.key === it.key && a.round === q.rounds + 1))
    if (!fresh.length && q.rounds > 0) return escalate(j, 'Customer did not provide the information needed', { key: 'noinfo' })
    if (q.rounds >= MAX_QUESTION_ROUNDS) return escalate(j, `Still missing ${items.map((i) => i.key).join(', ')} after ${q.rounds} rounds of questions`, { key: 'rounds' })
    const round = q.rounds + 1
    let clarifyUrl = null
    if (deps.clarify?.create) {
      const form = await deps.clarify.create({ businessId: j.business_id, journeyId: j.id, purpose: 'details', items })
      clarifyUrl = form.url; q.openForm = { token: form.token, round, at: iso() }
    }
    const message = await deps.compose(j, 'questions', { items, round, clarifyUrl })
    const performed = await guarded(j, 'ask_customer', {
      confidence: data(j).lastTriage?.confidence ?? 0.9, category: data(j).lastTriage?.category || 'new_enquiry', escalations: message.needsHuman ? ['low_confidence'] : [],
      title: `Ask ${data(j).facts.name || j.email_address || 'customer'} for ${items.map((i) => i.key.replace(/_/g, ' ')).join(', ')}`,
      payload: { approvalKind: 'email_draft', to: j.email_address, subject: message.subject, bodyText: message.body, threadId: j.thread_id, idempotencyKey: `q${round}`, items },
      perform: (p) => sendEmail(j, 'questions', p),
    })
    if (performed) {
      q.rounds = round
      q.asked.push(...items.map((it) => ({ ...it, round, at: iso() })))
      await setState(j, 'awaiting_info', { waiting_on: 'customer', next_action_at: iso(now() + CUSTOMER_NUDGE_DAYS * 86400000) })
    }
  }

  async function stepAwaiting(j) {
    // Reached by the worker when the customer hasn't replied.
    const q = data(j).questions
    const lastAsk = q.asked.at(-1)?.at
    if (!lastAsk) return setState(j, 'identified', { waiting_on: null })
    const days = (now() - Date.parse(lastAsk)) / 86400000
    if (days >= CUSTOMER_GIVE_UP_DAYS) { await setState(j, 'closed', { waiting_on: null, blocked_reason: 'No reply from customer' }); return }
    if (days >= CUSTOMER_NUDGE_DAYS && !stepDone(j, `nudge:${q.rounds}`)) {
      const message = await deps.compose(j, 'nudge', { items: q.asked.filter((a) => a.round === q.rounds) })
      await guarded(j, 'nudge_customer', { confidence: 0.95, category: 'general', title: 'Follow up unanswered questions', payload: { approvalKind: 'email_draft', to: j.email_address, subject: message.subject, bodyText: message.body, threadId: j.thread_id, idempotencyKey: `nudge${q.rounds}` }, perform: (p) => sendEmail(j, 'nudge', p) })
      markStep(j, `nudge:${q.rounds}`, {})
      await save(j, { waiting_on: 'customer', next_action_at: iso(now() + (CUSTOMER_GIVE_UP_DAYS - CUSTOMER_NUDGE_DAYS) * 86400000) })
      return
    }
    await save(j, { waiting_on: 'customer', next_action_at: iso(now() + 86400000) })
  }

  async function stepAssess(j) {
    const f = data(j).facts
    // A vague request is measured for every service we could offer; the ones the property doesn't show are dropped after.
    const asked = data(j).requested || []
    let requested = data(j).vagueScope && !data(j).vagueExpanded ? uniq([...asked, ...VAGUE_EXTRAS]) : asked
    const answers = data(j).questions.pendingAnswers || {}
    data(j).questions.pendingAnswers = null
    const t0 = now()
    const key = deps.cache?.key ? deps.cache.key({ address: f.property_address }) : null
    let a = null, reused = false
    if (key && deps.cache?.findReusable && !data(j).scopeChangedAt && !Object.keys(answers).length) {
      const reuse = await deps.cache.findReusable({ businessId: j.business_id, key, requested }).catch(() => ({ hit: false }))
      if (reuse.hit) { const row = reuse.row; a = { assessmentId: row.id, attributes: row.attributes, quantities: row.quantities, lat: row.lat, lng: row.lng, unknowns: [], sources: ['property_cache'], propertyMatch: { ambiguous: false }, cached: true }; reused = true }
    }
    if (!a) a = await deps.assess.run({ businessId: j.business_id, journeyId: j.id, customerId: j.customer_id, address: f.property_address, requested, customerAnswers: { ...f, ...answers }, photos: f.photos || [] })
    // Storeys per elevation (imagery, records, customer answer); never defaults to single storey.
    let storeys = null
    // Without imagery providers the per-elevation model still assembles the customer's own answer and any structured records; nothing defaults.
    const storeyAssess = deps.storeys?.assess || (async ({ attributes, answers: ans, customerAnswer, requested: req }) => { const st = assembleStoreys([...evidenceFromAttributes(attributes, ans), ...evidenceFromCustomerAnswer(customerAnswer)]); return { ...st, decision: storeyDecision({ storeys: st, requested: req }) } })
    {
      storeys = await storeyAssess({ lat: a.lat, lng: a.lng, attributes: a.attributes || {}, answers: { ...f, ...answers }, customerAnswer: answers.storeys ?? f.storeys ?? null, requested, verified: f.storeysVerified || [] }).catch((e) => ({ classification: 'unknown', unseenSides: ['front', 'rear', 'left', 'right'], sources: [], error: e.code || e.message, decision: { action: 'ask', question: STOREY_QUESTION, why: 'storey assessment failed' } }))
      if (storeys.classification !== 'unknown' && storeys.maxExposedLevels != null && !(a.attributes?.storeys?.value >= 1 && a.attributes.storeys.status === 'measured')) {
        a.attributes = { ...(a.attributes || {}), storeys: { value: storeys.maxExposedLevels, unit: 'storeys', status: storeys.verified ? 'measured' : storeys.sources.includes('customer') && !storeys.sources.includes('imagery') ? 'customer_reported' : 'inferred', source: storeys.basis || storeys.sources[0] || 'storeys', evidence: { classification: storeys.classification, unseenSides: storeys.unseenSides } } }
        a.unknowns = (a.unknowns || []).filter((u) => u.attribute !== 'storeys')
      }
    }
    data(j).assessment = { id: a.assessmentId || null, at: iso(), attributes: a.attributes, quantities: a.quantities, lat: a.lat, lng: a.lng, unknowns: a.unknowns, sources: a.sources, propertyMatch: a.propertyMatch, reused, storeys }
    data(j).timings = { ...(data(j).timings || {}), assess: { ms: now() - t0, reused, at: iso() } }
    // Nothing on the map matches what they typed: ask them for the address (no person needed), once per address given.
    if (a.propertyMatch?.ambiguous) {
      if (!stepDone(j, `address_asked:${f.property_address || ''}`)) {
        markStep(j, `address_asked:${f.property_address || ''}`, { reason: a.propertyMatch.reason })
        return askCustomer(j, [{ key: 'property_address', why: `we couldn't find "${f.property_address || ''}" on the map`, question: 'What is the full street address of the property (number, street and suburb)?' }])
      }
      return escalate(j, `Property could not be identified with confidence: ${a.propertyMatch.reason}`, { key: 'property' })
    }
    // Vague request: keep only the extras the property itself shows (measured from outlines), before any estimating
    // fills gaps, so a deck or fence that isn't there never gets a made-up size.
    if (data(j).vagueScope && !data(j).vagueExpanded) {
      // Elliot (22 Dec 2026): a vague request always gets house wash, windows and roof treatment; anything else
      // (driveway, deck, fence, gutters) only when the property shows it.
      const seen = VAGUE_EXTRAS.filter((k) => !asked.includes(k) && Number(a.quantities?.[k]?.quantity) > 0 && (VAGUE_ALWAYS.includes(k) || !['unknown', 'inferred'].includes(a.quantities[k].status)))
      const dropped = new Set(VAGUE_EXTRAS.filter((k) => !asked.includes(k) && !seen.includes(k)))
      const ATTR = { driveway: ['driveway_m2'], deck: ['deck_m2'], fence: ['fence_m', 'fence_sides'] }
      const droppedAttrs = new Set([...dropped].flatMap((k) => ATTR[k] || []))
      requested = uniq([...asked, ...seen])
      a.quantities = Object.fromEntries(Object.entries(a.quantities || {}).filter(([k]) => requested.includes(k)))
      a.unknowns = (a.unknowns || []).filter((u) => !droppedAttrs.has(u.attribute) && !dropped.has(u.service))
      data(j).requested = requested; data(j).vagueExpanded = { added: seen, at: iso() }
      await activity(j, 'scope_expanded', 'success', `Vague request ("full exterior" or similar): quoting house wash plus ${seen.join(', ') || 'nothing else measurable'}`)
    }
    const unknowns = [...(a.unknowns || [])]
    const assumptions = []
    if (a.propertyMatch?.guessed) {
      assumptions.push(a.propertyMatch.streetOnly ? `${a.propertyMatch.reason}. The quote asks the customer to confirm the address.` : `Address not certain: quoted for ${a.propertyMatch.full}${a.propertyMatch.alternatives?.length ? ` (also matches ${a.propertyMatch.alternatives.join('; ')})` : ''}. The quote asks the customer to confirm it.`)
      f.property_address = a.propertyMatch.full
      data(j).addressToConfirm = a.propertyMatch.full
    }
    if (storeys?.decision?.action === 'review') assumptions.push(`Storey evidence needs a look: ${storeys.decision.why || 'conflicting sources'}`)
    if(storeys?.decision?.action==='ask'&&!unknowns.some(u=>u.attribute==='storeys'))unknowns.push({attribute:'storeys',why:storeys.decision.why,ask:'question',question:STOREY_QUESTION})
    if (unknowns.some((u) => !u.ask)) return escalate(j, `Property cannot be assessed reliably: ${unknowns.map((u) => u.attribute).join(', ')}`, { key: 'assess' })
    const storeyKnown = a.attributes?.storeys?.value >= 1
    if (!storeyKnown && requested.some((s) => STOREY_SENSITIVE.includes(s)) && !unknowns.some((u) => u.attribute === 'storeys')) unknowns.push({ attribute: 'storeys', why: storeys?.decision?.why || 'storeys unknown', ask: 'question', question: STOREY_QUESTION })
    if (unknowns.length) {
      // Elliot (16 Dec 2026): never hold a lead to ask for measurements. Fill what the
      // imagery could not settle with a labelled best guess; staff see every assumption
      // beside the price on the approval card and confirm or correct it before it goes out.
      const notes = [f.special_instructions, f.notes, f.storeys].filter(Boolean).join(' ')
      const est = estimateUnknowns(a.attributes || {}, requested, { notes })
      a.attributes = est.attributes
      a.quantities = Object.fromEntries(requested.map((s) => [s, quantityFor(s, a.attributes, { ...f, ...answers })]))
      a.unknowns = []
      assumptions.push(...est.assumptions)
      await activity(j, 'assessment_estimated', 'success', `Estimated rather than asked: ${est.assumptions.join('; ') || unknowns.map((u) => u.attribute).join(', ')}`)
    }
    data(j).assessment = { ...data(j).assessment, attributes: a.attributes, quantities: a.quantities, unknowns: [], assumptions, estimated: assumptions.length > 0 }
    if (!reused && !assumptions.length && key && deps.cache?.save && a.assessmentId !== undefined) await deps.cache.save({ businessId: j.business_id, key, address: f.property_address, assessment: a, measurementSource: a.evidence?.outlineSource || a.sources?.[0] || 'assessor', imageryDate: a.evidence?.captureDate || null, evidenceHash: a.evidence?.hash || 'none', confidence: null, scope: requested }).catch(() => null)
    await setState(j, 'quoting', { waiting_on: null })
  }

  async function stepQuote(j) {
    const a = data(j).assessment
    const f = data(j).facts
    const lines = (data(j).requested || []).map((s) => ({ service: s, quantity: a.quantities?.[s]?.quantity ?? null, unit: a.quantities?.[s]?.unit, sides:a.quantities?.[s]?.sides, status: a.quantities?.[s]?.status, uncertaintyPct: a.quantities?.[s]?.uncertaintyPct }))
    const storeysKnown = a.attributes?.storeys?.value ?? (Number(f.storeys) >= 1 ? Number(f.storeys) : null)
    if (storeysKnown == null && (data(j).requested || []).some((s) => STOREY_SENSITIVE.includes(s))) return escalate(j, 'Storeys are unknown and the price depends on them; Duet does not assume single storey', { key: 'storeys' })
    const tq = now()
    const q = await deps.quote.build({ businessId: j.business_id, journeyId: j.id, customerId: j.customer_id, lines, storeys: storeysKnown ?? 1, access: a.attributes?.access?.value || f.access || 'standard', roofComplexity: a.attributes?.roof_complexity?.value, lat: a.lat, lng: a.lng })
    data(j).quote = { ...q, at: iso() }
    data(j).timings = { ...(data(j).timings || {}), price: { ms: now() - tq, at: iso() } }
    data(j).metrics = { ...(data(j).metrics || {}), quoteReadyAt: iso() }
    if (!q.ok) return escalate(j, q.reason || 'Quote could not be produced automatically', { key: 'quote', kind: 'pricing_anomaly', quote: q })
    const esc = [...(q.escalations || [])]
    if (q.belowMinimum) esc.push('below_minimum_margin')
    if ((data(j).requested || []).includes('commercial')) esc.push('commercial')
    const prior = stepDone(j, 'create_quote') ? data(j).steps.create_quote : null
    const stale = prior && data(j).scopeChangedAt && data(j).scopeChangedAt >= prior.at
    const created = prior && !stale ? prior.result : null
    const message = await deps.compose(j, 'quote', { quote: q, publicUrl: created?.publicUrl || null })
    const storeyAttr = a.attributes?.storeys
    const performed = await guarded(j, 'send_quote', {
      confidence: Math.min(data(j).lastTriage?.confidence ?? 0.9, q.confidenceScore ?? 1), escalations: esc, category: 'quote_request', valueInclGst: q.customerTotalInclGst, uncertaintyPct: q.uncertaintyPct,
      title: `Quote ready: $${q.customerTotalInclGst} for ${f.name || j.email_address}${f.property_address ? `, ${f.property_address}` : ''}`,
      payload: {
        approvalKind: 'quote', to: j.email_address, threadId: j.thread_id, idempotencyKey: `quote:${q.fingerprint}`, quote: publicQuote(q), delivery: quoteDelivery(),
        // With ServiceM8 delivery the customer email is ServiceM8's own Send Quote, so there is no draft to show.
        ...(quoteDelivery() === 'email' ? { subject: message.subject, bodyText: message.body } : {}),
        // What staff check before pressing Send: where, what was measured, what was assumed.
        property: { address: f.property_address || null, lat: a.lat ?? null, lng: a.lng ?? null },
        storeys: storeyAttr?.value != null ? { value: storeyAttr.value, status: storeyAttr.status || null } : null,
        assumptions: a.assumptions || [], uncertaintyPct: q.uncertaintyPct ?? null, packageDiscountRate: q.packageDiscountRate ?? null,
      },
      perform: (p) => sendQuoteNow(j, p),
    })
    if (performed) { data(j).metrics = { ...(data(j).metrics || {}), quoteSentAt: iso() }; await setState(j, 'quote_sent', { waiting_on: 'customer', next_action_at: iso(now() + 86400000) }) }
  }

  async function stepQuoteSent(j) {
    const oq = data(j).openQuestion
    if (oq && !stepDone(j, `answer:${oq.emailId}`)) {
      const message = await deps.compose(j, 'answer', { question: oq.text, quote: data(j).quote })
      await guarded(j, 'answer_question', {
        confidence: data(j).lastTriage?.confidence ?? 0.8, category: data(j).lastTriage?.category || 'service_question', escalations: message.needsHuman ? ['low_confidence'] : [],
        title: `Answer ${data(j).facts.name || j.email_address}'s question`,
        payload: { approvalKind: 'email_draft', to: j.email_address, subject: message.subject, bodyText: message.body, threadId: j.thread_id, idempotencyKey: `answer:${oq.emailId}` },
        perform: (p) => sendEmail(j, 'answer', p),
      })
      markStep(j, `answer:${oq.emailId}`, {})
      data(j).openQuestion = null
      if (j.waiting_on === 'approval') return
    }
    // Acceptance arrives by email (handleInbound) or the public page (onQuoteAccepted). Otherwise wait; ServiceM8 runs the follow-up sequence.
    await save(j, { waiting_on: 'customer', next_action_at: iso(now() + 86400000) })
  }

  async function stepOfferSlots(j) {
    const q = data(j).quote, a = data(j).assessment, f = data(j).facts
    if (data(j).acceptance && !handoffState(j).approved) await queueHandoff(j, 'approved')
    // Already in the calendar (booked by a person or from a reply): the customer has their day, so no times email.
    const bookedUuid = deps.jobBooked ? sm8JobUuid(j) : null
    if (bookedUuid && await deps.jobBooked(j.business_id, bookedUuid).catch(() => false)) {
      await activity(j, 'slots_not_offered', 'info', 'The job already has a booking in ServiceM8, so no booking times were sent')
      await setState(j, 'closed', { waiting_on: null, next_action_at: null })
      return
    }
    const found = await deps.slots.find({ businessId: j.business_id, journeyId: j.id, job: { lat: a.lat, lng: a.lng, elapsedMin: q.duration?.recommendedBookingMin || q.duration?.elapsedMin || 180, crew: null, storeys: a.attributes?.storeys?.value ?? (Number(f.storeys) || null), costExGst: q.estimatedCost ?? null, services: data(j).requested || [], valueExGst: q.recommendedExGst, commercial: (data(j).requested || []).includes('commercial') }, preferences: parsePreferences(f.preferred_times), fromDate: deps.todayNz ? deps.todayNz() : iso().slice(0, 10) })
    if (!found.slots?.length) return escalate(j, `No bookable slot in the next ${found.horizonDays || 14} days (${Object.entries(found.rejected || {}).map(([k, v]) => `${k}: ${v}`).join(', ')})`, { key: 'noslots', kind: 'schedule_conflict' })
    // Two crews free at the same time are one option to the customer, not two.
    const distinct = found.slots.filter((s, i, all) => all.findIndex((x) => x.startUtc === s.startUtc) === i)
    const offered = distinct.slice(0, SLOT_OFFER_COUNT).map((s, i) => ({ option: i + 1, startUtc: s.startUtc, endUtc: s.endUtc, staffIds: s.staffIds?.length ? s.staffIds : (s.crew?.ids || []), label: s.label, score: s.score, reasons: s.reasons || [] }))
    const round = (data(j).slotRounds = (data(j).slotRounds || 0) + 1)
    data(j).slots = { offered, offeredAt: iso(), selected: null, round }
    let slotUrl = null
    if (deps.clarify?.create) { const form = await deps.clarify.create({ businessId: j.business_id, journeyId: j.id, purpose: 'slots', slots: offered }); slotUrl = form.url; data(j).slots.formToken = form.token }
    const message = await deps.compose(j, 'slots', { slots: offered, quote: q, slotUrl })
    const performed = await guarded(j, 'offer_slots', {
      confidence: 0.95, category: 'booking_request', valueInclGst: q.customerTotalInclGst, title: `Offer ${offered.length} appointment times to ${f.name || j.email_address}`,
      payload: { approvalKind: 'booking_proposal', to: j.email_address, subject: message.subject, bodyText: message.body, threadId: j.thread_id, idempotencyKey: `slots:r${round}`, slots: offered },
      perform: (p) => sendEmail(j, 'slots', p),
    })
    if (performed) await setState(j, 'slots_offered', { waiting_on: 'customer', next_action_at: iso(now() + CUSTOMER_NUDGE_DAYS * 86400000) })
  }

  async function stepSlotsOffered(j) {
    const oq = data(j).openQuestion
    if (oq && !stepDone(j, `answer:${oq.emailId}`)) {
      const message = await deps.compose(j, 'answer', { question: oq.text, quote: data(j).quote, slots: data(j).slots?.offered })
      await guarded(j, 'answer_question', { confidence: data(j).lastTriage?.confidence ?? 0.8, category: 'booking_request', escalations: message.needsHuman ? ['low_confidence'] : [], title: 'Answer a booking question', payload: { approvalKind: 'email_draft', to: j.email_address, subject: message.subject, bodyText: message.body, threadId: j.thread_id, idempotencyKey: `answer:${oq.emailId}` }, perform: (p) => sendEmail(j, 'answer', p) })
      markStep(j, `answer:${oq.emailId}`, {}); data(j).openQuestion = null
      if (j.waiting_on === 'approval') return
    }
    const age = (now() - Date.parse(data(j).slots?.offeredAt || iso())) / 86400000
    if (age >= CUSTOMER_GIVE_UP_DAYS) return escalate(j, 'Customer never chose an appointment', { key: 'noslotchoice', priority: 'normal' })
    if (age >= CUSTOMER_NUDGE_DAYS && !stepDone(j, 'nudge:slots')) {
      // Offered slots may be stale by now: refresh and re-offer instead of nudging the old ones.
      data(j).slots = null
      markStep(j, 'nudge:slots', {})
      return setState(j, 'accepted', { waiting_on: null })
    }
    await save(j, { waiting_on: 'customer', next_action_at: iso(now() + 86400000) })
  }

  async function stepBook(j) {
    const s = data(j).slots, q = data(j).quote, f = data(j).facts
    const chosen = s?.offered?.find((o) => o.option === Number(s.selected)) || s?.offered?.find((o) => o.startUtc === s.selected)
    if (!chosen) { data(j).slots = null; return setState(j, 'accepted', { waiting_on: null }) }
    if (!chosen.staffIds?.length) {
      // Times offered before 2 Jan 2027 were saved without their crew, so the booking had nobody to give the job to
      // ("no staff on slot", three bookings in a row). Find who is free at that time now; if nobody is, offer new times.
      const a = data(j).assessment || {}
      const again = await deps.slots.find({ businessId: j.business_id, journeyId: j.id, job: { lat: a.lat, lng: a.lng, elapsedMin: q.duration?.recommendedBookingMin || q.duration?.elapsedMin || 180, crew: null, storeys: a.attributes?.storeys?.value ?? (Number(f.storeys) || null), costExGst: q.estimatedCost ?? null, services: data(j).requested || [], valueExGst: q.recommendedExGst, commercial: (data(j).requested || []).includes('commercial') }, preferences: parsePreferences(f.preferred_times), fromDate: String(chosen.startUtc).slice(0, 10), limit: 15 }).catch(() => ({ slots: [] }))
      const same = (again.slots || []).find((x) => x.startUtc === chosen.startUtc && x.staffIds?.length)
      if (!same) { data(j).slots = null; await activity(j, 'slot_crew_missing', 'info', `No crew could be confirmed for ${chosen.label}; offering new times`); return setState(j, 'accepted', { waiting_on: null, next_action_at: iso() }) }
      chosen.staffIds = same.staffIds
    }
    if (chosen.reasons?.includes('weather not checked')) {
      // Re-check now; if the forecast is still unavailable the booking stays unconfirmed and a person decides.
      const wx = deps.slots.weatherForSlot ? await deps.slots.weatherForSlot({ businessId: j.business_id, lat: data(j).assessment?.lat, lng: data(j).assessment?.lng, slot: chosen }).catch(() => ({ unknown: true })) : { unknown: true }
      if (wx.unknown) return escalate(j, `Weather could not be checked for ${chosen.label}; booking left unconfirmed`, { key: `weather:${chosen.startUtc}`, kind: 'schedule_conflict', priority: 'normal', slot: chosen })
      if (wx.suitable === false) { data(j).slots = null; await activity(j, 'slot_weather', 'info', `${chosen.label} now looks unsuitable (${wx.reason || 'weather'}); offering new times`); return setState(j, 'accepted', { waiting_on: null }) }
    }
    const performed = await guarded(j, 'create_booking', {
      confidence: 0.95, category: 'booking_request', valueInclGst: q.customerTotalInclGst, kind: 'booking',
      title: `Book ${f.name || j.email_address} for ${chosen.label}`,
      payload: { approvalKind: 'booking_proposal', slot: chosen, idempotencyKey: `book:r${s.round || 1}:${chosen.startUtc}` },
      perform: async (p) => {
        const r = await deps.booking.create({ businessId: j.business_id, journeyId: j.id, jobId: j.job_id, quoteId: j.quote_id, customerId: j.customer_id, slot: p.slot, job: { address: f.property_address, services: data(j).requested, elapsedMin: q.duration?.recommendedBookingMin, lat: data(j).assessment?.lat, lng: data(j).assessment?.lng, storeys: data(j).assessment?.attributes?.storeys?.value ?? (Number(f.storeys) || null), costExGst: q.estimatedCost ?? null } })
        if (!r.ok) {
          if (r.reason === 'slot_taken') { data(j).slots = null; data(j).slotTaken = (data(j).slotTaken || 0) + 1; throw Object.assign(new Error('Slot was taken while the customer decided'), { code: 'SLOT_TAKEN', reoffer: true }) }
          throw Object.assign(new Error(r.reason || 'Booking failed'), { code: 'BOOKING_FAILED' })
        }
        return r
      },
    }).catch(async (e) => {
      if (e.reoffer) {
        await activity(j, 'create_booking', 'failed', e.message)
        if ((data(j).slotTaken || 0) > 2) { await escalate(j, 'Slots keep being taken before the customer confirms', { key: 'slottaken' }); return 'escalated' }
        await setState(j, 'accepted', { waiting_on: null })
        return 'reoffer'
      }
      throw e
    })
    if (performed === 'reoffer' || performed === 'escalated') return
    if (performed) {
      const result = data(j).steps[`create_booking:book:r${s.round || 1}:${chosen.startUtc}`]?.result
      data(j).booking = { ...result, slot: chosen, at: iso() }
      await setState(j, 'confirmed', { waiting_on: null })
    }
  }

  async function stepConfirmed(j) {
    const b = data(j).booking, f = data(j).facts
    if (!stepDone(j, 'confirmation_email')) {
      const message = await deps.compose(j, 'confirmation', { booking: b, quote: data(j).quote, services: data(j).requested })
      const performed = await guarded(j, 'send_confirmation', { confidence: 0.98, category: 'booking_request', title: `Confirm booking with ${f.name || j.email_address}`, payload: { approvalKind: 'email_draft', to: j.email_address, subject: message.subject, bodyText: message.body, threadId: j.thread_id, idempotencyKey: 'confirmation' }, perform: (p) => sendEmail(j, 'confirmation', p) })
      if (!performed) return
      markStep(j, 'confirmation_email', {})
    }
    const oq = data(j).openQuestion
    if (oq && !stepDone(j, `answer:${oq.emailId}`)) {
      const message = await deps.compose(j, 'answer', { question: oq.text, booking: b, quote: data(j).quote })
      await guarded(j, 'answer_question', { confidence: data(j).lastTriage?.confidence ?? 0.8, category: 'general', escalations: message.needsHuman ? ['low_confidence'] : [], title: 'Answer a question about the booking', payload: { approvalKind: 'email_draft', to: j.email_address, subject: message.subject, bodyText: message.body, threadId: j.thread_id, idempotencyKey: `answer:${oq.emailId}` }, perform: (p) => sendEmail(j, 'answer', p) })
      markStep(j, `answer:${oq.emailId}`, {}); data(j).openQuestion = null
    }
    await save(j, { waiting_on: null, next_action_at: null })
    await activity(j, 'journey_complete', 'success', `Booked for ${b?.slot?.label || 'the chosen time'}`)
  }

  async function handleCancellation(j, email, t) {
    const b = data(j).booking
    if ((b?.activityUuids?.length || b?.activityUuid) && !stepDone(j, `cancel:${email.id}`)) {
      const performed = await guarded(j, 'cancel_booking', { confidence: t.confidence, category: 'cancellation', escalations: ['cancellation'], title: `Cancel ${data(j).facts.name || j.email_address}'s booking`, payload: { approvalKind: 'booking_proposal', booking: b, idempotencyKey: `cancel:${email.id}` }, perform: async () => deps.booking.cancel({ businessId: j.business_id, journeyId: j.id, booking: b, reason: 'Customer cancelled by email' }) })
      if (performed) { markStep(j, `cancel:${email.id}`, {}); await setState(j, 'closed', { waiting_on: null, blocked_reason: 'Customer cancelled' }) }
      return
    }
    await setState(j, 'closed', { waiting_on: null, blocked_reason: 'Customer cancelled' })
  }

  async function handleReschedule(j, email, t) {
    const b = data(j).booking
    if (!b) return setState(j, 'accepted', { waiting_on: null, next_action_at: iso() })
    const performed = await guarded(j, 'release_booking', { confidence: t.confidence, category: 'reschedule_request', title: `Reschedule ${data(j).facts.name || j.email_address}`, payload: { approvalKind: 'booking_proposal', booking: b, idempotencyKey: `release:${email.id}` }, perform: async () => deps.booking.cancel({ businessId: j.business_id, journeyId: j.id, booking: b, reason: 'Customer asked to reschedule' }) })
    if (!performed) return
    data(j).previousBooking = b; data(j).booking = null; data(j).slots = null
    if (t.preferredTimes?.length) data(j).facts.preferred_times = t.preferredTimes
    data(j).steps = Object.fromEntries(Object.entries(data(j).steps).filter(([k]) => !k.startsWith('offer_slots') && !k.startsWith('create_booking') && k !== 'confirmation_email' && !k.startsWith('send_confirmation')))
    await setState(j, 'accepted', { waiting_on: null, next_action_at: iso() })
    await advance(j)
  }

  // ---------- performing parked actions ----------
  async function performStep(j, step, payload) {
    switch (step) {
      case 'ask_customer': { const r = await sendEmail(j, 'questions', payload); const q = data(j).questions; q.rounds += 1; q.asked.push(...(payload.items || []).map((it) => ({ ...it, round: q.rounds, at: iso() }))); await setState(j, 'awaiting_info', { waiting_on: 'customer', next_action_at: iso(now() + CUSTOMER_NUDGE_DAYS * 86400000) }); return r }
      case 'nudge_customer': return sendEmail(j, 'nudge', payload)
      case 'send_quote': { const r = await sendQuoteNow(j, payload); await setState(j, 'quote_sent', { waiting_on: 'customer', next_action_at: iso(now() + 86400000) }); return r }
      case 'answer_question': return sendEmail(j, 'answer', payload)
      case 'offer_slots': { const r = await sendEmail(j, 'slots', payload); await setState(j, 'slots_offered', { waiting_on: 'customer', next_action_at: iso(now() + CUSTOMER_NUDGE_DAYS * 86400000) }); return r }
      case 'create_booking': {
        const r = await deps.booking.create({ businessId: j.business_id, journeyId: j.id, jobId: j.job_id, quoteId: j.quote_id, customerId: j.customer_id, slot: payload.slot, job: { address: data(j).facts.property_address, services: data(j).requested, elapsedMin: data(j).quote?.duration?.recommendedBookingMin, lat: data(j).assessment?.lat, lng: data(j).assessment?.lng, storeys: data(j).assessment?.attributes?.storeys?.value ?? (Number(data(j).facts?.storeys) || null), costExGst: data(j).quote?.estimatedCost ?? null } })
        if (!r.ok) { data(j).slots = null; await setState(j, 'accepted', { waiting_on: null }); throw Object.assign(new Error(r.reason === 'slot_taken' ? 'That time was taken; new times will be offered' : r.reason || 'Booking failed'), { code: 'BOOKING_FAILED' }) }
        data(j).booking = { ...r, slot: payload.slot, at: iso() }
        await setState(j, 'confirmed', { waiting_on: null })
        return r
      }
      case 'send_confirmation': { const r = await sendEmail(j, 'confirmation', payload); markStep(j, 'confirmation_email', {}); return r }
      case 'cancel_booking': { const r = await deps.booking.cancel({ businessId: j.business_id, journeyId: j.id, booking: payload.booking, reason: 'Customer cancelled (approved)' }); await setState(j, 'closed', { waiting_on: null, blocked_reason: 'Customer cancelled' }); return r }
      case 'release_booking': { const r = await deps.booking.cancel({ businessId: j.business_id, journeyId: j.id, booking: payload.booking, reason: 'Reschedule (approved)' }); data(j).previousBooking = payload.booking; data(j).booking = null; data(j).slots = null; await setState(j, 'accepted', { waiting_on: null }); return r }
      default: throw Object.assign(new Error(`Unknown step ${step}`), { permanent: true })
    }
  }

  /**
   * Staff may change line prices on the approval card. Apply those to the stored quote
   * (lines, total, GST) so the TurnKey record, the ServiceM8 lines and the email all agree.
   * @returns {boolean} whether anything changed
   */
  function applyQuoteEdits(j, p) {
    const q = data(j).quote, edits = p?.quote?.lines
    if (!q?.lines?.length || !Array.isArray(edits)) return false
    let changed = false
    for (const e of edits) {
      const l = q.lines.find((x) => x.service === e?.service)
      const v = Math.round(Number(e?.priceInclGst) * 100) / 100
      if (l && Number.isFinite(v) && v > 0 && v !== l.priceInclGst) { l.priceInclGst = v; l.editedByStaff = true; changed = true }
    }
    if (!changed) return false
    const total = Math.round(q.lines.reduce((t, l) => t + (Number(l.priceInclGst) || 0), 0) * 100) / 100
    q.customerTotalInclGst = total
    q.recommendedExGst = Math.round((total / 1.15) * 100) / 100
    q.gst = Math.round((total - q.recommendedExGst) * 100) / 100
    q.editedByStaff = true
    return true
  }

  /**
   * How an approved quote reaches the customer. 'servicem8' (Elliot, 16 Dec 2026): TurnKey saves
   * the job, contacts, lines and PDF to ServiceM8 and hands staff the job link; they press Send
   * Quote there so ServiceM8's own follow-up sequence runs. 'email': TurnKey emails the quote itself.
   */
  function quoteDelivery() { return deps.quoteDelivery === 'email' ? 'email' : 'servicem8' }

  /** Wait (bounded) for the queued ServiceM8 transfer so Send can hand back the job link. */
  async function awaitHandoff(j, mode) {
    const waitMs = deps.handoffWaitMs ?? 45000, every = 2000
    const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
    for (let waited = 0; ; waited += every) {
      await trackHandoffs(j)
      const cur = handoffState(j)[mode]
      if (!cur || ['succeeded', 'failed', 'skipped'].includes(cur.state) || waited >= waitMs) return cur || null
      await sleep(every)
    }
  }

  /** The approved quote goes out: TurnKey record, ServiceM8 handoff, then the customer email or the ServiceM8 job link. */
  async function sendQuoteNow(j, p) {
    const prior = stepDone(j, 'create_quote') ? data(j).steps.create_quote : null
    const stale = prior && data(j).scopeChangedAt && data(j).scopeChangedAt >= prior.at
    const edited = applyQuoteEdits(j, p)
    if (edited) await activity(j, 'quote_edited', 'success', `Prices changed by staff before sending; total now $${data(j).quote.customerTotalInclGst}`)
    let rec = prior && !stale && !edited ? prior.result : null
    if (!rec) {
      // 1. the TurnKey records (job + quote) the public page and ServiceM8 handoff key off
      rec = await deps.records.createQuote({ businessId: j.business_id, journeyId: j.id, customerId: j.customer_id, quote: data(j).quote, facts: data(j).facts, assessment: data(j).assessment, replaces: prior && (stale || edited) ? prior.result : null, existingJobId: leadJobId(j) })
      markStep(j, 'create_quote', { result: rec })
      j.job_id = rec.jobId; j.quote_id = rec.quoteId
      await save(j)
    }
    // The saved quote goes to ServiceM8 as a Quote through TurnKey's handoff, independent of the customer email below.
    await queueHandoff(j, 'quote')
    if (quoteDelivery() === 'servicem8') {
      // 2. the ServiceM8 job is the quote: staff press Send Quote there. Nothing is emailed from TurnKey
      //    and the TurnKey quote is not marked sent, because ServiceM8 has not sent it yet.
      // When ServiceM8 may send email, the approved quote is emailed from the job itself (as Send Quote would) the moment the transfer lands.
      const caps = deps.sm8Messaging ? await deps.sm8Messaging.capabilities(j.business_id).catch(() => ({ email: false })) : { email: false }
      if (caps.email && !['sent', 'sending'].includes(data(j).sm8QuoteSend?.state)) { data(j).sm8QuoteSend = { state: 'pending', to: p.to || j.email_address, firstName: p.firstName || null, key: data(j).quote?.fingerprint || rec.quoteId || '', at: iso() }; await save(j) }
      const h = await awaitHandoff(j, 'quote')
      if (h?.state === 'failed' || h?.state === 'skipped') throw Object.assign(new Error(`ServiceM8 transfer ${h.state}: ${h.message || h.reason || 'see the enquiry activity'}`), { code: 'HANDOFF_FAILED' })
      data(j).metrics = { ...(data(j).metrics || {}), quoteHandedOffAt: iso() }
      if (caps.email) {
        const sent = h?.state === 'succeeded' ? (data(j).sm8QuoteSend?.state === 'sent' ? data(j).sm8QuoteSend : await sendQuoteThroughServiceM8(j)) : null
        const st = data(j).sm8QuoteSend?.state
        if (st !== 'sent') await activity(j, 'quote_ready_in_servicem8', 'info', st === 'failed' || st === 'unknown' ? 'Quote saved to ServiceM8 but not emailed; press Send Quote on the job' : 'Quote queued for ServiceM8; it is emailed from the job as soon as the transfer completes', { url: h?.url || null })
        return { ...rec, delivery: 'servicem8', servicem8Url: h?.url || null, servicem8State: h?.state || null, sentThroughServicem8: st === 'sent', servicem8SendState: st || null, messageId: sent?.id || null }
      }
      await activity(j, 'quote_ready_in_servicem8', h?.url ? 'success' : 'info', h?.url ? 'Quote saved to ServiceM8; press Send Quote on the job to email the customer' : 'Quote queued for ServiceM8; the job link will appear on the enquiry when the transfer completes', { url: h?.url || null, state: h?.state || null })
      return { ...rec, delivery: 'servicem8', servicem8Url: h?.url || null, servicem8State: h?.state || null }
    }
    // 2. the email; recomposed when prices changed so the figures in it match, with the public link substituted now that it exists
    let subject = p.subject, body = p.bodyText || ''
    if (edited) { const m = await deps.compose(j, 'quote', { quote: data(j).quote, publicUrl: rec.publicUrl }); subject = m.subject; body = m.body }
    if (body.includes('{{quote_link}}')) body = body.replace('{{quote_link}}', rec.publicUrl)
    const sent = await sendEmail(j, 'quote', { ...p, subject, bodyText: body })
    await deps.records.markQuoteSent({ businessId: j.business_id, jobId: rec.jobId })
    return { ...sent, ...rec, delivery: 'email' }
  }

  async function sendEmail(j, kind, p) {
    const r = await deps.email.send({ businessId: j.business_id, journeyId: j.id, customerId: j.customer_id, kind, to: p.to || j.email_address, subject: p.subject, bodyText: p.bodyText, threadId: p.threadId || j.thread_id, jobUuid: sm8JobUuid(j), idempotencyKey: `journey:${j.id}:${kind}:${p.idempotencyKey || ''}` })
    if (r?.threadId && !j.thread_id) j.thread_id = r.threadId
    data(j).emails ||= []
    data(j).emails.push({ id: r?.id || null, at: iso(), direction: 'sent', kind })
    await activity(j, `email_sent`, 'success', `${kind} email sent to ${p.to || j.email_address}${r?.via === 'servicem8' ? ' through ServiceM8' : r?.via === 'gmail' ? ` from Gmail${r.diaryCopy ? ' (copy on the ServiceM8 job)' : ''}` : ''}`)
    return r
  }

  /** An approved quote whose ServiceM8 transfer failed: try the send again; give it to a person after the last try. */
  async function retryApprovedSend(j) {
    const pending = data(j).pendingAction, r = data(j).sendRetry
    r.attempts += 1
    try {
      const result = await performStep(j, 'send_quote', { ...pending.payload, ...(r.editedPayload || {}) })
      markStep(j, pending.key, { result, decision: 'approved', actor: r.actor })
      data(j).pendingAction = null; data(j).sendRetry = null
      await save(j, { blocked_reason: null })
      await activity(j, 'send_quote', 'success', `Approved quote sent on retry ${r.attempts} after the ServiceM8 transfer recovered`)
      if (deps.approvals.settle) await deps.approvals.settle({ businessId: j.business_id, journeyId: j.id, idempotencyKey: `journey:${j.id}:${pending.key}`.slice(0, 200), result }).catch(() => {})
      return true
    } catch (e) {
      r.error = String(e.message).slice(0, 300)
      if (r.attempts >= SEND_RETRY_MINUTES.length) {
        data(j).sendRetry = null
        await escalate(j, `Quote was approved but ServiceM8 kept failing the transfer (${r.attempts} tries): ${r.error}`, { key: `send_retry:${pending.key}` })
        return false
      }
      await save(j, { waiting_on: 'system', next_action_at: iso(now() + SEND_RETRY_MINUTES[r.attempts] * 60000) })
      return false
    }
  }

  /** Worker entry: journeys whose next_action_at has passed. */
  async function tick(businessId, limit = 20) {
    const due = await store.dueJourneys(businessId, iso(), limit)
    const out = []
    for (const j of due) if (await tickOne(j)) out.push(j.id)
    return out
  }
  /** One due journey (the durable worker claims rows with a lease and calls this per row). */
  async function tickOne(j) {
    const businessId = j.business_id
    if (j.waiting_on === 'customer' && !['awaiting_info', 'slots_offered', 'quote_sent'].includes(j.state)) { await save(j, { next_action_at: null }); return false }
    // An email enquiry that was opened but never read (its first reading failed and the retry window passed) has
    // nothing to act on: close it instead of waking it every pass.
    if (j.state === 'new' && j.channel === 'email' && !data(j).lastTriage && !data(j).requested?.length && j.created_at && Date.parse(iso()) - Date.parse(j.created_at) > STALE_UNREAD_MS) {
      await activity(j, 'journey_closed', 'info', 'Closed: this email was never read by Radar, so nothing was sent or quoted')
      await setState(j, 'closed', { waiting_on: null, next_action_at: null, blocked_reason: 'never read' })
      return false
    }
    if (j.state === 'quote_sent' && j.quote_id) {
      const status = await deps.records.quoteStatus({ businessId, quoteId: j.quote_id })
      if (status === 'accepted') { const accepted = await onQuoteAccepted(j.id); await trackHandoffs(accepted || j); return true }
      if (status === 'declined') { await setState(j, 'declined', { waiting_on: null, next_action_at: null }); return false }
    }
    if (j.state === 'quoting' && data(j).sendRetry && data(j).pendingAction?.step === 'send_quote') return retryApprovedSend(j)
    await advance(j)
    await trackHandoffs(j)
    return true
  }

  /** The lead's own job, when the journey started from one, so the quote lands on it rather than on a new job. */
  function leadJobId(j) { return j.channel === 'web_lead' ? (data(j).lead?.jobId || j.job_id || null) : null }

  return { onInboundEmail, onInboundLead, onApprovalDecision, onQuoteAccepted, onAcceptedByReply, onStructuredAnswers, advance, tick, tickOne, STATES }
}

// ---------- small pure helpers ----------
export function normaliseEmail(s) { const m = String(s || '').match(/[^\s<>"']+@[^\s<>"']+/); return (m ? m[0] : String(s || '')).trim().toLowerCase() || null }
const uniq = (a) => [...new Set(a)]
export function publicQuote(q) {
  // What a customer may see: never cost or margin.
  return { lines: (q.lines || []).map((l) => ({ service: l.service, label: l.label, quantity: l.quantity, unit: l.unit, priceInclGst: l.priceInclGst })), subtotalExGst: q.recommendedExGst, gst: q.gst, totalInclGst: q.customerTotalInclGst, validDays: 30 }
}
export function parsePreferences(preferred) {
  const text = (preferred || []).join(' ').toLowerCase()
  const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'].filter((d) => new RegExp(`\\b${d}`).test(text)).map((d) => d[0].toUpperCase() + d.slice(1))
  const timeOfDay = /morning|\bam\b|before (noon|12|midday)/.test(text) ? 'morning' : /afternoon|\bpm\b|after (noon|12|midday|lunch)/.test(text) ? 'afternoon' : null
  const weekend = /weekend|saturday/.test(text)
  return { days: days.length ? days : weekend ? ['Sat'] : undefined, timeOfDay, raw: preferred || [] }
}
