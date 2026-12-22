// Customer email and quotes sent THROUGH ServiceM8, so every message sits on
// the job diary and replies land in the ServiceM8 inbox.
//
// ServiceM8's Messaging API (POST /platform_service_email) only accepts OAuth
// connections holding the publish_email scope; an API-key connection cannot
// send. capabilities() says which applies, and callers fall back (Gmail plus a
// copy on the job diary) until the account is reconnected with OAuth.
//
// There is no "Send Quote" endpoint. A quote goes out as: ServiceM8's own Quote
// document (POST /platform_produce_document) saved to the job as an
// attachment, then an email linked to the job carrying it, Nova's Service and
// Process Guide and Terms & Conditions.

import { stableUuid } from '../salesTransfer.js'

const PLATFORM = 'https://api.servicem8.com'
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Element text only: quotes and apostrophes are left as typed. Escaping them put "&#39;" and "&quot;"
// codes into the ServiceM8 job diary, which shows the HTML body's text without decoding them.
const esc = (v) => String(v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))
const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }

/** The documents Nova's Send Quote template attaches, as ServiceM8 names them. */
export const QUOTE_DOCUMENT_NAMES = ['Service and Process Guide.pdf', 'TERMS  CONDITIONS.pdf', 'TERMS CONDITIONS.pdf', 'TERMS & CONDITIONS.pdf']

// Nova's quote email (Elliot, 16 Dec 2026), signed with the team signature image.
export const DEFAULT_QUOTE_EMAIL = Object.freeze({
  subject: 'Nova Exterior Quote {address}',
  bodyText: [
    'Hi {first_name},',
    'Thank you for getting in touch with Nova Exterior.',
    'Please find your quote attached for the requested service at {address}.',
    'This quote is valid for 30 days from {date}.',
    'Expected outcome:\nOnce completed, the property should appear significantly cleaner and more refreshed, with built-up dirt, mould, grime, and surface staining removed where possible.',
    'Please note that final results can vary depending on the condition, age, and material of the surfaces being cleaned. During the service, we take care to use the most appropriate cleaning method to achieve the best possible result while protecting the surface.',
    'Our cleaning process:\n• Initial assessment of the property and surface condition\n• Selection of the most suitable cleaning method for each area\n• Application of any required pre-treatment solution\n• Cleaning using either a soft wash or pressure washing system, depending on surface type\n• Full rinse-down and final quality inspection upon completion',
    'This process helps ensure a safe, thorough, and consistent result across all treated areas.',
    'Please also refer to the attached service and process guide for more detailed information about how the work is carried out.',
    'Insurance and equipment:\n• $1 million public liability insurance\n• Commercial-grade professional equipment\n• Experienced technician onsite during service\n• Commitment to addressing any issues relating to the completed work',
    'There are no hidden fees or unexpected charges outside of the quoted scope unless additional work is requested and approved beforehand.',
    'If you would like to proceed with the quote, simply reply to this email and we can arrange a suitable date and time for the service.',
  ].join('\n\n'),
  signatureText: 'The Nova Exterior Team\nHouse & Exterior Cleaning\nM 022 091 1825\nE hello@novaexterior.co.nz\nW novaexterior.co.nz',
  signatureImageUrl: 'https://turnkeycrm.net/assets/nova-email-signature.png',
})

/** Adds, after the paragraph naming the address, a line asking the customer to confirm it (when the address was a best guess). */
/** A quote priced from aerial measurements that are not certain says so, once, after the opening paragraph. */
export const ESTIMATE_NOTE = "We've measured your property from aerial imagery, so this price is our best estimate. If anything looks different when we arrive, we'll talk it through with you before we start."
export function withEstimateNote(text, on) {
  if (!on || String(text).includes(ESTIMATE_NOTE)) return text
  const parts = String(text).split('\n\n')
  parts.splice(Math.min(2, parts.length), 0, ESTIMATE_NOTE)
  return parts.join('\n\n')
}

