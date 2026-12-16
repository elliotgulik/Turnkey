// Server-side customer email for Duet AI. Same Gmail account and send guard
// as TurnKey's automatic follow-ups: a permanent conversation_drafts row keyed
// by the idempotency key means a retried or duplicated send is a no-op and a
// crashed send stays "unknown" rather than going out twice.
import * as SM from '../salesTransfer.js'

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }

export function createOutbound({ db, getValidAccessToken, gmail, now = () => Date.now() }) {
  /** Which connected Gmail account sends for this business. */
  async function sender(businessId) {
    const [g, biz] = await Promise.all([
      unwrap(db.from('ai_global_controls').select('sender_user_id').eq('business_id', businessId).maybeSingle()),
      unwrap(db.from('businesses').select('pricing_config').eq('id', businessId).maybeSingle()),
    ])
    const candidates = [g?.sender_user_id, biz?.pricing_config?.followups?.senderUserId].filter(Boolean)
    if (!candidates.length) {
      const accts = await unwrap(db.from('email_accounts').select('user_id').eq('business_id', businessId).eq('provider', 'gmail').neq('status', 'needs_reconnect').limit(1))
      if (accts[0]) candidates.push(accts[0].user_id)
    }
    for (const userId of candidates) {
      const auth = await getValidAccessToken(businessId, userId, 'gmail')
      if (auth) return { userId, auth }
    }
    throw Object.assign(new Error('No connected Gmail account can send for this business'), { code: 'EMAIL_NOT_CONNECTED' })
  }

  /**
   * @param {{businessId:string, journeyId?:string, customerId?:string|null, kind:string, to:string, subject:string, bodyText:string, threadId?:string|null, idempotencyKey:string}} m
   * @returns {Promise<{id:string, threadId:string|null, duplicate?:boolean}>}
   */
  async function send(m) {
    if (!m.to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m.to)) throw Object.assign(new Error('Recipient address is missing or invalid'), { code: 'BAD_RECIPIENT', permanent: true })
    if (!m.bodyText?.trim()) throw Object.assign(new Error('Empty email body'), { code: 'EMPTY_BODY', permanent: true })
    const { userId, auth } = await sender(m.businessId)
    const draftId = SM.stableUuid('duet-ai-email', m.businessId, m.idempotencyKey)
    const payload = { to: m.to, subject: m.subject, bodyText: m.bodyText, threadId: m.threadId || null, kind: m.kind, journeyId: m.journeyId || null, duetAi: true }
    await unwrap(db.from('conversation_drafts').upsert({ id: draftId, business_id: m.businessId, user_id: userId, payload, status: 'draft' }, { onConflict: 'id', ignoreDuplicates: true }))
    const claimed = await unwrap(db.from('conversation_drafts').update({ status: 'sending', updated_at: new Date(now()).toISOString() }).eq('id', draftId).eq('business_id', m.businessId).eq('status', 'draft').select('id'))
    if (!claimed.length) {
      const row = await unwrap(db.from('conversation_drafts').select('status,sent_message_id,payload').eq('id', draftId).eq('business_id', m.businessId).maybeSingle())
      if (row?.status === 'sent') return { id: row.sent_message_id, threadId: row.payload?.threadId || m.threadId || null, duplicate: true }
      throw Object.assign(new Error('An earlier attempt to send this email has an unknown result; not resending'), { code: 'SEND_STATE_UNKNOWN' })
    }
    const bodyHtml = '<div style="white-space:pre-wrap;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;line-height:1.5">' + esc(m.bodyText) + '</div>'
    let sent
    try {
      // relayTo: the ServiceM8 Two Way Email address a reply goes to (the customer is m.to); headers keep it in ServiceM8's thread.
      sent = await gmail.sendMessage(auth.accessToken, { from: auth.account.email_address, to: m.relayTo || m.to, subject: m.subject, bodyText: m.bodyText, bodyHtml, threadId: m.threadId || undefined, inReplyTo: m.inReplyTo || undefined, references: m.references || undefined, ...(m.files?.length ? { attachments: m.files } : {}) })
      if (!sent?.id) throw Object.assign(new Error('Missing delivery confirmation'), { code: 'SEND_UNKNOWN' })
    } catch (e) {
      await unwrap(db.from('conversation_drafts').update({ status: e.code === 'SEND_REJECTED' ? 'draft' : 'unknown' }).eq('id', draftId).eq('business_id', m.businessId))
      throw Object.assign(new Error(e.code === 'SEND_REJECTED' ? 'Gmail rejected the message; it will be retried' : 'Email delivery result is unknown; a person should check Gmail Sent'), { code: e.code || 'SEND_FAILED' })
    }
    await unwrap(db.from('conversation_drafts').update({ status: 'sent', sent_message_id: sent.id }).eq('id', draftId).eq('business_id', m.businessId))
    await unwrap(db.from('emails').upsert({
      business_id: m.businessId, account_id: auth.account.id, customer_id: m.customerId || null, provider_message_id: sent.id, thread_id: sent.threadId || m.threadId || null,
      direction: 'sent', from_address: auth.account.email_address, to_addresses: m.to, subject: m.subject, body_text: m.bodyText, body_html: bodyHtml,
      snippet: m.bodyText.slice(0, 140), sent_at: new Date(now()).toISOString(),
    }, { onConflict: 'account_id,provider_message_id' }))
    if (m.customerId) await db.from('activity_log').insert({ business_id: m.businessId, customer_id: m.customerId, type: 'email_sent', summary: `Duet AI sent: ${m.subject}`.slice(0, 200) })
    return { id: sent.id, threadId: sent.threadId || m.threadId || null }
  }

  /**
   * ServiceM8 Two Way Email: customer replies to ServiceM8 email reach this inbox from
   * messaging-service@post.servicem8.com, and a reply to that forwarded email is added to the
   * job diary and sent on to the customer by ServiceM8. Finds the newest such email for a customer.
   */
  async function findServiceM8Relay(businessId, { customerEmail, jobNumber = null, days = 60 }) {
    if (!gmail.searchMessageIds || !customerEmail) return null
    const { auth } = await sender(businessId)
    const ids = await gmail.searchMessageIds(auth.accessToken, `from:messaging-service@post.servicem8.com newer_than:${days}d "${String(customerEmail).replace(/"/g, '')}"`, 10)
    // Newest first; prefer the email about this job number when the customer has several jobs.
    let fallback = null
    for (const id of ids) {
      const msg = await gmail.getMessage(auth.accessToken, id)
      const from = String(msg.from || '')
      if (!/@post\.servicem8\.com/i.test(from) || !from.toLowerCase().includes(String(customerEmail).toLowerCase())) continue
      const raw = String(msg.replyTo || '') || from
      const addr = raw.match(/<([^>]+)>/)?.[1] || raw.trim()
      if (!/@post\.servicem8\.com$/i.test(addr)) continue
      const relay = { address: addr, threadId: msg.threadId, messageId: msg.messageId, references: [msg.references, msg.messageId].filter(Boolean).join(' '), subject: msg.subject }
      if (!jobNumber || new RegExp(`#${jobNumber}\\b`).test(`${msg.subject || ''} ${msg.bodyText || ''}`)) return relay
      fallback ||= relay
    }
    return fallback
  }

  return { send, sender, findServiceM8Relay }
}
