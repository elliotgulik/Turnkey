// Quote follow-ups for quotes TurnKey emails through the ServiceM8 API.
//
// ServiceM8's own Quote Follow Up automation only runs for quotes it counts as sent,
// and only its Send Quote button sets the sent time it checks (quote_sent_stamp is
// read-only by API: ServiceM8's 400 reply, 19 Dec 2026). Quotes TurnKey emails by API
// get "Follow up will not be sent because the quote has not yet been sent", so Radar
// sends the same sequence itself (Elliot, 20 Dec 2026).
//
// Each sweep reads ServiceM8's job email history: the quote email ("Nova Exterior Quote …")
// sets the clock; any customer email on the job after it ends the sequence (the quote
// reply scanner answers those). Jobs ServiceM8 marked as sent (its automation runs) and
// jobs no longer at Quote are left alone. At most one follow-up per job per sweep: the
// latest step that is due. Wording comes from ServiceM8's automation, copied from the
// job diaries; a step without wording is skipped.
// Every message passes the send gate: Draft mode parks it as an email draft approval.
import { renderTemplate } from './templates.js'

export const QUOTE_FOLLOW_UP_STEPS = Object.freeze([
  Object.freeze({ step: 1, days: 1, subject: 'Your Quote from Nova Exterior', body: `Hi {{first_name}}, just checking you received our quote for the work at your property. Let me know if you'd like me to lock in a booking time for you. Happy to help if you have any questions 👍

All the best,
{{sender}}` }),
  Object.freeze({ step: 2, days: 3, subject: 'Your Quote from Nova Exterior', body: `Hi {{first_name}},

Just following up on your quote from Nova Exterior. Most of our recent clients were surprised how much of a difference the clean made - especially on mould and weather-stained areas.

If you'd like, I can secure a booking time for you this week.

Regards,
{{sender}}` }),
  Object.freeze({ step: 3, days: 7, subject: 'RE: Your Quote from NZ Nova Exterior (Ref #{{job_number}})', body: `Hi {{first_name}}, just closing the loop on your quote. If you still want the work done, we can get you booked in for a date soon. If now's not the right time, no problem at all - just let me know 👍

Thank you,
{{sender}}` }),
  // Drafted by Radar on 21 Dec 2026 in the voice of steps 1-3 (no new offer or price); Elliot can replace it in settings.
  Object.freeze({ step: 4, days: 14, subject: 'RE: Your Quote from NZ Nova Exterior (Ref #{{job_number}})', body: `Hi {{first_name}}, this is my last check-in about your quote. I'll leave it with you, but if you'd like to go ahead anytime, just reply here and I'll find you a booking date.

Thanks again for considering Nova Exterior,
{{sender}}` }),
])

const DAY = 86400000
const QUOTE_SUBJECT = /^\s*(fw:|fwd:)?\s*nova exterior quote\b/i
const stampSet = (job) => /^\d{4}-\d{2}-\d{2} /.test(String(job?.quote_sent_stamp || '')) && !String(job.quote_sent_stamp).startsWith('0000')
const first = (name) => String(name || '').trim().split(/\s+/)[0] || 'there'
const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }

/** ServiceM8 timestamps are Auckland wall time without a zone. */
export function sm8Wall(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Pacific/Auckland', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`
}
/** Inverse of sm8Wall, good to the minute across daylight saving. */
export function fromWall(wall) {
  const m = String(wall || '').match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/)
  if (!m) return NaN
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0))
  let t = asUtc - 13 * 3600000
  for (let i = 0; i < 2; i++) { const back = Date.parse(sm8Wall(t).replace(' ', 'T') + 'Z'); t += asUtc - back }
  return t
}

/** The sequence with the business's settings laid over the defaults (pricing_config.quoteFollowUps). Pure. */
export function followUpSteps(config = {}) {
  const custom = Array.isArray(config?.steps) ? config.steps : []
  return QUOTE_FOLLOW_UP_STEPS.map((d) => {
    const c = custom.find((x) => Number(x?.step) === d.step) || {}
    const s = { ...d, ...Object.fromEntries(Object.entries(c).filter(([k, v]) => ['days', 'subject', 'body', 'enabled'].includes(k) && v != null)) }
    s.days = Number(s.days) > 0 ? Number(s.days) : d.days
    s.enabled = s.enabled !== false && !!String(s.subject || '').trim() && !!String(s.body || '').trim()
    return s
  })
}