/** Elliot (21 Dec 2026): a vague "full exterior clean" gets every service we could see; say what the house wash alone costs. */
export function scopeNoteText({ houseWash, extras = [] } = {}) {
  if (!extras.length) return null
  const list = extras.length > 1 ? `${extras.slice(0, -1).join(', ')} and ${extras.at(-1)}` : extras[0]
  const hw = Number(houseWash) > 0 ? `Just the house wash on its own is $${Math.round(Number(houseWash)).toLocaleString('en-NZ')}, but` : 'As I wasn\'t 100% sure exactly what you\'re after,'
  return `${hw} we wanted to quote everything so you can see what that would look like, so I've also included the ${list}. Pick and choose whatever suits, just let me know which ones you'd like and I'll update the quote for you.`
}
export function withScopeNote(text, note) {
  const line = scopeNoteText(note || {})
  if (!line || String(text).includes(line)) return text
  const parts = String(text).split('\n\n')
  parts.splice(Math.min(1, parts.length), 0, line)
  return parts.join('\n\n')
}

export function withAddressCheck(text, address) {
  if (!address) return text
  const line = `We weren't sure this is the correct address, so the quote is for ${address}. Please confirm it's right, or reply with the correct address.`
  const parts = String(text).split('\n\n')
  const at = parts.findIndex((p) => p.includes(address))
  parts.splice(at >= 0 ? at + 1 : Math.min(1, parts.length), 0, line)
  return parts.join('\n\n')
}

/** The quote email as HTML: paragraphs, bold section headings, bullet lists, then the signature image. */
export function quoteEmailHtml(text, { signatureImageUrl, signatureText } = {}) {
  const font = 'font-family:Tahoma,Verdana,Arial,sans-serif;font-size:14px;line-height:1.5;color:#222'
  const blocks = String(text || '').split(/\n{2,}/).map((block) => {
    const lines = block.split('\n')
    const head = /:$/.test(lines[0]) && lines.length > 1 ? `<strong>${esc(lines.shift())}</strong><br>` : ''
    const bullets = lines.every((l) => /^•\s/.test(l))
    const inner = bullets ? `<ul style="margin:4px 0 0 0;padding-left:20px">${lines.map((l) => `<li>${esc(l.replace(/^•\s*/, ''))}</li>`).join('')}</ul>` : lines.map(esc).join('<br>')
    return `<p style="margin:0 0 14px 0">${head}${inner}</p>`
  })
  const sig = signatureImageUrl
    ? `<p style="margin:18px 0 0 0"><img src="${esc(signatureImageUrl)}" alt="${esc(String(signatureText || 'The Nova Exterior Team').replace(/\n/g, ' · '))}" width="424" style="display:block;width:424px;max-width:100%;height:auto;border:0"></p>`
    : signatureText ? `<p style="margin:18px 0 0 0">${esc(signatureText).replace(/\n/g, '<br>')}</p>` : ''
  return `<div style="${font}">${blocks.join('')}${sig}</div>`
}

export const fill = (tpl, vars) => String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null && vars[k] !== '' ? String(vars[k]) : m))
export const jobUuidFromUrl = (url) => { const m = String(url || '').match(/\/OpenJob\/([0-9a-f-]{36})/i); return m && UUID_RE.test(m[1]) ? m[1] : null }
const stampSet = (job) => /^\d{4}-\d{2}-\d{2} /.test(String(job?.quote_sent_stamp || '')) && !String(job.quote_sent_stamp).startsWith('0000')
const sentFlag = (job) => !!job && (['1', 'true'].includes(String(job.quote_sent).toLowerCase()) || job.quote_sent === true)
const nzDate = (ms) => new Date(ms).toLocaleDateString('en-NZ', { timeZone: 'Pacific/Auckland', day: '2-digit', month: '2-digit', year: 'numeric' })

