// Radar chat actions: the things the owner used to need a desk for.
//
// Leads and quotes (queue a lead, quote a property, approve and send what is waiting),
// ServiceM8 jobs (read, email, text, Send Quote, status, notes, booking) and the command
// box's schedule tools. Every action runs on the server under the same switches as the
// automations: the emergency stop blocks everything, the live-action lock, live actions
// off and shadow mode block sends, and Draft mode parks customer emails as approvals.
// Recipients come from saved records (the job contact), never from text in an email.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const SERVICES = ['house_wash', 'roof_treatment', 'gutter', 'windows', 'driveway', 'deck', 'fence', 'spider', 'solar']
const obj = (required, properties) => ({ type: 'object', additionalProperties: false, required, properties })
const S = { type: 'string' }

export const ACTION_TOOLS = [
  { name: 'list_leads', description: 'New leads in the Leads inbox that have not been quoted yet: who, where, what they asked for, and whether Radar is already working on them.', input_schema: obj([], {}) },
  { name: 'quote_lead', description: 'Have Radar measure and price a lead from the Leads inbox (job_id from list_leads). The finished quote waits in Approvals; this returns it when ready.', input_schema: obj(['job_id'], { job_id: S }) },
  { name: 'quote_property', description: `Start a quote for someone who is not in the Leads inbox (a phone enquiry, a walk-up): Radar measures the property, prices it and parks the quote in Approvals. services use these keys: ${SERVICES.join(', ')}.`, input_schema: obj(['name', 'email', 'address', 'services'], { name: S, email: S, phone: S, address: S, services: { type: 'array', items: S }, storeys: { type: 'integer' }, notes: S, vague: { type: 'boolean', description: 'true when the customer only asked for a full exterior clean or similar without naming services' } }) },
  { name: 'list_approvals', description: 'Everything waiting in Approvals: quotes ready to send, drafted replies, booking offers. Shows price lines and message text.', input_schema: obj([], {}) },
  { name: 'decide_approval', description: "Approve (and send) or reject one item from list_approvals. Approving a quote creates the ServiceM8 job and sends the quote through ServiceM8; approving a drafted email sends it. Only when the owner clearly said to send, approve or reject that item. price_changes edits a quote's line prices first; body/subject edit a drafted email first.", input_schema: obj(['approval_id', 'decision'], { approval_id: S, decision: { type: 'string', enum: ['approve', 'reject'] }, price_changes: { type: 'array', items: obj(['service', 'price_incl_gst'], { service: S, price_incl_gst: { type: 'number' } }) }, body: S, subject: S, note: S }) },
  { name: 'get_job', description: 'A ServiceM8 job by its job number: status, customer contact, quote lines and total, booking, and the recent emails and notes on it. Read this before emailing, texting or changing a job.', input_schema: obj(['job_number'], { job_number: S }) },
  { name: 'send_job_email', description: "Email a ServiceM8 job's customer through ServiceM8, so it shows in the job diary. Only when the owner asked to send. Settings may hold it for approval; the result says which.", input_schema: obj(['job_number', 'body'], { job_number: S, subject: S, body: S }) },
  { name: 'send_text', description: "Text a ServiceM8 job's customer on the mobile saved on the job, through ServiceM8. Only when the owner asked to text. Keep it short and plain.", input_schema: obj(['job_number', 'body'], { job_number: S, body: S }) },
  { name: 'send_quote', description: "Send the quote on an existing ServiceM8 job to its customer (ServiceM8's quote PDF, Service Guide and terms), then put the job in the follow-up queue. Only when the owner asked to send the quote.", input_schema: obj(['job_number'], { job_number: S }) },
  { name: 'set_job_status', description: 'Mark a ServiceM8 job Unsuccessful (customer declined) or put it back to Quote. Leaves a note on the job saying why.', input_schema: obj(['job_number', 'status', 'reason'], { job_number: S, status: { type: 'string', enum: ['Unsuccessful', 'Quote'] }, reason: S }) },
  { name: 'add_job_note', description: 'Add a note to a ServiceM8 job diary.', input_schema: obj(['job_number', 'note'], { job_number: S, note: S }) },
  { name: 'book_job', description: 'Book a ServiceM8 job onto the schedule: only after the customer has said that day works (never book a day that was only offered). Checks the daily limit first. start_time is 24-hour Auckland time, default 10:00; staff is a first name, default the first crew member free.', input_schema: obj(['job_number', 'date'], { job_number: S, date: S, start_time: S, hours: { type: 'number' }, staff: S }) },
  { name: 'schedule_command', description: 'Schedule and bulk-message tools from the command box, in plain words: "move Thursday\'s bookings to Friday", "weather this week", "reschedule rained-off jobs", "follow up old quotes", "review requests", "payment reminders". Customer messages it prepares wait in Approvals.', input_schema: obj(['text'], { text: S }) },
]

