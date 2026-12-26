// Replies to Radar's "what is the address?" email. Those questions go out through ServiceM8, so the answer comes
// back into ServiceM8's inbound email, not the connected mailbox, and the enquiry used to wait forever
// (four customers answered on 21–22 Dec 2026 and heard nothing).
// This reads ServiceM8's inbound email and hands the address to the waiting enquiry, which then quotes.
// 27 Dec 2026: ServiceM8's email history (/email.json) only lists email attached to a job. A lead that was asked
// for its address has no job yet, so its reply lands in the ServiceM8 Inbox (/inboxmessage.json) and was never
// seen. The scan now reads the Inbox as well.

import { freshText } from './activityFeed.js'

const wall = (ms) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Pacific/Auckland', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value])); return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}` }
/** ServiceM8 times as Auckland wall-clock strings: email history already is; the Inbox may send ISO with a zone. */
export const toWall = (ts) => { const t = String(ts || ''); return /(Z|[+-]\d\d:?\d\d)$/.test(t) && Number.isFinite(Date.parse(t)) ? wall(Date.parse(t)) : t.replace('T', ' ').slice(0, 19) }

/**
 * Inbox messages since `floor` (wall-clock string). The Inbox pages by offset and its order is not documented, so
 * this reads the first page, works out which end is newest, and reads only the recent end.
 * @param {(offset:number, limit:number) => Promise<{messages?:object[], pagination?:{total?:number, has_more?:boolean}}|object[]>} fetchPage
 */
export async function inboxSince(fetchPage, floor, { pageSize = 200, maxPages = 6 } = {}) {
  const read = async (offset) => { const d = await fetchPage(offset, pageSize); return { messages: Array.isArray(d) ? d : (d?.messages || []), total: Number(d?.pagination?.total) || null, more: Array.isArray(d) ? d.length === pageSize : !!d?.pagination?.has_more } }
  const first = await read(0)
  let all = [...first.messages]
  if (first.more && first.messages.length) {
    const a = toWall(first.messages[0].timestamp), b = toWall(first.messages.at(-1).timestamp)
    if (a < b && first.total) {
      // Oldest first: the recent messages are at the far end.
      for (let offset = Math.max(pageSize, first.total - pageSize * (maxPages - 1)); offset < first.total; offset += pageSize) all.push(...(await read(offset)).messages)
    } else {
      // Newest first (or unknown): keep going until a page is older than the window.
      let last = first
      for (let page = 1; page < maxPages && last.more && last.messages.length && toWall(last.messages.at(-1).timestamp) >= floor; page++) { last = await read(page * pageSize); all.push(...last.messages) }
    }
  }
  const seen = new Set()
  return all.filter((m) => m?.uuid && !seen.has(m.uuid) && seen.add(m.uuid) && toWall(m.timestamp) >= floor)
}