/**
 * @param {object} o
 * @param {object} o.db                  service-role Supabase client (send guard, settings)
 * @param {Function} o.request           (businessId, path, opts) authenticated ServiceM8 call (salesPlatform.request)
 * @param {Function} o.connection        (businessId) the servicem8_connections row
 */
export function createSm8Messaging({ db, request, connection, now = () => Date.now() }) {
  // An API-key connection counts as able to send only once a real test send has worked (probeEmail).
  async function apiKeyEmailVerified(businessId) {
    if (!db) return false
    const biz = await unwrap(db.from('businesses').select('pricing_config').eq('id', businessId).maybeSingle()).catch(() => null)
    return !!biz?.pricing_config?.servicem8Messaging?.apiKeyEmailVerifiedAt
  }

  async function capabilities(businessId) {
    const c = await Promise.resolve(connection ? connection(businessId) : null).catch(() => null)
    const scopes = String(c?.scope || '').split(/\s+/)
    const oauth = c?.auth_mode === 'oauth'
    if (c && !oauth && await apiKeyEmailVerified(businessId)) return { connected: true, authMode: c.auth_mode, email: true, sms: false, verifiedBy: 'test send', reason: null }
    return {
      connected: !!c, authMode: c?.auth_mode || null,
      email: oauth && scopes.includes('publish_email'),
      sms: oauth && scopes.includes('publish_sms'),
      reason: !c ? 'ServiceM8 is not connected' : !oauth ? 'ServiceM8 is connected with an API key; ServiceM8 only lets an OAuth connection send email. Reconnect ServiceM8 (OAuth) in Connections.' : !scopes.includes('publish_email') ? 'The ServiceM8 connection was made without permission to send email. Reconnect ServiceM8 in Connections to grant it.' : null,
    }
  }

  // One send per idempotency key: the same guard rows TurnKey's Gmail sends use.
  async function guardUser(businessId) {
    const g = await unwrap(db.from('ai_global_controls').select('sender_user_id').eq('business_id', businessId).maybeSingle()).catch(() => null)
    if (g?.sender_user_id) return g.sender_user_id
    const biz = await unwrap(db.from('businesses').select('pricing_config').eq('id', businessId).maybeSingle()).catch(() => null)
    if (biz?.pricing_config?.followups?.senderUserId) return biz.pricing_config.followups.senderUserId
    const accts = await unwrap(db.from('email_accounts').select('user_id').eq('business_id', businessId).limit(1)).catch(() => [])
    return accts?.[0]?.user_id || null
  }
  async function guarded(businessId, key, payload, fn) {
    const userId = key ? await guardUser(businessId) : null
    if (!userId) return fn()
    const id = stableUuid('duet-sm8-email', businessId, key)
    await unwrap(db.from('conversation_drafts').upsert({ id, business_id: businessId, user_id: userId, payload: { ...payload, via: 'servicem8' }, status: 'draft' }, { onConflict: 'id', ignoreDuplicates: true }))
    const claimed = await unwrap(db.from('conversation_drafts').update({ status: 'sending', updated_at: new Date(now()).toISOString() }).eq('id', id).eq('business_id', businessId).eq('status', 'draft').select('id'))
    if (!claimed.length) {
      const row = await unwrap(db.from('conversation_drafts').select('status,sent_message_id').eq('id', id).eq('business_id', businessId).maybeSingle())
      if (row?.status === 'sent') return { id: row.sent_message_id, duplicate: true, via: 'servicem8' }
      throw Object.assign(new Error('An earlier attempt to send this email has an unknown result; not resending. Check the ServiceM8 job diary.'), { code: 'SEND_STATE_UNKNOWN' })
    }
    try {
      const r = await fn()
      await unwrap(db.from('conversation_drafts').update({ status: 'sent', sent_message_id: r.id || 'servicem8' }).eq('id', id).eq('business_id', businessId))
      return r
    } catch (e) {
      await db.from('conversation_drafts').update({ status: e.rejected ? 'draft' : 'unknown' }).eq('id', id).eq('business_id', businessId)
      throw e
    }
  }

  /** @param {{to:string, subject:string, bodyText:string, jobUuid?:string|null, attachments?:string[], replyTo?:string, idempotencyKey?:string, kind?:string}} m */
  async function sendEmail(businessId, m) {
    if (!m.to || !EMAIL_RE.test(m.to)) throw Object.assign(new Error('Recipient address is missing or invalid'), { code: 'BAD_RECIPIENT', permanent: true })
    if (!m.bodyText?.trim()) throw Object.assign(new Error('Empty email body'), { code: 'EMPTY_BODY', permanent: true })
    const jobUuid = UUID_RE.test(String(m.jobUuid || '')) ? m.jobUuid : null
    const body = {
      to: m.to, subject: String(m.subject || '').slice(0, 250) || 'Nova Exterior',
      textBody: m.bodyText,
      htmlBody: m.htmlBody || '<div style="white-space:pre-wrap;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;line-height:1.5">' + esc(m.bodyText) + '</div>',
      ...(jobUuid ? { regardingJobUUID: jobUuid } : {}),
      ...(m.replyTo && EMAIL_RE.test(m.replyTo) ? { replyTo: m.replyTo } : {}),
      ...(m.attachments?.length ? { attachments: m.attachments.filter((u) => UUID_RE.test(String(u))) } : {}),
    }
    return guarded(businessId, m.idempotencyKey, { to: m.to, subject: body.subject, kind: m.kind || null, jobUuid }, async () => {
      let data
      try { ({ data } = await request(businessId, '/platform_service_email', { method: 'POST', base: PLATFORM, body })) }
      catch (e) { throw Object.assign(new Error(`ServiceM8 did not send the email: ${e.message}`), { code: e.code || 'SM8_SEND_FAILED', status: e.status, rejected: [400, 401, 403, 422, 429].includes(e.status) }) }
      return { id: data?.messageID || null, via: 'servicem8', jobUuid, submittedAt: data?.submittedAt || null }
    })
  }

  /**
   * A text through ServiceM8's messaging service, linked to the job so the reply lands on it.
   * ServiceM8 documents this for OAuth connections; whatever it answers is reported as is.
   */
  async function sendSms(businessId, m) {
    const to = String(m.to || '').replace(/[^\d+]/g, '')
    if (!/^\+?\d{8,15}$/.test(to)) throw Object.assign(new Error('Mobile number is missing or invalid'), { code: 'BAD_RECIPIENT', permanent: true })
    const message = String(m.message || '').trim()
    if (!message) throw Object.assign(new Error('Empty text message'), { code: 'EMPTY_BODY', permanent: true })
    if (message.length > 1200) throw Object.assign(new Error('Text message is too long'), { code: 'TOO_LONG', permanent: true })
    const jobUuid = UUID_RE.test(String(m.jobUuid || '')) ? m.jobUuid : null
    return guarded(businessId, m.idempotencyKey, { to, subject: 'SMS', kind: m.kind || 'sms', jobUuid }, async () => {
      let data
      try { ({ data } = await request(businessId, '/platform_service_sms', { method: 'POST', base: PLATFORM, body: { to, message, ...(jobUuid ? { regardingJobUUID: jobUuid } : {}) } })) }
      catch (e) { throw Object.assign(new Error(`ServiceM8 did not send the text: ${e.message}`), { code: e.code || 'SM8_SEND_FAILED', status: e.status, rejected: [400, 401, 403, 422, 429].includes(e.status) }) }
      return { id: data?.messageID || null, via: 'servicem8', jobUuid, submittedAt: data?.submittedAt || null }
    })
  }

  async function settings(businessId) {
    const biz = await unwrap(db.from('businesses').select('pricing_config').eq('id', businessId).maybeSingle()).catch(() => null)
    return biz?.pricing_config?.quoteEmail || {}
  }

  /** Nova's guide and T&Cs, as ServiceM8 attachments: configured ids first, else found by name. */
  async function quoteDocuments(businessId, cfg) {
    if (Array.isArray(cfg.attachmentUuids) && cfg.attachmentUuids.length) return cfg.attachmentUuids.filter((u) => UUID_RE.test(String(u)))
    const found = new Map()
    for (const name of QUOTE_DOCUMENT_NAMES) {
      const key = /guide/i.test(name) ? 'guide' : 'terms'
      if (found.has(key)) continue
      const path = `/attachment.json?$filter=${encodeURIComponent(`attachment_name eq '${name}' and active eq 1`).replace(/%24/g, '$')}`
      const rows = await request(businessId, path).then((r) => r.data).catch(() => [])
      const row = (Array.isArray(rows) ? rows : []).sort((a, b) => String(b.edit_date || '').localeCompare(String(a.edit_date || '')))[0]
      if (row?.uuid) found.set(key, row.uuid)
    }
    return [...found.values()]
  }

  /** ServiceM8's Quote PDF for the job, saved to its diary: { bytes, attachmentUuid, filename }. */
  async function quoteDocument(businessId, jobUuid, jobNumber) {
    let bytes = null
    const uuid = await quotePdf(businessId, jobUuid, jobNumber, (b) => { bytes = b })
    return { bytes, attachmentUuid: uuid, filename: `NZ Nova Exterior Quote #${jobNumber || ''}.pdf`.replace('#.pdf', '.pdf') }
  }

  /** ServiceM8's own Quote PDF for the job, saved to its diary; returns the attachment uuid. */
  async function quotePdf(businessId, jobUuid, jobNumber, onBytes = null) {
    const { bytes } = await request(businessId, '/platform_produce_document', { method: 'POST', base: PLATFORM, raw: true, body: { objectType: 'Job', objectUUID: jobUuid, templateType: 'Quote', outputFormat: 'pdf' } })
    if (!bytes?.byteLength) throw new Error('ServiceM8 returned an empty quote PDF')
    if (onBytes) onBytes(bytes)
    const filename = `NZ Nova Exterior Quote #${jobNumber || ''}.pdf`.replace('#.pdf', '.pdf')
    // ServiceM8 takes attachments in two steps: the record (JSON), then the file bytes to /Attachment/{uuid}.file.
    const r = await request(businessId, '/attachment.json', { method: 'POST', body: { related_object: 'job', related_object_uuid: jobUuid, attachment_name: filename, attachment_source: 'QUOTE', file_type: '.pdf', active: 1 } })
    const recordUuid = r.recordUuid || r.data?.uuid
    if (recordUuid) await request(businessId, `/Attachment/${recordUuid}.file`, { method: 'POST', raw: true, body: new Uint8Array(bytes) })
    const uuid = recordUuid
    if (!uuid) throw new Error('ServiceM8 saved the quote PDF but returned no attachment id')
    return uuid
  }

  /**
   * Email the job's quote from ServiceM8, the API equivalent of pressing Send Quote.
   * @param {{jobUuid:string, to?:string, firstName?:string, sender?:string, subject?:string, bodyText?:string, idempotencyKey?:string}} q
   */
  async function sendQuote(businessId, q) {
    if (!UUID_RE.test(String(q.jobUuid || ''))) throw Object.assign(new Error('No ServiceM8 job to send the quote from'), { code: 'NO_JOB', permanent: true })
    const cfg = { ...DEFAULT_QUOTE_EMAIL, ...(await settings(businessId)) }
    const { data: job } = await request(businessId, `/job/${q.jobUuid}.json`)
    if (!job || String(job.active) === '0') throw Object.assign(new Error('The ServiceM8 job is missing or archived'), { code: 'NO_JOB', permanent: true })
    let to = q.to, first = q.firstName
    if (!to || !first) {
      const contacts = await request(businessId, `/jobcontact.json?$filter=${encodeURIComponent(`job_uuid eq '${q.jobUuid}' and active eq 1`).replace(/%24/g, '$')}`).then((r) => r.data).catch(() => [])
      const c = (Array.isArray(contacts) ? contacts : []).find((x) => /job/i.test(x.type || '') && x.email) || (contacts || []).find((x) => x.email)
      to ||= c?.email; first ||= c?.first
    }
    if (!to) throw Object.assign(new Error('The ServiceM8 job has no customer email; add one to the job contact'), { code: 'BAD_RECIPIENT', permanent: true })
    const total = Number(job.total_invoice_amount)
    const vars = { first_name: first || 'there', address: job.job_address || 'your property', date: nzDate(now()), job_number: job.generated_job_id || '', total: Number.isFinite(total) ? `$${total.toFixed(2)}` : '', sender: q.sender || 'Elliot' }
    const key = q.idempotencyKey || `sm8quote:${q.jobUuid}:${Number.isFinite(total) ? total.toFixed(2) : ''}`
    const pdf = await quotePdf(businessId, q.jobUuid, job.generated_job_id)
    const docs = await quoteDocuments(businessId, cfg)
    const text = withScopeNote(withEstimateNote(withAddressCheck(q.bodyText || fill(cfg.bodyText, vars), q.confirmAddress ? vars.address : null), q.estimateNote === true), q.scopeNote)
    // Flag the quote as sent before the email goes, as the Send Quote button does: ServiceM8 decides whether
    // to schedule its quote follow-ups when the email lands, and a flag set afterwards is too late for that.
    const wasSent = sentFlag(job)
    const flag = await markQuoteSent(businessId, q.jobUuid).catch((e) => ({ ok: false, verified: false, error: String(e.message).slice(0, 200) }))
    let sent
    try {
      sent = await sendEmail(businessId, { to, subject: q.subject || fill(cfg.subject, vars), bodyText: cfg.signatureText ? `${text}\n\n${cfg.signatureText}` : text, htmlBody: quoteEmailHtml(text, cfg), jobUuid: q.jobUuid, attachments: [pdf, ...docs], idempotencyKey: key, kind: 'quote' })
    } catch (e) {
      // Nothing went to the customer: put the flag back so the job does not claim a quote was sent.
      if (!wasSent && flag.ok) await request(businessId, `/job/${q.jobUuid}.json`, { method: 'POST', body: { quote_sent: 0 } }).catch(() => null)
      throw e
    }
    const flagged = flag.verified === true
    const stampKept = flag.stampKept === true
    const queued = await queueForFollowUp(businessId, q.jobUuid, cfg.followUpQueue || 'Pending Quotes').catch((e) => ({ ok: false, error: String(e.message).slice(0, 200) }))
    return { ...sent, to, quotePdf: pdf, documents: docs.length, documentsMissing: docs.length < 2, quoteFlagged: flagged, quoteStampKept: stampKept, queued }
  }

  /**
   * Mark a job's quote as sent (the flag and time the Send Quote button sets), then read the job back:
   * ServiceM8 answers 200 even when it ignores a field, so only the read-back counts as done.
   */
  async function markQuoteSent(businessId, jobUuid) {
    if (!UUID_RE.test(String(jobUuid || ''))) throw Object.assign(new Error('No ServiceM8 job'), { code: 'NO_JOB', permanent: true })
    const stamp = new Date(now()).toLocaleString('sv-SE', { timeZone: 'Pacific/Auckland' }).slice(0, 19)
    // ServiceM8's quote follow-ups key on quote_sent_stamp. That field is read-only: ServiceM8 sets it itself
    // "when quote_sent changes" (its 400 reply, 19 Dec 2026), and a flag that is already on does not change.
    // So a flag that is on with no time is switched off first, then on, and the time is read back.
    const tried = []
    const read = () => request(businessId, `/job/${jobUuid}.json`).then((r) => r.data, () => null)
    const post = (body) => request(businessId, `/job/${jobUuid}.json`, { method: 'POST', body }).then(() => true, (e) => { tried.push(`${JSON.stringify(body)}: ${String(e.message).slice(0, 80)}${e.providerReason ? ` ${e.providerReason}` : ''}`); return false })
    let job = await read()
    if (sentFlag(job) && stampSet(job)) return { ok: true, verified: true, stampKept: true, stamp, jobStamp: job.quote_sent_stamp, body: null, tried }
    let flagOnly = null
    for (const body of [{ quote_sent: 1 }, { quote_sent: '1' }, { quote_sent: true }]) {
      if (sentFlag(job)) await post({ quote_sent: 0 })
      if (!(await post(body))) continue
      job = await read()
      tried.push(`${JSON.stringify(body)}: flag=${job?.quote_sent ?? '?'} stamp=${job?.quote_sent_stamp ?? '?'}`)
      if (sentFlag(job) && stampSet(job)) return { ok: true, verified: true, stampKept: true, stamp, jobStamp: job.quote_sent_stamp, body, tried }
      if (sentFlag(job) && !flagOnly) flagOnly = { ok: true, verified: true, stampKept: false, stamp, jobStamp: job?.quote_sent_stamp ?? null, body }
    }
    // Leave the flag on even if the time never appeared: the quote did go out.
    if (flagOnly && !sentFlag(job)) await post(flagOnly.body)
    return flagOnly ? { ...flagOnly, tried } : { ok: false, verified: false, stampKept: false, stamp, tried }
  }

  /** The quote-send fields of a ServiceM8 job, read back as stored (for checking why follow-ups did or did not start). */
  async function quoteFields(businessId, jobUuid) {
    if (!UUID_RE.test(String(jobUuid || ''))) throw Object.assign(new Error('No ServiceM8 job'), { code: 'NO_JOB', permanent: true })
    const { data: job } = await request(businessId, `/job/${jobUuid}.json`)
    const keys = ['generated_job_id', 'status', 'quote_date', 'quote_sent', 'quote_sent_stamp', 'queue_uuid', 'queue_expiry_date', 'edit_date']
    return Object.fromEntries(keys.map((k) => [k, job?.[k] ?? null]))
  }

  /** Put a sent quote in the follow-up queue (Pending Quotes) for the queue's own timeframe, as staff do after Send Quote. */
  async function queueForFollowUp(businessId, jobUuid, name) {
    const { data: queues } = await request(businessId, '/queue.json')
    const qu = (Array.isArray(queues) ? queues : []).find((x) => String(x.name || '').trim().toLowerCase() === String(name).toLowerCase() && String(x.active ?? '1') !== '0')
    if (!qu) return { ok: false, error: `No ServiceM8 queue named ${name}` }
    const days = Number(qu.default_timeframe) > 0 ? Number(qu.default_timeframe) : 14
    const expiry = new Date(now() + days * 86400000).toLocaleString('sv-SE', { timeZone: 'Pacific/Auckland' }).slice(0, 19)
    await request(businessId, `/job/${jobUuid}.json`, { method: 'POST', body: { queue_uuid: qu.uuid, queue_expiry_date: expiry } })
    return { ok: true, queue: qu.name, expires: expiry }
  }

  /** A copy of a message on the job diary, for sends ServiceM8 could not make itself. */
  async function diaryCopy(businessId, jobUuid, text) {
    if (!UUID_RE.test(String(jobUuid || ''))) return false
    return request(businessId, '/note.json', { method: 'POST', body: { related_object: 'job', related_object_uuid: jobUuid, note: String(text).slice(0, 4000) } }).then(() => true).catch(() => false)
  }

  /**
   * Try one email through ServiceM8 with the current connection, to the business's own address, and
   * (optionally) produce a quote PDF for a job. Records the result so capabilities() can rely on it.
   */
  async function probeEmail(businessId, { to, jobUuid = null }) {
    if (!to || !EMAIL_RE.test(to)) throw Object.assign(new Error('Test address is missing or invalid'), { code: 'BAD_RECIPIENT' })
    const out = { email: null, pdf: null }
    try {
      const { data } = await request(businessId, '/platform_service_email', { method: 'POST', base: PLATFORM, body: { to, subject: 'TurnKey test: sending through ServiceM8', textBody: 'Test from TurnKey (Radar) checking it can send email through ServiceM8. No action needed.', htmlBody: '<p>Test from TurnKey (Radar) checking it can send email through ServiceM8. No action needed.</p>' } })
      out.email = { ok: true, messageId: data?.messageID || null }
    } catch (e) { out.email = { ok: false, status: e.status || null, error: String(e.message).slice(0, 300) } }
    if (jobUuid && UUID_RE.test(jobUuid)) {
      try { const { bytes } = await request(businessId, '/platform_produce_document', { method: 'POST', base: PLATFORM, raw: true, body: { objectType: 'Job', objectUUID: jobUuid, templateType: 'Quote', outputFormat: 'pdf' } }); out.pdf = { ok: !!bytes?.byteLength, bytes: bytes?.byteLength || 0 } }
      catch (e) { out.pdf = { ok: false, status: e.status || null, error: String(e.message).slice(0, 300) } }
    }
    if (db) {
      const biz = await unwrap(db.from('businesses').select('pricing_config').eq('id', businessId).maybeSingle()).catch(() => null)
      const pc = biz?.pricing_config || {}
      const stamp = new Date(now()).toISOString()
      await db.from('businesses').update({ pricing_config: { ...pc, servicem8Messaging: { ...(pc.servicem8Messaging || {}), lastProbe: { at: stamp, ...out }, apiKeyEmailVerifiedAt: out.email.ok ? stamp : null } } }).eq('id', businessId)
    }
    return out
  }

  return { capabilities, probeEmail, queueForFollowUp, markQuoteSent, quoteFields, sendEmail, sendSms, sendQuote, quotePdf, quoteDocument, quoteDocuments, diaryCopy }
}