/** The step to send now for a quote emailed at sentMs, or null. Pure. */
export function dueStep(steps, sentMs, nowMs) {
  const age = (nowMs - sentMs) / DAY
  const due = steps.filter((s) => s.enabled && s.days <= age)
  return due.length ? due[due.length - 1] : null
}

// A customer never gets two of our emails within this long (Jason #745 got steps 1 and 2 fourteen hours apart, 21 Dec 2026).
const MIN_GAP_MS = 20 * 60 * 60 * 1000
/**
 * @param {object} d
 * @param {object} d.db
 * @param {(businessId:string, path:string) => Promise<Array>} d.readList     ServiceM8 GET list
 * @param {(businessId:string, path:string, opts?:object) => Promise<{data}>} d.sm8Request
 * @param {{send:Function}} d.email   the email router (ServiceM8 on the job when it may send)
 * @param {(p:object) => Promise<{action:string, reasons:string[]}>} d.gate
 * @param {(businessId:string, item:object) => Promise<{id?:string, duplicate?:boolean}>} d.enqueueApproval
 * @param {(businessId:string) => Promise<string>} d.senderName
 * @param {(businessId:string, e:object) => Promise<void>} d.log
 * @param {(businessId:string) => Promise<object>} [d.settings]   pricing_config.quoteFollowUps
 */