const NUMBERED = /(?:\d+[a-z]?\s*\/\s*)?\d+[a-z]?\s+[a-z][a-z' -]+/i

/** The customer's own words: HTML and the quoted original removed, signature lines dropped. */
export function replyText(text) {
  let t = String(text || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div)>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, "'")
  t = freshText(t)
  for (const re of [/\bOn (Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? .{0,80}(wrote|<)/i, /^\s*From:\s/im, /_{8,}/, /^\s*Get Outlook for /im, /^\s*Sent from my /im]) { const i = t.search(re); if (i >= 0) t = t.slice(0, i) }
  return t.split(/\n+/).map((l) => l.trim()).filter((l) => l && !/^(hi|hello|hey|kia ora|kīa ora)\b[^,]{0,20},?$/i.test(l) && !/^(cheers|thanks|thank you|kind regards|best regards|regards|ngā mihi|nga mihi)[,!.]?$/i.test(l)).join('\n').trim()
}

/**
 * The address a reply gives, given the one on file. A numbered street replaces it; a bare suburb is added to it;
 * "that's right" keeps it. Null when the reply says nothing usable.
 */
export function addressFromReply(text, existing = '') {
  const said = replyText(text)
  if (!said) return null
  const have = String(existing || '').trim()
  const line = said.split('\n').find((l) => NUMBERED.test(l))
  if (line) {
    const m = line.match(new RegExp(`${NUMBERED.source}.*`, 'i'))
    const addr = m[0].replace(/^(\d+[a-z]?)\s+or\s+\d+\s*\/\s*\d+[a-z]?\s+/i, '$1 ').replace(/\s+and\s+(is|it'?s)\b.*$/i, '').replace(/[?.!]+$/, '').replace(/\s+/g, ' ').trim()
    return addr.length >= 6 ? addr.slice(0, 160) : null
  }
  if (have && /\b(that'?s (right|correct)|correct|yes|yep|that is (right|correct)|all good|right address)\b/i.test(said) && said.length < 200) return have
  // A short reply with no number: a suburb for the street already on file.
  const first = said.split('\n')[0]
  if (have && /\d/.test(have) && first.length <= 40 && first.split(/\s+/).length <= 3 && /^[a-z][a-z' -]+$/i.test(first) && !/\b(thanks?|will|get|back|yes|no|ok|okay|sorry|please|quote|cheers)\b/i.test(first)) return `${have}, ${first.replace(/\b[a-z]/g, (c) => c.toUpperCase())}`
  return null
}

const ACK = /^(ok(ay)?|thanks?( you)?|thank you|cheers|great|perfect|awesome|sounds good|will do|no worries|see you then|👍)[\s,.!a-z👍]*$/i
const PRE_QUOTE = ['new', 'identified', 'awaiting_info', 'assessing']

/**
 * Sweeps ServiceM8's inbound email for customer replies nobody acted on (Elliot, 22 Dec 2026: "many have been missed"):
 *  1. an address for an enquiry waiting on one goes straight to that enquiry, which then quotes;
 *  2. any other reply on an enquiry that has no quote yet is read by the enquiry like a normal customer email;
 *  3. a customer email still without a reply after `unansweredAfterHours` raises one notification, so it is seen.
 * Replies on quoted or booked jobs stay with the quote-reply scan.
 * @param {object} d
 * @param {(businessId:string, path:string) => Promise<object[]>} d.readList ServiceM8 list reader
 * @param {(businessId:string, offset:number, limit:number) => Promise<object>} [d.readInbox] one page of the ServiceM8 Inbox
 * @param {{onStructuredAnswers:Function, onInboundEmail:Function}} d.engine
 * @param {(db:object, n:object) => Promise<object>} [d.notify]
 */
export function createInfoReplies({ db, readList, readInbox = null, engine, log, notify = null, now = () => Date.now(), lookbackDays = 3, unansweredAfterHours = 3 }) {
  const list = (businessId, direction) => readList(businessId, '/email.json?$filter=' + encodeURIComponent(`direction eq ${direction}`) + '&limit=500&cursor=-1').then((r) => r || [])
  const lower = (s) => String(s || '').trim().toLowerCase()

  async function scan(businessId, { dryRun = false, days = null } = {}) {
    // A dry run may look further back, to check what a longer window would have found.
    const back = dryRun && Number(days) > 0 ? Math.min(14, Number(days)) : lookbackDays
    const floor = wall(now() - back * 86400000)
    const usable = (e) => e.uuid && e.from_email && String(e.timestamp || '') >= floor && !/no-?reply|mailer-daemon|postmaster/i.test(e.from_email)
    const inbound = (await list(businessId, 'inbound')).filter(usable)
    const sources = { jobEmail: inbound.length, inbox: readInbox ? 0 : 'not read' }
    if (readInbox) {
      // Replies with no job behind them. A failure here must not stop the job-email replies being read.
      try {
        const have = new Set(inbound.map((e) => e.uuid))
        const msgs = (await inboxSince((offset, limit) => readInbox(businessId, offset, limit), floor))
          .filter((m) => !m.message_type || m.message_type === 'email')
          .map((m) => ({ uuid: m.uuid, from_email: m.from_email, timestamp: toWall(m.timestamp), subject: m.subject || '', message_text: m.message_text || m.message_html || '', inbox: true }))
          .filter((m) => usable(m) && !have.has(m.uuid))
        inbound.push(...msgs)
        sources.inbox = msgs.length
      } catch (e) { sources.inbox = `failed: ${String(e.code || e.message || e).slice(0, 120)}` }
    }
    if (!inbound.length) return { seen: 0, answered: [], read: [], unanswered: [], sources }
    const rows = await db.from('ai_journeys').select('id,email_address,data,state').eq('business_id', businessId).in('state', PRE_QUOTE).limit(300)
    if (rows.error) throw rows.error
    const answered = [], read = []
    const enquirers = new Set((rows.data || []).map((x) => x.email_address).filter(Boolean))
    for (const j of (rows.data || []).filter((x) => x.email_address)) {
      const asked = (j.data?.questions?.asked || []).filter((a) => a.key === 'property_address').map((a) => a.at).filter(Boolean).sort().at(-1) || null
      const mine = inbound.filter((e) => lower(e.from_email) === j.email_address && !j.data?.steps?.[`inbound:${e.uuid}`]).sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
      if (!mine.length) continue
      // 1. The address they were asked for.
      if (j.state === 'awaiting_info' && asked) {
        const since = wall(Date.parse(asked))
        let address = null
        for (const e of mine.filter((x) => String(x.timestamp) >= since)) { address = addressFromReply(e.message_text || '', j.data?.facts?.property_address || ''); if (address) break }
        if (address) {
          answered.push({ journeyId: j.id, address })
          if (!dryRun) {
            await engine.onStructuredAnswers(j.id, { purpose: 'info', answers: { property_address: address } })
            await log(businessId, { automation: 'quote_generation', stage: 'address_reply', outcome: 'success', journey_id: j.id, summary: `Customer replied with the address: ${address}` }).catch(() => {})
          }
          continue
        }
      }
      // 2. Anything else they wrote since the enquiry opened: read it as a customer email (once per email).
      const e = mine[0]
      const text = replyText(e.message_text || '')
      if (!text || ACK.test(text.replace(/\s+/g, ' '))) continue
      read.push({ journeyId: j.id, emailUuid: e.uuid })
      if (dryRun) continue
      await engine.onInboundEmail(businessId, { id: e.uuid, thread_id: null, direction: 'received', from_address: e.from_email, subject: e.subject || '', body_text: text, snippet: text.slice(0, 200), sent_at: new Date(now()).toISOString() })
        .catch((err) => log(businessId, { automation: 'email_assistant', stage: 'journey_error', outcome: 'failed', journey_id: j.id, summary: `Could not read the customer reply: ${err.code || err.message}` }).catch(() => {}))
    }
    // 3. Still unanswered after a few hours: tell the owner, once per email.
    const unanswered = []
    if (notify) {
      const cutoff = wall(now() - unansweredAfterHours * 3600000)
      const out = await list(businessId, 'outbound').catch(() => null)
      if (out) {
        const lastOut = new Map()
        for (const o of out) { const k = lower(o.to_email || o.to); if (k && String(o.timestamp || '') > (lastOut.get(k) || '')) lastOut.set(k, String(o.timestamp)) }
        const latest = new Map()
        // Inbox mail counts here only when it is from someone with an open enquiry (the Inbox also holds supplier and system mail).
        for (const e of inbound.filter((x) => !x.inbox || enquirers.has(lower(x.from_email)))) { const k = lower(e.from_email); if (!latest.has(k) || String(e.timestamp) > String(latest.get(k).timestamp)) latest.set(k, e) }
        const waiting = [...latest.values()].filter((e) => String(e.timestamp) <= cutoff && !((lastOut.get(lower(e.from_email)) || '') > String(e.timestamp))).filter((e) => { const t = replyText(e.message_text || '').replace(/\s+/g, ' '); return t && !ACK.test(t) })
        if (waiting.length) {
          const seen = await db.from('ai_activity_log').select('detail').eq('business_id', businessId).eq('stage', 'unanswered_reply').gte('created_at', new Date(now() - (lookbackDays + 1) * 86400000).toISOString()).limit(1000)
          if (seen.error) throw seen.error
          const told = new Set((seen.data || []).map((r) => r.detail?.emailUuid).filter(Boolean))
          for (const e of waiting.filter((x) => !told.has(x.uuid)).slice(0, 5)) {
            const said = replyText(e.message_text || '').replace(/\s+/g, ' ')
            const title = `No reply yet · ${e.from_email}`.slice(0, 90)
            unanswered.push({ emailUuid: e.uuid, from: e.from_email })
            if (dryRun) continue
            await log(businessId, { automation: 'email_assistant', stage: 'unanswered_reply', outcome: 'escalated', summary: title, detail: { emailUuid: e.uuid, jobUuid: e.related_object === 'job' ? e.related_object_uuid : null } })
            await Promise.resolve(notify(db, { business_id: businessId, type: 'general', title, message: `They wrote: ${said.slice(0, 160)}`, url: '/index.html?open=ai&tab=activity' })).catch(() => {})
          }
        }
      }
    }
    return { seen: inbound.length, answered, read, unanswered, sources }
  }
  return { scan }
}