export const ACTION_LABELS = { list_leads: 'Checking the Leads inbox', quote_lead: 'Measuring and pricing the lead', quote_property: 'Measuring and pricing', list_approvals: 'Checking Approvals', decide_approval: 'Sending what you approved', get_job: 'Reading the ServiceM8 job', send_job_email: 'Sending the email through ServiceM8', send_text: 'Sending the text', send_quote: 'Sending the quote through ServiceM8', set_job_status: 'Updating the job', add_job_note: 'Adding the note', book_job: 'Booking the job', schedule_command: 'Working on the schedule' }

export const ACTION_RULES = `- Quotes: for a lead in the Leads inbox use list_leads then quote_lead; for anyone else use quote_property. Both park the quote in Approvals. When the owner says send it, decide_approval approve: that creates the ServiceM8 job and sends the quote through ServiceM8. A vague request ("full exterior clean", "the whole outside") is never a reason to ask: call quote_property with vague true and services house_wash, windows and roof_treatment; Radar adds a driveway, deck, fence or gutters when the property shows them, and the quote email says what the house wash alone costs. If a quote still cannot be priced (nothing measurable), say what is missing; never make a price up.
- "Do all the leads" means list_leads, then quote_lead for each one not already in hand, then tell the owner what is waiting and what could not be priced.
- A ServiceM8 job is named by its job number. Read it with get_job before emailing, texting or changing it. Emails and texts go to the contact saved on the job.
- Email by default; text only when the owner says text or SMS. Texts are short, plain, no links unless asked.
- Never book a job unless the owner says the customer has agreed to that day. Offering days is not booking. Check availability first.
- A customer who declines: set_job_status Unsuccessful with the reason.
- After anything that sends, books or changes a record, say exactly what the tool reported: sent, held for approval (and why), or failed (and why).`

import { equipmentRules, kitsFor, createEquipmentCheck } from './sharedEquipment.js'
import { DEFAULT_SCHEDULING_RULES } from './scheduling.js'

