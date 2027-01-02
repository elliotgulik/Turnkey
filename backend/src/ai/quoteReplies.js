// Every reply to a ServiceM8 quote gets an answer.
//
// ServiceM8 keeps the inbound email history per job (GET /email.json, direction
// inbound, related_object job). This module reads the recent ones for jobs that
// are still at Quote status and decides, with fixed rules, what each reply is:
//   decline   → the job is marked Unsuccessful in ServiceM8, a short thank-you goes back
//   accept    → a short "great, we'll come back with days" goes back, and a person is
//               told to book it (the status change to Work Order stays with staff)
//   objection → Nova's reply for that objection (objections.js); "not happy with
//               their current cleaner" is a hot lead to call, no email
//   question / other → Claude drafts an answer from the quote (always: a draft it is unsure of is
//               flagged for checking, never dropped); with paid AI off, a short holding reply
// Replies go through the business's email assistant gate: Draft mode parks them as
// approval items; only autonomous mode with live actions sends them unseen.
// Nothing is invented: every reply is a template filled from the record.
import { detectObjection, personalObjectionReply } from './objections.js'
import { renderTemplate } from './templates.js'
import { stripQuoted, deterministicSignals } from './emailAssistant.js'

const DECLINE = /\b(no thanks?|not interested|no longer (interested|need|require)|don'?t need|won'?t (be )?(need|go|proceed|be going)|not (going|proceeding|go) ahead|(gone|went|going|go) with (someone|another|a different|somebody|other)|found (someone|another|somebody)|decided (not to|against|to go with|to hold)|chosen (another|someone)|cancel (the|my|our)? ?quote|withdraw|pass on (this|it)|not for us|too far (away|out)|sold the (house|property)|no need|we'?ll (leave|hold off)|hold off (for now|on this)|not (right )?now thanks|not this time|do(ing)? (it|this|the job|the work) (myself|ourselves|my ?self)|diy|leave (it|this|the booking|booking|things) (until|till|for now|for the moment))\b/i
const ACCEPT = /\b(yes please|go ahead|let'?s (do|go|book) (it|this|ahead)|book (us|me|it) in|happy to (proceed|go ahead|book)|accept(ed)?( the| your)? quote|we'?d like to (go ahead|proceed|book)|please (book|proceed|schedule)|that works,? (let'?s|book)|confirm(ed)? (the )?(quote|booking)|sounds good,? (go ahead|book)|keen to (go ahead|book|proceed)|when can you (come|do it|start|fit us in)|what dates? (do you have|are available|suit)|approve(d)?)\b/i
// "If we go ahead", "I'll contact you again if...", "might go ahead": a maybe, never an acceptance (#726, 17 Dec 2026).
const CONDITIONAL = /\b(if|whether|when|once|should|might|may|could|thinking (about|of)|considering)\b[^.!?]{0,40}\b(go(ing)? ahead|proceed|book|accept)|\b(contact|get back to|let) you (know|again)?\b[^.!?]{0,20}\b(if|when|once)\b/i
// "Have not received your quote": apologise and send the quote PDF again in the same reply (Elliot, 2 Jan 2027).
const NOT_RECEIVED = /\b((have|did|has)(n'?t| not| never)|never|yet to|still (haven'?t|not)|not) (received?|got|get|seen?|come through|arrived?)\b[^.!?]{0,40}\b(quote|email|it|anything)\b|\b(quote|email)\b[^.!?]{0,30}\b(has(n'?t| not)|did(n'?t| not)|never) (arrived?|come through|came through|been received)|\b(can'?t|cannot|could(n'?t| not)) (find|see|open) (the|your|a|any) quote\b|\bno quote (has |was )?(come|arrived|received|attached)/i
const AUTO_REPLY = /^(auto(matic)?[- ]?reply|out of (the )?office|automatic response|delivery status notification|undeliverable)/i

export const QUOTE_REPLY_TEMPLATES = Object.freeze({
  decline_ack: { subject: 'Re: {{subject}}', body: `Hi {{first_name}},

No worries at all, and thanks for letting us know rather than leaving us guessing. If anything changes down the track, or you'd like a hand with something else at the property, we're here.

All the best,
{{sender}}` },
  quote_resend: { subject: 'Re: {{subject}}', body: `Hi {{first_name}},

Sorry about that. I've attached your quote to this email so you have it right here.

If it still doesn't come through, let me know and I'll send it another way. Happy to answer any questions once you've had a look.

Cheers,
{{sender}}` },
  holding: { subject: 'Re: {{subject}}', body: `Hi {{first_name}},

Thanks for getting back to us. I'm just checking the details and will come back to you shortly with an answer.

Cheers,
{{sender}}` },
  accept_ack: { subject: 'Re: {{subject}}', body: `Hi {{first_name}},

Great, thank you. I'll come back to you shortly with a couple of days that work and we'll get it locked in. If there are days that suit you best, reply with them and we'll work around you.

Cheers,
{{sender}}` },
})

/** ServiceM8 gives some bodies as HTML with <br /> breaks: turn them into lines so quoted history can be cut. */
export function plainText(text) {
  return String(text || '')
    .replace(/\uFEFF/g, '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"')
    .replace(/[ \t]+\n/g, '\n')
}

/** Read one reply. Pure. */
export function classifyQuoteReply({ subject = '', text = '' }) {
  const body = stripQuoted(plainText(text)).replace(/\s+/g, ' ').trim()
  if (AUTO_REPLY.test(subject) || AUTO_REPLY.test(body)) return { kind: 'auto_reply' }
  const sig = deterministicSignals(`${subject}\n${body}`)
  if (sig.injection) return { kind: 'other', escalations: ['prompt_injection'] }
  if (DECLINE.test(body)) return { kind: 'decline' }
  const ob = detectObjection(body)
  if (ob) return { kind: 'objection', objection: ob }
  if (NOT_RECEIVED.test(body)) return { kind: 'not_received' }
  if (ACCEPT.test(body) && !CONDITIONAL.test(body)) return { kind: 'accept' }
  if (sig.escalations.some((e) => ['refund', 'damage', 'complaint'].includes(e))) return { kind: 'other', escalations: sig.escalations }
  return { kind: /\?/.test(body) ? 'question' : 'other', escalations: sig.escalations }
}

/**
 * The whole exchange on a job, oldest first, as short plain lines: what we sent and what they said.
 * Radar reads this before it answers, so a short reply is read against the message it answers and
 * nothing already said (a day offered, a booking, an answer) is sent twice. Pure.
 */
export function conversationFor(emails = [], { max = 14, chars = 500 } = {}) {
  return [...emails].filter((m) => m && (m.message_text || m.subject))
    .sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')))
    .slice(-max)
    .map((m) => ({ at: String(m.timestamp || '').slice(0, 16), from: String(m.direction || '').toLowerCase() === 'inbound' ? 'customer' : 'us', subject: String(m.subject || '').slice(0, 120), text: stripQuoted(plainText(m.message_text || '')).replace(/\s+/g, ' ').trim().slice(0, chars) }))
}

/** Has someone here already written back (a "Re:" email) since this customer message arrived? Pure. */
export function answeredSince(emails = [], e) {
  return emails.some((m) => String(m.direction || '').toLowerCase() !== 'inbound' && m.uuid !== e.uuid && String(m.timestamp || '') > String(e.timestamp || '') && /^re:/i.test(String(m.subject || '').trim()))
}

const first = (name) => String(name || '').trim().split(/\s+/)[0] || 'there'
const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }

/**
 * @param {object} d
 * @param {object} d.db
 * @param {(businessId:string, path:string) => Promise<Array>} d.readList    ServiceM8 GET list
 * @param {(businessId:string, path:string, opts:object) => Promise<{data}>} d.sm8Request  ServiceM8 write
 * @param {{send:Function}} d.email   outbound Gmail sender (outbound.js)
 * @param {(p:object) => Promise<{action:string, reasons:string[]}>} d.gate   journeyDeps.gate
 * @param {(businessId:string, item:object) => Promise<{id?:string, duplicate?:boolean}>} d.enqueueApproval
 * @param {(businessId:string) => Promise<string>} d.senderName
 * @param {(businessId:string, e:object) => Promise<void>} d.log
 * @param {() => number} [d.now]
 * @param {number} [d.lookbackDays]
 */
export function createQuoteReplyHandler({ db, readList, sm8Request, email, gate, enqueueApproval, senderName, log, now = () => Date.now(), lookbackDays = 3, answerer = null, ai = null, corrections = null, applyQuoteChange = null, quotePdf = null, onAccepted = null, bookJob = null }) {
  const sm8Wall = (ms) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Pacific/Auckland', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value])); return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}` }
  const note = async (businessId, jobUuid, text) => sm8Request(businessId, '/note.json', { method: 'POST', body: { related_object: 'job', related_object_uuid: jobUuid, note: text.slice(0, 1500) } }).catch(() => null)

  /** Send now or park for approval, by the email assistant's mode. Returns 'sent' | 'approval' | 'blocked'. */
  async function reply(businessId, m, { category, escalations = [], confidence = 0.9, title, extra = {}, priority = null, hold: held = null }) {
    let hold = held
    const d = await gate({ businessId, step: 'answer_question', confidence, escalations, category, kind: 'email' })
    const payload = { approvalKind: 'email_draft', to: m.to, subject: m.subject, bodyText: m.bodyText, inReplyTo: null, servicem8: { jobUuid: m.jobUuid, jobNumber: m.jobNumber, emailUuid: m.emailUuid, kind: m.kind }, ...extra }
    // A reply that changes the quote goes out on its own only when the change can be applied to the ServiceM8 job first.
    // A reply that promises the quote PDF only goes out with the PDF on it.
    let resent = null
    if (extra.attachQuote && !hold && d.action === 'execute') {
      resent = quotePdf ? await quotePdf(businessId, m.jobUuid, m.jobNumber).catch(() => null) : null
      if (!resent?.attachmentUuid && !resent?.bytes) hold = 'Could not attach the quote PDF: open the job and press Send Quote'
    }
    if (!hold && d.action === 'execute' && (!extra.quoteChange || applyQuoteChange)) {
      let attachments = [], files = []
      if (resent?.attachmentUuid) attachments = [resent.attachmentUuid]
      if (resent?.bytes) files = [{ filename: resent.filename, mimeType: 'application/pdf', contentBase64: Buffer.from(resent.bytes).toString('base64') }]
      if (extra.quoteChange) {
        await applyQuoteChange(businessId, m.jobUuid, extra.quoteChange)
        const pdf = quotePdf ? await quotePdf(businessId, m.jobUuid, m.jobNumber).catch(() => null) : null
        if (pdf?.attachmentUuid) attachments = [pdf.attachmentUuid]
        if (pdf?.bytes) files = [{ filename: pdf.filename, mimeType: 'application/pdf', contentBase64: Buffer.from(pdf.bytes).toString('base64') }]
        await note(businessId, m.jobUuid, `Radar updated the quote after the customer's email: ${extra.quoteChange.summary || ''}`.trim())
      }
      const r = await email.send({ businessId, kind: 'quote_reply', to: m.to, subject: m.subject, bodyText: m.bodyText, jobUuid: m.jobUuid, jobNumber: m.jobNumber, attachments, files, idempotencyKey: `sm8reply:${m.emailUuid}` })
      // Sent through ServiceM8 it is already on the job diary; a Gmail send leaves its own copy there (the router) or gets one here.
      if (!['servicem8', 'servicem8_relay'].includes(r?.via) && !r?.diaryCopy) await note(businessId, m.jobUuid, `Radar replied to the customer's email (${m.kind}):\n\n${m.bodyText}`)
      return 'sent'
    }
    if (d.action === 'blocked') return 'blocked'
    await enqueueApproval(businessId, { kind: 'email_draft', automation: 'email_assistant', idempotency_key: `sm8reply:${m.emailUuid}`, priority: priority || (m.kind === 'accept' ? 'high' : 'normal'), confidence, title: title.slice(0, 200), reason: hold || d.reasons?.join(', ') || 'Draft mode', job_id: null, payload })
    return 'approval'
  }

  /** One inbound email on a Quote job. Returns what was done. */
  async function handle(businessId, e, job, { booked = false, thread = [] } = {}) {
    const sender = await senderName(businessId)
    const c = classifyQuoteReply({ subject: e.subject, text: e.message_text || '' })
    // Read the whole exchange first. If one of us has already written back since this message, a second answer
    // would be a double email (Louise #848 and Amokura #881, 1-2 Jan 2027).
    if (c.kind !== 'auto_reply' && answeredSince(thread, e)) return { kind: c.kind, action: 'already_answered' }
    const conversation = conversationFor(thread)
    const name = first(job.contactFirst || job.company_name)
    const subject = /^re:/i.test(e.subject || '') ? e.subject : `Re: ${e.subject || `Your quote #${job.generated_job_id}`}`
    const base = { to: e.from_email, jobUuid: job.uuid, jobNumber: job.generated_job_id, emailUuid: e.uuid, kind: c.kind }
    const fill = (k) => ({ ...base, subject: renderTemplate(QUOTE_REPLY_TEMPLATES[k].subject, { subject: subject.replace(/^re:\s*/i, '') }), bodyText: renderTemplate(QUOTE_REPLY_TEMPLATES[k].body, { first_name: name, sender }) })
    const who = `#${job.generated_job_id} ${job.contactFirst || job.company_name || e.from_email}`
    let action = null, status = null
    if (c.kind === 'auto_reply') return { kind: c.kind, action: 'ignored' }
    // A job already booked or done (Work Order, Completed): the reply is no longer about accepting or declining a
    // quote. A bare "ok thanks" needs nothing; anything else is drafted and always waits for a person, because it
    // may be confirming or moving a booking (Oliver #683 confirmed a day and heard nothing, 21 Dec 2026).
    const hold = booked ? `Reply on a ${String(job.status || 'booked').toLowerCase()} job: check it before sending` : null
    if (booked) {
      const said = stripQuoted(plainText(e.message_text || '')).replace(/\s+/g, ' ').trim()
      if (said.length <= 40 && /^(ok(ay)?|thanks?( you)?|thank you|cheers|great|perfect|awesome|sounds good|will do|no worries|see you then|👍)[\s,.!a-z👍]*$/i.test(said)) return { kind: 'ack', action: 'ignored' }
    }
    const reopened = job.status === 'Unsuccessful'
    if (c.kind === 'decline' && reopened) return { kind: c.kind, action: 'ignored' }
    // The customer names the one day that works: put it in the ServiceM8 calendar as a Work Order with a crew member
    // (Elliot, 22 Dec 2026). Only a day they stated themselves is booked; a range or a question never is.
    if (c.kind !== 'decline' && bookJob && ai?.readQuoteChange && ai.enabled?.('triage')) {
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland' }).format(new Date(now()))
      const ch = await ai.readQuoteChange({ customerText: e.message_text || '', today, quoted: [], available: [] }).catch(() => null)
      if (ch?.confirmedDay) {
        if (reopened) await sm8Request(businessId, `/job/${job.uuid}.json`, { method: 'POST', body: { status: 'Quote' } })
        const b = await bookJob(businessId, { jobNumber: job.generated_job_id, date: ch.confirmedDay, startTime: ch.confirmedTime }).catch((err) => ({ status: 'not_booked', why: err.message }))
        if (b?.status === 'booked') {
          const dayText = new Intl.DateTimeFormat('en-NZ', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(`${ch.confirmedDay}T12:00:00Z`)).replace(',', '')
          const h = Number(String(b.start).slice(11, 13)), mm = String(b.start).slice(14, 16)
          const timeText = `${h % 12 || 12}${mm === '00' ? '' : `:${mm}`}${h < 12 ? 'am' : 'pm'}`
          const sent = await reply(businessId, { ...base, kind: 'booked', subject, bodyText: `Hi ${name},\n\nPerfect, you're booked in for ${dayText} at ${timeText}. We'll send a reminder the day before.\n\nCheers,\n${sender}` }, { category: 'quote_acceptance', confidence: 0.95, title: `Booked ${who}: ${dayText} ${timeText} with ${b.staff}` })
          await log(businessId, { automation: 'auto_booking', stage: 'booked_from_reply', outcome: 'success', summary: `Job #${job.generated_job_id} booked ${dayText} ${timeText} with ${b.staff} after the customer confirmed the day`, detail: { jobUuid: job.uuid } }).catch(() => {})
          return { kind: 'date_confirmed', action: 'booked', status: sent }
        }
        if (b?.status !== 'already_booked') await note(businessId, job.uuid, `Customer said ${ch.confirmedDay}${ch.confirmedTime ? ` ${ch.confirmedTime}` : ''} works, but Radar did not book it: ${b?.why || b?.error || 'unknown reason'}. Book it by hand or offer another day.`).catch(() => {})
      }
    }
    if (booked && c.kind !== 'not_received') c.kind = /\?/.test(e.message_text || '') ? 'question' : 'other'
    if (c.kind === 'not_received') {
      status = await reply(businessId, fill('quote_resend'), { category: 'general', hold, title: `Quote not received: resend the PDF to ${who}`, extra: { attachQuote: true, customerText: stripQuoted(plainText(e.message_text || '')).slice(0, 2000) } })
      action = 'quote_resent'
    } else if (c.kind === 'decline') {
      await sm8Request(businessId, `/job/${job.uuid}.json`, { method: 'POST', body: { status: 'Unsuccessful' } })
      await note(businessId, job.uuid, `Customer declined the quote by email on ${sm8Wall(now())}; marked Unsuccessful by Radar.`)
      action = 'marked_unsuccessful'
      status = await reply(businessId, fill('decline_ack'), { category: 'quote_declined', title: `Quote declined: thank ${who}` })
    } else if (c.kind === 'objection') {
      if (c.objection.hot) {
        await enqueueApproval(businessId, { kind: 'customer_reply', automation: 'email_assistant', idempotency_key: `sm8reply:${e.uuid}`, priority: 'high', confidence: 0.9, title: `Hot lead: call ${who} (${c.objection.label.toLowerCase()})`, reason: 'They are unhappy with their current cleaner. A call beats an email here.', payload: { approvalKind: 'customer_reply', from: e.from_email, subject: e.subject, text: stripQuoted(plainText(e.message_text || '')).slice(0, 2000), servicem8: { jobUuid: job.uuid, jobNumber: job.generated_job_id, emailUuid: e.uuid, kind: 'hot_lead' } } })
        action = 'hot_lead'; status = 'approval'
      } else {
        const r = await personalObjectionReply(ai, c.objection.key, { firstName: name, sender, customerText: stripQuoted(plainText(e.message_text || '')).slice(0, 3000), lessons: corrections ? await corrections.lessons(businessId).catch(() => []) : [], log: (m) => log(businessId, { automation: 'email_assistant', stage: 'quote_reply', outcome: 'info', summary: `#${job.generated_job_id}: ${m}` }).catch(() => {}) })
        status = await reply(businessId, { ...base, subject, bodyText: r.body }, { category: 'objection', title: `Reply to ${who} (${c.objection.label.toLowerCase()})`, extra: { objection: c.objection.key, adapted: r.adapted, draftedBy: r.adapted ? r.model || 'claude' : 'template' } })
        action = `objection:${c.objection.key}`
      }
    } else if (c.kind === 'accept') {
      // A job marked Unsuccessful comes back to Quote first so it can be booked.
      if (reopened) await sm8Request(businessId, `/job/${job.uuid}.json`, { method: 'POST', body: { status: 'Quote' } })
      const flow = onAccepted ? await onAccepted(businessId, job.uuid).catch((err) => ({ started: false, error: err.message })) : { started: false }
      // The booking-times email is the answer: a "we'll come back with days" on top of it is a double email.
      const timesSent = flow.started && flow.journey?.state === 'slots_offered'
      status = timesSent ? 'sent' : await reply(businessId, fill('accept_ack'), { category: 'quote_acceptance', title: flow.started ? `Quote accepted: ${who} (Radar is offering times)` : `Quote accepted: reply to ${who} and book it`, extra: { nextStep: flow.started ? 'Radar offers times and books it when they choose.' : 'Book the job in ServiceM8 (Work Order) and send times.' } })
      await note(businessId, job.uuid, `Customer accepted the quote by email on ${sm8Wall(now())}${reopened ? ' (job was Unsuccessful; reopened by Radar)' : ''}. ${flow.started ? 'Radar is offering booking times and will book it when they choose.' : 'Book it and change the status to Work Order.'}`)
      action = reopened ? 'reopened_accepted' : 'accepted'
    } else {
      const esc = c.escalations || []
      const customerText = stripQuoted(plainText(e.message_text || '')).slice(0, 2000)
      // With paid composing on, Claude answers from the quote's own facts; a draft the facts
      // cannot support (or any figure not in them) goes to a person instead.
      let drafted = null
      // Elliot (20 Dec 2026): Radar answers every reply. Complaints and the like get a draft too (high priority,
      // never sent unseen); only an email aimed at the assistant itself is left for a person.
      const injected = esc.includes('prompt_injection')
      if (answerer && !injected) {
        try { drafted = await answerer.answer(businessId, { job, email: { subject: e.subject, text: customerText }, firstName: name, senderName: sender, conversation }) } catch (err) { if (err.code !== 'AI_DISABLED') await log(businessId, { automation: 'email_assistant', stage: 'quote_reply', outcome: 'failed', summary: `Could not draft an answer for quote #${job.generated_job_id}: ${err.message}` }).catch(() => {}) }
      }
      if (drafted?.body?.trim()) {
        const check = [drafted.needsHuman && (drafted.needsHumanReason || 'Claude was unsure'), esc.length && esc.join(', ')].filter(Boolean).join('; ')
        if (booked) drafted.quoteChange = null
        status = await reply(businessId, { ...base, subject, bodyText: drafted.body }, { category: 'general', hold, confidence: drafted.needsHuman ? 0.5 : 0.9, escalations: esc, priority: esc.length || booked ? 'high' : null, title: `${booked ? 'Booked job: answer' : 'Answer'} to ${who}${drafted.quoteChange ? ` + quote update to $${drafted.quoteChange.total.toFixed(2)}` : ''}${drafted.estimated && /\$\d/.test(drafted.body) ? ' (price estimated from the quote: check it)' : ''}${check ? ` (check: ${check})` : ''}`, extra: { customerText, draftedBy: drafted.model || 'claude', estimated: !!drafted.estimated, check: check || null, quoteChange: drafted.quoteChange || null, freeTimes: drafted.freeTimes?.length ? drafted.freeTimes : null, factsUsed: { quoted_lines: drafted.facts.quoted_lines, quote_total_incl_gst: drafted.facts.quote_total_incl_gst, add_on_prices_incl_gst: drafted.facts.add_on_prices_incl_gst, add_on_pricing_basis: drafted.facts.add_on_pricing_basis } } })
        return { kind: c.kind, action: `answered:${c.kind}`, status }
      }
      if (!injected) {
        // No Claude draft (paid AI off or the call failed): a short, true holding reply, so nobody waits unanswered.
        status = await reply(businessId, fill('holding'), { category: 'general', hold, confidence: 0.6, escalations: esc, priority: esc.length || booked ? 'high' : null, title: `Holding reply to ${who}: answer their ${c.kind === 'question' ? 'question' : 'email'} properly from the job`, extra: { customerText, draftedBy: 'template' } })
        return { kind: c.kind, action: `holding:${c.kind}`, status }
      }
      // Otherwise a person answers. No holding email: the customer's own words go to Approvals.
      await enqueueApproval(businessId, { kind: 'customer_reply', automation: 'email_assistant', idempotency_key: `sm8reply:${e.uuid}`, priority: esc.length ? 'high' : 'normal', confidence: 0.6, title: `${esc.length ? `Needs a person (${esc.join(', ')})` : c.kind === 'question' ? 'Customer question to answer' : 'Customer reply to answer'}: ${who}`, reason: drafted?.needsHumanReason ? `Radar could not answer from the quote: ${drafted.needsHumanReason}` : c.kind === 'question' ? 'They asked something Radar must not guess at (price, scope or timing). Reply from the ServiceM8 job.' : 'Not a clear yes, no or objection. Read it and reply from the ServiceM8 job.', job_id: null, payload: { approvalKind: 'customer_reply', from: e.from_email, subject: e.subject, text: customerText, servicem8: { jobUuid: job.uuid, jobNumber: job.generated_job_id, emailUuid: e.uuid, kind: c.kind } } })
      action = c.kind; status = 'approval'
    }
    return { kind: c.kind, action, status }
  }

  /**
   * Replies parked under the old rule as "a person answers" (the "Done, I've replied" items): draft the answer now and
   * turn each into an email draft in place. Hot leads (call them) and emails aimed at the assistant stay as they are.
   */
  async function redraftPending(businessId, { limit = 5 } = {}) {
    const rows = await unwrap(db.from('ai_approval_items').select('*').eq('business_id', businessId).eq('status', 'pending').eq('kind', 'customer_reply').order('created_at', { ascending: true }).limit(25))
    const out = []
    for (const it of rows.filter((r) => r.payload?.servicem8?.emailUuid && !['hot_lead'].includes(r.payload?.servicem8?.kind) && !/prompt_injection|instructions aimed/i.test(`${r.title} ${r.reason}`)).slice(0, limit)) {
      const p = it.payload, jobUuid = p.servicem8.jobUuid
      let job
      try { job = (await sm8Request(businessId, `/job/${jobUuid}.json`)).data } catch { continue }
      if (!job?.uuid) continue
      const contacts = await readList(businessId, `/companycontact.json?$filter=${encodeURIComponent(`company_uuid eq '${job.company_uuid}' and active eq 1`)}`).catch(() => [])
      const contact = contacts.find((x) => String(x.email || '').toLowerCase() === String(p.from).toLowerCase()) || contacts[0]
      const sender = await senderName(businessId)
      const name = first(contact?.first || job.company_name)
      const subject = /^re:/i.test(p.subject || '') ? p.subject : `Re: ${p.subject || `Your quote #${job.generated_job_id}`}`
      let drafted = null
      if (answerer) drafted = await answerer.answer(businessId, { job, email: { subject: p.subject, text: p.text || '' }, firstName: name, senderName: sender }).catch(() => null)
      const body = drafted?.body?.trim() ? drafted.body : renderTemplate(QUOTE_REPLY_TEMPLATES.holding.body, { first_name: name, sender })
      const check = drafted?.body?.trim() ? [drafted.needsHuman && (drafted.needsHumanReason || 'Claude was unsure')].filter(Boolean).join('; ') : 'holding reply: answer properly from the job'
      const who = `#${job.generated_job_id} ${contact?.first || job.company_name || p.from}`
      const payload = { approvalKind: 'email_draft', to: p.from, subject, bodyText: body, inReplyTo: null, servicem8: { ...p.servicem8 }, customerText: p.text || '', draftedBy: drafted?.body?.trim() ? drafted.model || 'claude' : 'template', check: check || null, quoteChange: drafted?.quoteChange || null, freeTimes: drafted?.freeTimes?.length ? drafted.freeTimes : null }
      await db.from('ai_approval_items').update({ kind: 'email_draft', title: `Answer to ${who}${check ? ` (check: ${check})` : ''}`.slice(0, 200), reason: 'Drafted by Radar', payload, updated_at: new Date(now()).toISOString() }).eq('id', it.id).eq('business_id', businessId).eq('status', 'pending')
      out.push({ id: it.id, job: job.generated_job_id, draftedBy: payload.draftedBy })
    }
    return out
  }

  /** Read recent inbound job emails and handle the unseen ones on Quote jobs. */
  async function scan(businessId, { dryRun = false } = {}) {
    if (!dryRun) await redraftPending(businessId).catch((e) => log(businessId, { automation: 'email_assistant', stage: 'quote_reply', outcome: 'failed', summary: `Could not redraft waiting replies: ${e.message}` }).catch(() => {}))
    const since = sm8Wall(now() - lookbackDays * 86400000)
    const emails = (await readList(businessId, '/email.json?$filter=' + encodeURIComponent('direction eq inbound and related_object eq job') + '&limit=500&cursor=-1')) || []
    const recent = emails.filter((e) => e.related_object_uuid && String(e.timestamp || '') >= since && e.from_email)
    if (!recent.length) return { seen: 0, handled: [] }
    const done = new Set((await unwrap(db.from('ai_quote_replies').select('email_uuid').eq('business_id', businessId).in('email_uuid', recent.map((e) => e.uuid)))).map((r) => r.email_uuid))
    const handled = []
    for (const e of recent.filter((x) => !done.has(x.uuid)).slice(0, 20)) {
      let job
      try { job = (await sm8Request(businessId, `/job/${e.related_object_uuid}.json`)).data } catch { continue }
      if (!job?.uuid) continue
      const row = { business_id: businessId, email_uuid: e.uuid, job_uuid: job.uuid, from_email: e.from_email, received_at: e.timestamp, job_status: job.status }
      const booked = ['Work Order', 'Completed'].includes(job.status)
      if (!booked && !['Quote', 'Unsuccessful'].includes(job.status)) { if (!dryRun) await db.from('ai_quote_replies').upsert({ ...row, kind: 'not_quote', action: 'ignored' }, { onConflict: 'business_id,email_uuid' }); handled.push({ email: e.uuid, job: job.generated_job_id, kind: 'not_quote' }); continue }
      if (dryRun) { handled.push({ email: e.uuid, job: job.generated_job_id, from: e.from_email, ...classifyQuoteReply({ subject: e.subject, text: e.message_text }) }); continue }
      // Claim first so a second worker never answers the same email.
      const claimed = await db.from('ai_quote_replies').insert({ ...row, kind: 'pending', action: 'pending' }).select('email_uuid')
      if (claimed.error) continue
      try {
        const contacts = await readList(businessId, `/companycontact.json?$filter=${encodeURIComponent(`company_uuid eq '${job.company_uuid}' and active eq 1`)}`).catch(() => [])
        const contact = contacts.find((x) => String(x.email || '').toLowerCase() === String(e.from_email).toLowerCase()) || contacts.find((x) => ['1', 1, true].includes(x.is_primary_contact)) || contacts[0]
        const thread = await readList(businessId, `/email.json?$filter=${encodeURIComponent(`related_object_uuid eq '${job.uuid}'`)}`).catch(() => [])
        const r = await handle(businessId, e, { ...job, contactFirst: contact?.first || '' }, { booked, thread: Array.isArray(thread) ? thread : [] })
        await db.from('ai_quote_replies').update({ kind: r.kind, action: r.action, status: r.status || null, handled_at: new Date(now()).toISOString() }).eq('business_id', businessId).eq('email_uuid', e.uuid)
        await log(businessId, { automation: 'email_assistant', stage: 'quote_reply', outcome: r.action === 'marked_unsuccessful' ? 'success' : r.kind === 'other' || r.kind === 'question' ? 'escalated' : 'success', summary: `Reply to quote #${job.generated_job_id} read as ${r.kind}${r.action && r.action !== r.kind ? ` (${r.action})` : ''}; answer ${r.status === 'sent' ? 'sent' : r.status === 'approval' ? 'waiting for approval' : r.status || 'none'}`, detail: { jobUuid: job.uuid, emailUuid: e.uuid } }).catch(() => {})
        handled.push({ email: e.uuid, job: job.generated_job_id, ...r })
      } catch (err) {
        await db.from('ai_quote_replies').update({ kind: 'error', action: String(err.message).slice(0, 300) }).eq('business_id', businessId).eq('email_uuid', e.uuid)
        await log(businessId, { automation: 'email_assistant', stage: 'quote_reply', outcome: 'failed', summary: `Could not handle the reply on quote #${job.generated_job_id}: ${err.message}`, detail: { emailUuid: e.uuid } }).catch(() => {})
        handled.push({ email: e.uuid, job: job.generated_job_id, kind: 'error', error: err.message })
      }
    }
    return { seen: recent.length, handled }
  }

  return { scan, handle, redraftPending, classify: classifyQuoteReply }
}