export function createQuoteFollowUps({ db, readList, sm8Request, email, gate, enqueueApproval, senderName, log, settings = async () => ({}), now = () => Date.now(), lookbackDays = 21, perSweep = 25, sendHours = [8, 19] }) {
  const list = (businessId, direction) => readList(businessId, '/email.json?$filter=' + encodeURIComponent(`direction eq ${direction} and related_object eq job`) + '&limit=500&cursor=-1').then((r) => r || [])

  /** Jobs whose quote went out by email in the window, with the time of the latest quote email. */
  async function quotedJobs(businessId) {
    const since = sm8Wall(now() - lookbackDays * DAY)
    const [out, inbound] = await Promise.all([list(businessId, 'outbound'), list(businessId, 'inbound')])
    const jobs = new Map()
    for (const e of out) {
      const ts = String(e.timestamp || '')
      if (!e.related_object_uuid || ts < since || !QUOTE_SUBJECT.test(e.subject || '')) continue
      const cur = jobs.get(e.related_object_uuid)
      if (!cur || ts > cur.sentAt) jobs.set(e.related_object_uuid, { jobUuid: e.related_object_uuid, sentAt: ts, quoteEmailUuid: e.uuid || null })
    }
    for (const e of inbound) {
      const j = jobs.get(e.related_object_uuid)
      if (j && String(e.timestamp || '') > j.sentAt) j.repliedAt = String(e.timestamp)
    }
    // The latest email of any kind we sent on the job, so a catch-up never lands hours after the last one.
    for (const e of out) {
      const j = jobs.get(e.related_object_uuid), ts = String(e.timestamp || '')
      if (j && ts > (j.lastOutAt || '')) j.lastOutAt = ts
      // What we sent after the quote, for reconciling a send whose record was lost (timeout, restart).
      if (j && ts > j.sentAt && !QUOTE_SUBJECT.test(e.subject || '')) (j.outAfter ||= []).push({ at: ts, subject: String(e.subject || '') })
    }
    return [...jobs.values()]
  }

  async function contactFor(businessId, jobUuid) {
    const rows = await readList(businessId, `/jobcontact.json?$filter=${encodeURIComponent(`job_uuid eq '${jobUuid}' and active eq 1`)}`).catch(() => [])
    return (rows || []).find((x) => /job/i.test(x.type || '') && x.email) || (rows || []).find((x) => x.email) || null
  }

  // One sequence per quote sent: the key carries the quote email's time, so a revised quote starts its own
  // sequence and the old one's records neither block nor chase it. Records written before this (no time
  // in the key) count only for the quote they followed.
  const legacyKey = (jobUuid, step) => `quote_followup:${jobUuid}:${step}`
  const key = (jobUuid, step, sentAt) => `${legacyKey(jobUuid, step)}:${String(sentAt || '').replace(/\D/g, '').slice(0, 12)}`
  const subjectRe = (tpl) => new RegExp('^\\s*' + String(tpl).split(/\{\{[^}]+\}\}/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '\\s*$', 'i')
  // Jobs ServiceM8 follows up itself, or that left Quote, stay that way: skip re-reading them for a while.
  const settled = new Map()
  const SETTLED_MS = 12 * 3600000

  /** Drafts for earlier steps of this job that nobody sent: a later step replaces them. */
  async function expireEarlier(businessId, jobUuid, step, sentAt) {
    const keys = []
    for (let s = 1; s < step; s++) keys.push(key(jobUuid, s, sentAt), legacyKey(jobUuid, s))
    if (keys.length) await db.from('ai_approval_items').update({ status: 'expired' }).eq('business_id', businessId).eq('status', 'pending').in('idempotency_key', keys)
  }

  async function alreadyDone(businessId, jobUuid, step, autoSend, sentAt) {
    const keys = [], legacy = new Set()
    for (let s = step; s <= QUOTE_FOLLOW_UP_STEPS.length; s++) { keys.push(key(jobUuid, s, sentAt), legacyKey(jobUuid, s)); legacy.add(legacyKey(jobUuid, s)) }
    const sentMs = fromWall(sentAt)
    const rows = (await unwrap(db.from('ai_approval_items').select('idempotency_key,status,created_at').eq('business_id', businessId).in('idempotency_key', keys)))
      .filter((x) => !legacy.has(x.idempotency_key) || !(Date.parse(x.created_at) < sentMs))
    // A draft left waiting from when follow-ups needed approval is not a send: it goes out now.
    if (autoSend) return rows.some((x) => x.status !== 'pending')
    return rows.length > 0
  }

  /**
   * One sweep. dryRun reports what would happen and changes nothing.
   * @returns {{checked:number, results:Array<{job:string, jobNumber?:string, outcome:string, step?:number}>}}
   */
  async function scan(businessId, { dryRun = false, jobUuids = null } = {}) {
    const cfg = await settings(businessId).catch(() => ({})) || {}
    if (cfg.enabled === false) return { checked: 0, results: [], off: true }
    const steps = followUpSteps(cfg)
    const t = now()
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Pacific/Auckland', hour: '2-digit', hourCycle: 'h23' }).format(new Date(t)))
    const inHours = hour >= sendHours[0] && hour < sendHours[1]
    let jobs = await quotedJobs(businessId)
    if (Array.isArray(jobUuids)) jobs = jobs.filter((j) => jobUuids.includes(j.jobUuid))
    const results = []
    async function one(q, r) {
      if (q.repliedAt) { r.outcome = 'customer_replied'; return }
      const sentMs = fromWall(q.sentAt)
      const step = dueStep(steps, sentMs, t)
      if (!step) { r.outcome = 'not_due'; return }
      r.step = step.step
      if (q.lastOutAt && t - fromWall(q.lastOutAt) < MIN_GAP_MS) { r.outcome = 'too_soon'; return }
      if (await alreadyDone(businessId, q.jobUuid, step.step, cfg.autoSend !== false, q.sentAt)) { r.outcome = 'done'; return }
      // ServiceM8's own record is the truth for what went out: a follow-up on this job dated after this
      // step fell due means it (or a later one) was sent, even if our record of it was lost. Never send it twice.
      const res = steps.filter((x) => x.enabled).map((x) => subjectRe(x.subject))
      if ((q.outAfter || []).some((e) => fromWall(e.at) >= sentMs + step.days * DAY - 3600000 && res.some((re) => re.test(e.subject)))) { r.outcome = 'done'; r.reconciled = true; return }
      const known = settled.get(q.jobUuid)
      if (known && known.until > t) { r.outcome = known.outcome; r.jobNumber = known.jobNumber; return }
      let job
      try { job = (await sm8Request(businessId, `/job/${q.jobUuid}.json`)).data } catch { r.outcome = 'job_unreadable'; return }
      r.jobNumber = job?.generated_job_id
      if (!job?.uuid || String(job.active) === '0') { r.outcome = 'job_inactive'; return }
      const settle = (outcome) => { r.outcome = outcome; settled.set(q.jobUuid, { outcome, jobNumber: r.jobNumber, until: t + SETTLED_MS }) }
      if (job.status !== 'Quote') return settle(`status_${String(job.status || 'unknown').toLowerCase().replace(/\s+/g, '_')}`)
      // ServiceM8 counts this quote as sent, so its own follow-ups run: never double up.
      if (stampSet(job)) return settle('servicem8_automation')
      const contact = await contactFor(businessId, q.jobUuid)
      if (!contact?.email) { r.outcome = 'no_email'; return }
      const sender = await senderName(businessId)
      const vars = { first_name: first(contact.first || job.company_name), sender, job_number: job.generated_job_id || '' }
      const msg = { to: contact.email, subject: renderTemplate(step.subject, vars), bodyText: renderTemplate(step.body, vars) }
      if (dryRun) { Object.assign(r, msg); r.outcome = 'would_send'; return }
      const d = await gate({ businessId, step: 'quote_followup', confidence: 0.95, escalations: [], kind: 'email' })
      const who = `#${job.generated_job_id} ${contact.first || job.company_name || contact.email}`
      if (d.action === 'blocked') { r.outcome = 'blocked'; r.reasons = d.reasons; return }
      // Elliot, 22 Dec 2026: follow-ups always send, no approval. Only the emergency stop, the automation
      // being switched off (blocked) or shadow mode hold them; pricing_config.quoteFollowUps.autoSend=false restores approvals.
      if (d.action === 'execute' || (cfg.autoSend !== false && d.action === 'approve')) {
        if (!inHours) { r.outcome = 'waiting_for_hours'; return }
        await email.send({ businessId, kind: 'quote_followup', ...msg, jobUuid: q.jobUuid, jobNumber: job.generated_job_id, idempotencyKey: key(q.jobUuid, step.step, q.sentAt) })
        // A record of the send under the same key, so later sweeps see this step as done.
        // A draft of this step left waiting earlier is closed as sent rather than left in Approvals.
        await db.from('ai_approval_items').update({ status: 'executed' }).eq('business_id', businessId).eq('status', 'pending').in('idempotency_key', [key(q.jobUuid, step.step, q.sentAt), legacyKey(q.jobUuid, step.step)])
        await enqueueApproval(businessId, { kind: 'email_draft', automation: 'quote_followups', idempotency_key: key(q.jobUuid, step.step, q.sentAt), status: 'executed', priority: 'low', confidence: 0.95, title: `Quote follow-up ${step.step} sent to ${who}`.slice(0, 200), reason: d.reasons?.join(', ') || null, payload: { approvalKind: 'email_draft', ...msg, servicem8: { jobUuid: q.jobUuid, jobNumber: job.generated_job_id, kind: 'quote_followup', step: step.step } } }).catch(() => null)
        await expireEarlier(businessId, q.jobUuid, step.step, q.sentAt)
        r.outcome = 'sent'
      } else {
        const a = await enqueueApproval(businessId, { kind: 'email_draft', automation: 'quote_followups', idempotency_key: key(q.jobUuid, step.step, q.sentAt), priority: 'low', confidence: 0.95, title: `Quote follow-up ${step.step} of ${steps.filter((s) => s.enabled).length} (day ${step.days}) for ${who}`.slice(0, 200), reason: d.reasons?.join(', ') || 'Draft mode', job_id: null, payload: { approvalKind: 'email_draft', ...msg, servicem8: { jobUuid: q.jobUuid, jobNumber: job.generated_job_id, kind: 'quote_followup', step: step.step }, quoteSentAt: q.sentAt } })
        if (!a?.duplicate) await expireEarlier(businessId, q.jobUuid, step.step, q.sentAt)
        r.outcome = a?.duplicate ? 'done' : 'approval'
      }
      await log(businessId, { automation: 'quote_followups', stage: 'quote_followup', outcome: r.outcome === 'sent' ? 'success' : 'escalated', summary: `Quote follow-up ${step.step} for ${who}: ${r.outcome === 'sent' ? 'sent through ServiceM8' : 'waiting for approval'}`, detail: { jobUuid: q.jobUuid, step: step.step, quoteSentAt: q.sentAt } }).catch(() => {})
    }
    for (const q of jobs.slice(0, 200)) {
      if (results.filter((r) => ['sent', 'approval', 'would_send'].includes(r.outcome)).length >= perSweep) break
      const r = { job: q.jobUuid, quoteSentAt: q.sentAt }
      results.push(r)
      try { await one(q, r) } catch (err) { r.outcome = 'error'; r.error = String(err.message).slice(0, 200); await log(businessId, { automation: 'quote_followups', stage: 'quote_followup', outcome: 'failed', summary: `Quote follow-up for job ${q.jobUuid} failed: ${r.error}`, detail: { jobUuid: q.jobUuid } }).catch(() => {}) }
    }
    return { checked: jobs.length, results }
  }

  return { scan, quotedJobs, steps: async (businessId) => followUpSteps(await settings(businessId).catch(() => ({})) || {}) }
}