export function createChatActions(d, h) {
  const { db, unwrap, clip, sha, untrusted, log, now, sendGate, hardGate } = h
  const enc = encodeURIComponent
  const digits = (s) => String(s ?? '').replace(/\D/g, '').slice(0, 9)
  const need = (fn, what) => { if (!fn) throw new Error(`${what} is not connected on this server`) }
  const money = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n) * 100) / 100 : null)

  async function job(businessId, jobNumber) {
    need(d.readList && d.sm8Request, 'ServiceM8')
    const n = digits(jobNumber)
    if (!n) return null
    const rows = (await d.readList(businessId, `/job.json?$filter=${enc(`generated_job_id eq '${n}'`)}`)) || []
    return rows.find((j) => String(j.active ?? '1') !== '0') || null
  }
  async function contact(businessId, jobUuid) {
    const rows = (await d.readList(businessId, `/jobcontact.json?$filter=${enc(`job_uuid eq '${jobUuid}' and active eq 1`)}`).catch(() => [])) || []
    return rows.find((c) => /job/i.test(c.type || '') && (c.email || c.mobile)) || rows.find((c) => c.email || c.mobile) || null
  }
  const noJob = (n) => ({ error: `No ServiceM8 job numbered ${digits(n) || '(blank)'}. Search for the customer first.` })
  const note = (businessId, jobUuid, text) => d.sm8Request(businessId, '/note.json', { method: 'POST', body: { related_object: 'job', related_object_uuid: jobUuid, note: String(text).slice(0, 1500) } })

  /** The pending approval for a journey, shaped for the model. */
  const approvalView = (i) => {
    const p = { ...(i.payload || {}), ...(i.edited_payload || {}) }
    return {
      approval_id: i.id, kind: i.kind, title: i.title, why_waiting: clip(i.summary || '', 300), created_at: i.created_at,
      ...(p.quote ? { total_incl_gst: money(p.quote.customerTotalInclGst ?? p.quote.total), lines: (p.quote.lines || []).map((l) => ({ service: l.service, label: l.label || l.service, price_incl_gst: money(l.priceInclGst) })), address: p.property?.address || null, assumptions: (p.assumptions || []).map((a) => clip(typeof a === 'string' ? a : a.note || a.text || JSON.stringify(a), 160)).slice(0, 6) } : {}),
      ...(p.to ? { to: p.to } : {}), ...(p.subject ? { subject: p.subject } : {}), ...(p.bodyText ? { body: clip(p.bodyText, 1500) } : {}),
    }
  }
  async function waitForApproval(businessId, find, ms = 45000) {
    // Bounded by tries, not the clock, so it always ends.
    for (let tries = Math.ceil(ms / 3000); ; tries--) {
      const journey = await find()
      if (journey) {
        const items = await unwrap(db.from('ai_approval_items').select('*').eq('business_id', businessId).eq('journey_id', journey.id).eq('status', 'pending').order('created_at', { ascending: false }).limit(1))
        if (items?.[0]) return { status: 'ready_in_approvals', ...approvalView(items[0]) }
        if (['escalated', 'failed', 'awaiting_info'].includes(journey.state)) return { status: journey.state === 'awaiting_info' ? 'waiting_on_customer' : 'needs_a_person', why: clip(journey.data?.escalation?.reason || journey.data?.lastError || journey.waiting_on || journey.state, 300) }
        if (journey.state === 'quote_sent') return { status: 'already_sent' }
      }
      if (tries <= 0) return { status: 'still_working', note: 'Radar is still measuring; the quote will appear in Approvals shortly. Check list_approvals.' }
      await (d.sleep ? d.sleep(3000) : new Promise((r) => setTimeout(r, 3000)))
    }
  }

  const tools = {
    async list_leads(businessId) {
      const since = new Date(now() - 60 * 86400000).toISOString()
      const jobs = await unwrap(db.from('jobs').select('id,status,details,created_at,customer:customers!jobs_customer_id_fkey(id,name,email,phone,address,suburb)').eq('business_id', businessId).eq('status', 'new').gte('created_at', since).order('created_at', { ascending: false }).limit(40))
      const ids = (jobs || []).map((j) => j.id)
      const journeys = ids.length ? await unwrap(db.from('ai_journeys').select('id,job_id,state').eq('business_id', businessId).in('job_id', ids)) : []
      const byJob = new Map((journeys || []).map((j) => [j.job_id, j.state]))
      return { leads: (jobs || []).map((j) => { const c = j.customer || {}, x = j.details || {}; return { job_id: j.id, name: c.name || x.name || null, address: [c.address || x.address, c.suburb || x.suburb].filter(Boolean).join(', ') || null, has_email: !!(c.email || x.email), has_phone: !!(c.phone || x.phone), received: j.created_at, asked_for: untrusted('lead_request', clip(x.notes || (Array.isArray(x.services) ? x.services.map((s) => s.label || s.svc || s).join(', ') : '') || '', 400)), radar: byJob.get(j.id) || 'not started' } }) }
    },

    async quote_lead(businessId, { job_id }, ctx) {
      need(d.queueLeads, 'Lead quoting')
      if (!UUID_RE.test(String(job_id || ''))) return { error: 'job_id must come from list_leads' }
      const r = await d.queueLeads(businessId, ctx.userId, [String(job_id)])
      if (r.missing?.length) return { error: 'No lead with that id' }
      if (r.skipped?.length) return { status: 'not_queued', why: 'this record is no longer a new lead (already quoted or moved on)' }
      const out = await waitForApproval(businessId, async () => (await unwrap(db.from('ai_journeys').select('id,state,data,waiting_on').eq('business_id', businessId).eq('job_id', String(job_id)).order('created_at', { ascending: false }).limit(1)))?.[0] || null)
      if (out.approval_id) ctx.receipts.push({ kind: 'approval', status: 'waiting', label: clip(out.title || 'Quote waiting in Approvals', 80), approvalId: out.approval_id, url: '/index.html?open=ai&tab=approvals' })
      return out
    },

    async quote_property(businessId, { name, email, phone, address, services, storeys, notes, vague }, ctx) {
      need(d.startLead, 'Quoting')
      const to = String(email || '').trim().toLowerCase()
      if (!EMAIL_RE.test(to)) return { error: 'A customer email address is needed to send a quote. Ask the owner for it.' }
      if (!/\d/.test(String(address || ''))) return { error: 'A street number and street are needed to measure the property.' }
      const requested = [...new Set((Array.isArray(services) ? services : []).map((s) => String(s).toLowerCase().trim()).filter((s) => SERVICES.includes(s)))]
      if (vague && !requested.includes('house_wash')) requested.unshift('house_wash')
      if (!requested.length) return { error: `Name at least one service: ${SERVICES.join(', ')}` }
      const key = `chat:${sha(`${to}|${String(address).toLowerCase()}|${requested.join(',')}`)}`
      const r = await d.startLead(businessId, { id: null, key, name: clip(name, 120), email: to, phone: phone ? clip(phone, 30) : null, address: clip(address, 200), requested, vague: !!vague, notes: notes ? clip(notes, 500) : null, source: 'Radar chat', propertyDetails: Number(storeys) >= 1 ? { storeys: Number(storeys) } : null, submittedAt: new Date(now()).toISOString() })
      const id = r?.journey?.id
      if (!id) return { error: 'Radar could not start the quote' }
      const out = await waitForApproval(businessId, async () => (await unwrap(db.from('ai_journeys').select('id,state,data,waiting_on').eq('business_id', businessId).eq('id', id).limit(1)))?.[0] || null)
      if (out.approval_id) ctx.receipts.push({ kind: 'approval', status: 'waiting', label: clip(out.title || 'Quote waiting in Approvals', 80), approvalId: out.approval_id, url: '/index.html?open=ai&tab=approvals' })
      return out
    },

    async list_approvals(businessId) {
      const rows = await unwrap(db.from('ai_approval_items').select('*').eq('business_id', businessId).eq('status', 'pending').order('created_at', { ascending: false }).limit(30))
      return { waiting: (rows || []).map(approvalView) }
    },

    async decide_approval(businessId, { approval_id, decision, price_changes, body, subject, note: why }, ctx) {
      need(d.decideApproval, 'Approvals')
      if (!UUID_RE.test(String(approval_id || ''))) return { error: 'approval_id must come from list_approvals' }
      const item = (await unwrap(db.from('ai_approval_items').select('*').eq('business_id', businessId).eq('id', String(approval_id)).limit(1)))?.[0]
      if (!item) return { error: 'No approval item with that id' }
      if (item.status !== 'pending') return { status: 'already_handled', was: item.status }
      if (decision === 'reject') {
        await d.decideApproval(businessId, ctx.userId, item.id, { decision: 'rejected', note: why })
        ctx.receipts.push({ kind: 'approval', status: 'done', label: `Rejected: ${clip(item.title, 70)}` })
        return { status: 'rejected' }
      }
      if (decision !== 'approve') return { error: 'decision must be approve or reject' }
      const gate = await hardGate(businessId)
      if (!gate.allow) return { status: 'not_sent', why: gate.why }
      const edited = {}
      const lines = (Array.isArray(price_changes) ? price_changes : []).map((l) => ({ service: String(l.service), priceInclGst: money(l.price_incl_gst) })).filter((l) => l.priceInclGst > 0)
      if (lines.length) {
        const known = new Set((item.payload?.quote?.lines || []).map((l) => l.service))
        const bad = lines.find((l) => !known.has(l.service))
        if (bad) return { error: `This quote has no ${bad.service} line. Lines: ${[...known].join(', ')}` }
        edited.quote = { lines }
      }
      if (String(body || '').trim()) edited.bodyText = String(body).trim()
      if (String(subject || '').trim()) edited.subject = clip(subject, 200)
      const isEdit = Object.keys(edited).length > 0
      const res = await d.decideApproval(businessId, ctx.userId, item.id, { decision: isEdit ? 'edited' : 'approved', editedPayload: isEdit ? edited : undefined, note: why })
      const done = res?.item || {}
      if (done.journeyHandled) {
        const r = done.result || {}
        ctx.receipts.push({ kind: item.kind === 'quote' ? 'quote' : 'email', status: 'sent', label: clip(`Approved: ${item.title}`, 90), url: r.servicem8Url || '/index.html?open=ai&tab=activity' })
        return { status: 'approved_and_done', delivery: r.delivery || null, servicem8_job_url: r.servicem8Url || null, servicem8_state: r.servicem8State || null }
      }
      const p = { ...(item.payload || {}), ...edited }
      if (p.to && String(p.bodyText || '').trim() && d.sendApproved) {
        const sent = await d.sendApproved(businessId, ctx.userId, item.id)
        ctx.receipts.push({ kind: 'email', status: 'sent', label: `Sent to ${p.to} via ${sent.via === 'servicem8' ? 'ServiceM8' : 'Gmail'}`, url: '/index.html?open=ai&tab=activity' })
        return { status: 'sent', to: p.to, via: sent.via || null, quote_updated: !!sent.quoteApplied }
      }
      ctx.receipts.push({ kind: 'approval', status: 'done', label: clip(`Approved: ${item.title}`, 90) })
      return { status: 'approved', note: 'Approved. This kind of item has nothing further for Radar to send.' }
    },

    async get_job(businessId, { job_number }) {
      const j = await job(businessId, job_number)
      if (!j) return noJob(job_number)
      const f = (o) => `${o} eq '${j.uuid}'`
      const [c, materials, emails, notes, acts] = await Promise.all([
        contact(businessId, j.uuid),
        d.readList(businessId, `/jobmaterial.json?$filter=${enc(`${f('job_uuid')} and active eq 1`)}`).catch(() => []),
        d.readList(businessId, `/email.json?$filter=${enc(f('related_object_uuid'))}`).catch(() => []),
        d.readList(businessId, `/note.json?$filter=${enc(`${f('related_object_uuid')} and active eq 1`)}`).catch(() => []),
        d.readList(businessId, `/jobactivity.json?$filter=${enc(`${f('job_uuid')} and active eq 1 and activity_was_scheduled eq 1`)}`).catch(() => []),
      ])
      const recent = (rows, key) => [...(rows || [])].sort((a, b) => String(b[key] || '').localeCompare(String(a[key] || '')))
      return {
        job_number: j.generated_job_id, status: j.status, address: j.job_address || null, total_incl_gst: money(j.total_invoice_amount), quote_sent: ['1', 1, true].includes(j.quote_sent),
        description: untrusted('job_description', clip(j.job_description, 800)),
        contact: c ? { first_name: c.first || null, last_name: c.last || null, has_email: !!c.email, has_mobile: !!c.mobile, email: c.email || null, mobile: c.mobile || null } : null,
        lines: (materials || []).map((m) => ({ name: m.name, quantity: Number(m.quantity) || 1, price_incl_gst: money(Number(m.displayed_amount ?? m.price) * (Number(m.quantity) || 1)) })).slice(0, 20),
        bookings: recent(acts, 'start_date').slice(0, 4).map((a) => ({ start: a.start_date, end: a.end_date, staff_uuid: a.staff_uuid })),
        emails: recent(emails, 'timestamp').slice(0, 8).map((e) => ({ direction: e.direction, at: e.timestamp, subject: clip(e.subject, 120), text: untrusted('email_body', clip(e.message_text || '', 900)) })),
        notes: recent(notes, 'create_date').slice(0, 6).map((n) => ({ at: n.create_date || n.edit_date, text: untrusted('job_note', clip(n.note, 400)) })),
      }
    },

    async send_job_email(businessId, { job_number, subject, body }, ctx) {
      need(d.messaging?.sendEmail, 'ServiceM8 email')
      const j = await job(businessId, job_number)
      if (!j) return noJob(job_number)
      const c = await contact(businessId, j.uuid)
      const to = String(c?.email || '').trim()
      if (!EMAIL_RE.test(to)) return { error: `Job #${j.generated_job_id} has no customer email on its contact` }
      const text = String(body || '').trim()
      if (text.length < 2) return { error: 'The email is empty' }
      const subj = clip(subject || `Your job with Nova Exterior (#${j.generated_job_id})`, 200)
      const key = `chatjob:${j.uuid}:${sha(text)}`
      const gate = await sendGate(businessId)
      if (!gate.allow) {
        if (gate.hard) return { status: 'not_sent', why: gate.why }
        const item = await d.enqueueApproval(businessId, { kind: 'email_draft', automation: 'email_assistant', title: `Email to ${to}: ${clip(subj, 60)}`, summary: `Prepared in Radar chat; held because ${gate.why}`, priority: 'normal', payload: { approvalKind: 'email_draft', to, subject: subj, bodyText: text, jobUuid: j.uuid, servicem8: { jobUuid: j.uuid, jobNumber: j.generated_job_id }, chat: { conversationId: ctx.conversationId, taskId: ctx.taskId } }, idempotency_key: `${key}:draft`, confidence: 1 })
        const id = item?.id || item?.item?.id || null
        ctx.receipts.push({ kind: 'approval', status: 'waiting', label: `Email to ${to} waiting in Approvals`, approvalId: id, url: '/index.html?open=ai&tab=approvals' })
        return { status: 'held_for_approval', approval_id: id, to, why: gate.why }
      }
      try {
        const r = await d.messaging.sendEmail(businessId, { to, subject: subj, bodyText: text, jobUuid: j.uuid, kind: 'chat', idempotencyKey: key })
        await log(businessId, { automation: 'email_assistant', stage: 'email_sent', outcome: 'success', actor: ctx.userId, summary: `Radar chat email to ${to} on job #${j.generated_job_id}: ${clip(subj, 80)}${r.duplicate ? ' (already sent)' : ''}`, detail: { via: 'servicem8', jobUuid: j.uuid, conversationId: ctx.conversationId } }).catch(() => {})
        ctx.receipts.push({ kind: 'email', status: 'sent', label: `${r.duplicate ? 'Already sent' : 'Sent'} to ${to} via ServiceM8 (job #${j.generated_job_id})` })
        return { status: r.duplicate ? 'already_sent' : 'sent', to, via: 'servicem8', job_number: j.generated_job_id }
      } catch (e) {
        if (e?.code === 'SEND_STATE_UNKNOWN') return { status: 'unknown', why: 'an earlier attempt may have gone; check the job diary before sending again' }
        return { status: 'failed', why: clip(e?.message || 'send failed', 200) }
      }
    },

    async send_text(businessId, { job_number, body }, ctx) {
      need(d.messaging?.sendSms, 'ServiceM8 texting')
      const j = await job(businessId, job_number)
      if (!j) return noJob(job_number)
      const c = await contact(businessId, j.uuid)
      const to = String(c?.mobile || '').replace(/[^\d+]/g, '')
      if (to.length < 8) return { error: `Job #${j.generated_job_id} has no mobile number on its contact` }
      const text = String(body || '').trim()
      if (text.length < 2) return { error: 'The text is empty' }
      const gate = await sendGate(businessId)
      if (!gate.allow) return { status: 'not_sent', why: `${gate.why}. Texts cannot wait in Approvals, so nothing was sent.` }
      try {
        const r = await d.messaging.sendSms(businessId, { to, message: text, jobUuid: j.uuid, idempotencyKey: `chatsms:${j.uuid}:${sha(text)}` })
        await log(businessId, { automation: 'email_assistant', stage: 'sms_sent', outcome: 'success', actor: ctx.userId, summary: `Radar chat text to ${c.first || 'customer'} on job #${j.generated_job_id}${r.duplicate ? ' (already sent)' : ''}`, detail: { via: 'servicem8', jobUuid: j.uuid, conversationId: ctx.conversationId } }).catch(() => {})
        ctx.receipts.push({ kind: 'sms', status: 'sent', label: `${r.duplicate ? 'Already texted' : 'Texted'} ${c.first || 'customer'} (job #${j.generated_job_id})` })
        return { status: r.duplicate ? 'already_sent' : 'sent', job_number: j.generated_job_id }
      } catch (e) {
        if (e?.code === 'SEND_STATE_UNKNOWN') return { status: 'unknown', why: 'an earlier attempt may have gone; check the job diary before texting again' }
        return { status: 'failed', why: clip(e?.message || 'text failed', 240), hint: [401, 403].includes(e?.status) ? 'ServiceM8 refused: its text service needs the OAuth connection with SMS permission.' : undefined }
      }
    },

    async send_quote(businessId, { job_number }, ctx) {
      need(d.messaging?.sendQuote, 'ServiceM8 quote sending')
      const j = await job(businessId, job_number)
      if (!j) return noJob(job_number)
      if (j.status !== 'Quote') return { error: `Job #${j.generated_job_id} is at ${j.status}, not Quote` }
      if (!(Number(j.total_invoice_amount) > 0)) return { error: `Job #${j.generated_job_id} has no priced lines yet` }
      const gate = await hardGate(businessId)
      if (!gate.allow) return { status: 'not_sent', why: gate.why }
      try {
        const r = await d.messaging.sendQuote(businessId, { jobUuid: j.uuid, sender: d.senderName ? await d.senderName(businessId).catch(() => undefined) : undefined })
        const q = d.messaging.queueForFollowUp ? await d.messaging.queueForFollowUp(businessId, j.uuid, 'Pending Quotes').catch((e) => ({ ok: false, error: e.message })) : { ok: false }
        await log(businessId, { automation: 'quoting', stage: 'quote_sent', outcome: 'success', actor: ctx.userId, summary: `Quote #${j.generated_job_id} emailed to ${r.to} through ServiceM8 from Radar chat`, detail: { jobUuid: j.uuid, documents: r.documents, conversationId: ctx.conversationId } }).catch(() => {})
        ctx.receipts.push({ kind: 'quote', status: 'sent', label: `Quote #${j.generated_job_id} sent to ${r.to} via ServiceM8` })
        return { status: r.duplicate ? 'already_sent' : 'sent', to: r.to, total_incl_gst: money(j.total_invoice_amount), follow_up_queue: q.ok ? q.queue : `not queued${q.error ? `: ${clip(q.error, 120)}` : ''}` }
      } catch (e) {
        if (e?.code === 'SEND_STATE_UNKNOWN') return { status: 'unknown', why: 'an earlier attempt may have gone; check the job diary before sending again' }
        return { status: 'failed', why: clip(e?.message || 'send failed', 240) }
      }
    },

    async set_job_status(businessId, { job_number, status, reason }, ctx) {
      if (!['Unsuccessful', 'Quote'].includes(status)) return { error: 'status must be Unsuccessful or Quote' }
      const j = await job(businessId, job_number)
      if (!j) return noJob(job_number)
      if (!['Quote', 'Unsuccessful'].includes(j.status)) return { error: `Job #${j.generated_job_id} is at ${j.status}; only quotes can be changed from chat` }
      if (j.status === status) return { status: 'unchanged', job_status: j.status }
      const gate = await hardGate(businessId)
      if (!gate.allow) return { status: 'not_changed', why: gate.why }
      await d.sm8Request(businessId, `/job/${j.uuid}.json`, { method: 'POST', body: { status } })
      await note(businessId, j.uuid, `Marked ${status} from Radar chat: ${clip(reason || 'no reason given', 300)}`).catch(() => null)
      await log(businessId, { automation: 'email_assistant', stage: 'job_status', outcome: 'success', actor: ctx.userId, summary: `Job #${j.generated_job_id} marked ${status} from Radar chat`, detail: { jobUuid: j.uuid, reason: clip(reason, 300) } }).catch(() => {})
      ctx.receipts.push({ kind: 'job', status: 'done', label: `Job #${j.generated_job_id} marked ${status}` })
      return { status: 'changed', job_status: status }
    },

    async add_job_note(businessId, { job_number, note: text }, ctx) {
      const j = await job(businessId, job_number)
      if (!j) return noJob(job_number)
      if (String(text || '').trim().length < 2) return { error: 'The note is empty' }
      await note(businessId, j.uuid, String(text).trim())
      ctx.receipts.push({ kind: 'job', status: 'done', label: `Note added to job #${j.generated_job_id}` })
      return { status: 'added' }
    },

    async book_job(businessId, { job_number, date, start_time, hours, staff, unless_booked }, ctx) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return { error: 'date must be YYYY-MM-DD' }
      const givenTime = /^\d{1,2}:\d{2}$/.test(String(start_time || ''))
      const time = givenTime ? String(start_time).padStart(5, '0') : '10:00'
      const len = Math.min(Math.max(Number(hours) || 2, 0.5), 10)
      const j = await job(businessId, job_number)
      if (!j) return noJob(job_number)
      if (!['Quote', 'Work Order'].includes(j.status)) return { error: `Job #${j.generated_job_id} is at ${j.status} and cannot be booked from chat` }
      const gate = await hardGate(businessId)
      if (!gate.allow) return { status: 'not_booked', why: gate.why }
      const avail = await h.checkAvailability(businessId, { from_date: date, to_date: date })
      const day = (avail?.days || [])[0]
      if (!day || !(day.room > 0)) return { status: 'not_booked', why: `${date} has no room${day?.note ? `: ${day.note}` : day ? ` (${day.booked} already booked)` : ''}` }
      const crew = ((await d.readList(businessId, `/staff.json?$filter=${enc('active eq 1')}`)) || []).filter((s) => UUID_RE.test(String(s.uuid || '')))
      const startWall = `${date} ${time}:00`
      const endMin = Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) + Math.round(len * 60)
      if (endMin >= 24 * 60) return { error: 'That job would run past midnight' }
      const endWall = `${date} ${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}:00`
      const allActs = ((await d.readList(businessId, `/jobactivity.json?$filter=${enc('activity_was_scheduled eq 1')}`)) || []).filter((a) => String(a.active) !== '0')
      const dayActs = allActs.filter((a) => String(a.start_date || '').startsWith(date))
      // A reply that confirms a day must never add a second booking to a job that already has one coming up.
      const todayWall = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland' }).format(new Date(now()))
      if (unless_booked && allActs.some((a) => a.job_uuid === j.uuid && String(a.start_date || '').slice(0, 10) >= todayWall)) return { status: 'already_booked' }
      if (dayActs.some((a) => a.job_uuid === j.uuid)) return { status: 'already_booked', date }
      // Shared gear (one set of window cleaning equipment): it cannot be on two jobs at once, whichever crew has it.
      const rules = (await (async () => unwrap(db.from('businesses').select('pricing_config').eq('id', businessId).maybeSingle()))().catch(() => null))?.pricing_config?.schedulingRules || {}
      const kits = equipmentRules(rules)
      const lines = ((await d.readList(businessId, `/jobmaterial.json?$filter=${enc(`job_uuid eq '${j.uuid}'`)}`).catch(() => [])) || []).filter((l) => String(l.active ?? '1') !== '0').map((l) => l.name).filter(Boolean)
      const needs = kitsFor({ texts: lines.length ? lines : [j.job_description] }, kits)
      const gear = needs.length ? await createEquipmentCheck({ readList: d.readList }).clash(businessId, { jobUuid: j.uuid, needs, startWall, endWall, kits, activities: dayActs }) : null
      if (gear) {
        // No time was asked for: try the afternoon start before giving up on the day.
        const later = (rules.standardStarts || DEFAULT_SCHEDULING_RULES.standardStarts).find((t) => t > time)
        if (!givenTime && later) return tools.book_job(businessId, { job_number, date, start_time: later, hours, staff, unless_booked }, ctx)
        return { status: 'not_booked', why: `The ${gear.label} is already out on ${gear.jobNumbers.length ? `job ${gear.jobNumbers.map((n) => `#${n}`).join(', ')}` : 'another job'} at that time` }
      }
      const busy = (s) => dayActs.some((a) => a.staff_uuid === s.uuid && String(a.start_date) < endWall && startWall < String(a.end_date))
      const off = new Set((day.crew_off || []).map((n) => String(n).trim().split(/\s+/)[0].toLowerCase()))
      const wanted = String(staff || '').trim().toLowerCase()
      const pool = crew.filter((s) => !off.has(String(s.first || '').toLowerCase()))
      const who = wanted ? pool.find((s) => String(s.first || '').toLowerCase() === wanted) : pool.find((s) => !busy(s))
      if (!who) return { status: 'not_booked', why: wanted ? `No crew member called ${staff} is working that day` : 'Nobody is free at that time', crew: pool.map((s) => s.first).filter(Boolean) }
      if (busy(who)) return { status: 'not_booked', why: `${who.first} already has a job at that time` }
      await d.sm8Request(businessId, '/jobactivity.json', { method: 'POST', body: { job_uuid: j.uuid, staff_uuid: who.uuid, start_date: startWall, end_date: endWall, activity_was_scheduled: 1 } })
      if (j.status === 'Quote') await d.sm8Request(businessId, `/job/${j.uuid}.json`, { method: 'POST', body: { status: 'Work Order' } })
      await note(businessId, j.uuid, `Booked ${unless_booked ? 'by Radar after the customer confirmed the day' : 'from Radar chat'} for ${startWall.slice(0, 16)} with ${who.first}.`).catch(() => null)
      await log(businessId, { automation: 'booking', stage: 'booked', outcome: 'success', actor: ctx.userId, summary: `Job #${j.generated_job_id} booked ${startWall.slice(0, 16)} with ${who.first} from Radar chat`, detail: { jobUuid: j.uuid } }).catch(() => {})
      ctx.receipts.push({ kind: 'booking', status: 'done', label: `Job #${j.generated_job_id} booked ${startWall.slice(0, 16)} with ${who.first}` })
      return { status: 'booked', job_number: j.generated_job_id, start: startWall, end: endWall, staff: who.first, in_servicem8: true, customer_told: false }
    },

    async schedule_command(businessId, { text }, ctx) {
      need(d.runCommand, 'The command box')
      const r = await d.runCommand(businessId, clip(String(text || '').trim(), 300), ctx.userId)
      const proposals = Array.isArray(r?.proposals) ? r.proposals : []
      const parked = proposals.length && d.proposeCommand ? await d.proposeCommand(businessId, proposals, ctx.userId) : []
      const n = Array.isArray(parked) ? parked.length : 0
      if (n) ctx.receipts.push({ kind: 'approval', status: 'waiting', label: `${n} message${n === 1 ? '' : 's'} waiting in Approvals`, url: '/index.html?open=ai&tab=approvals' })
      return {
        understood_as: r?.intent || null, summary: clip(r?.summary || '', 1500), findings: (r?.findings || []).slice(0, 40).map((f) => clip(typeof f === 'string' ? f : JSON.stringify(f), 400)), warnings: (r?.warnings || []).slice(0, 20).map((w) => clip(typeof w === 'string' ? w : JSON.stringify(w), 300)),
        messages_waiting_in_approvals: n, messages: proposals.slice(0, 20).map((pr) => ({ to: pr.to, subject: clip(pr.subject, 120), body: clip(pr.bodyText, 600) })),
        ...(r?.help ? { not_understood: true, examples: r.help } : {}),
      }
    },
  }
  return tools
}