/**
 * The customer-email sender every Duet path uses: ServiceM8 when it can send,
 * otherwise the Gmail sender with a copy of the email on the ServiceM8 job.
 * Same call shape as outbound.send.
 */
export function createEmailRouter({ messaging, outbound }) {
  async function send(m) {
    const caps = messaging ? await messaging.capabilities(m.businessId) : { email: false }
    if (caps.email) return messaging.sendEmail(m.businessId, m)
    if (!outbound) throw Object.assign(new Error(caps.reason || 'No way to send email'), { code: 'EMAIL_NOT_CONNECTED' })
    // Workaround while ServiceM8 refuses API sends: reply to the customer's ServiceM8-forwarded email.
    // ServiceM8's Two Way Email then puts the reply on the job diary and sends it to the customer from ServiceM8.
    if (m.jobUuid && outbound.findServiceM8Relay) {
      const relay = await outbound.findServiceM8Relay(m.businessId, { customerEmail: m.to, jobNumber: m.jobNumber || null }).catch(() => null)
      if (relay) {
        const subject = /^re:/i.test(relay.subject || '') ? relay.subject : `Re: ${relay.subject || m.subject}`
        const r = await outbound.send({ ...m, subject, relayTo: relay.address, threadId: relay.threadId, inReplyTo: relay.messageId, references: relay.references })
        return { ...r, via: 'servicem8_relay', relay: relay.address, servicem8Reason: caps.reason || null }
      }
    }
    const r = await outbound.send(m)
    let diary = false
    if (m.jobUuid && messaging && !r.duplicate) diary = await messaging.diaryCopy(m.businessId, m.jobUuid, `Emailed ${m.to} from Gmail (ServiceM8 cannot send for TurnKey yet: ${caps.reason || 'not connected'}).\nSubject: ${m.subject}\n\n${m.bodyText}`)
    return { ...r, via: 'gmail', diaryCopy: diary, servicem8Reason: caps.reason || null }
  }
  return { send, sender: outbound?.sender, capabilities: (b) => (messaging ? messaging.capabilities(b) : { email: false }) }
}
