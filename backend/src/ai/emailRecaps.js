// A notification for every customer email that goes out through ServiceM8
// (Radar's or a person's): who it went to, what the customer last asked on that
// job, and what was sent. Reads ServiceM8's job email history; sends nothing to
// customers. Each email is announced once (ai_activity_log stage email_recap).

import { freshText, emailType } from './activityFeed.js'

const MIN = 60000
/** Sends that are summarised once a night instead of announced one by one (Elliot, 22 Dec 2026). */
export const QUIET_KINDS = Object.freeze(['followup', 'review'])
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }
const lines = (xs, n) => clip(xs.filter(Boolean).map((x) => clip(x, n)).join('  '), n * 2).split('  ').join('\n')
const money = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? `$${Math.round(n).toLocaleString('en-NZ')}` : null }

/** Plain text of an email body: HTML line breaks and entities decoded, quoted history and headers cut. */
export function cleanText(text) {
  let t = String(text || '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div)>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"')
  t = freshText(t)
  // Quoted-reply headers that arrive on one line ("4/01/2027 On Sun, 20 Dec 2026, 8:16 pm NZ Nova Exterior <…").
  const q = t.search(/\bOn (Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? .{0,80}(wrote|<)/i)
  if (q >= 0) t = t.slice(0, q)
  const q2 = t.search(/\bOn \d{1,2} \w{3,9} \d{4},? at .{0,60}(wrote|Nova Exter)/i)
  if (q2 >= 0) t = t.slice(0, q2)
  return t
}

// Drop greeting and sign-off so the recap shows the substance.
export function gist(text, n = 160) {
  let lines = cleanText(text).split(/\n+/).map((l) => l.trim()).filter(Boolean)
  const cut = lines.findIndex((l) => /^(cheers|thanks|thank you|kind regards|regards|many thanks|ngā mihi|all the best)[,!.]?$/i.test(l))
  if (cut > 0) lines = lines.slice(0, cut)
  lines = lines.filter((l) => !/^(hi|hey|hello|dear|kia ora)\b[^.!?]{0,40}[,!]?$/i.test(l))
  let out = lines.join(' ')
  out = out.replace(/^(hi|hey|hello|dear|kia ora)\s+[^,.!?]{1,30}[,!]\s*/i, '').replace(/\s*(cheers|kind regards|regards|thanks|thank you|all the best),?\s+[A-Z][a-z]+(\s+[A-Z][a-z]+)?\s*(nova exterior.*)?$/i, '')
  return clip(out, n)
}

/** First sentence or so: the point of a message in a few words. */
export function firstPoint(text, n = 90) {
  const g = gist(text, 400)
  const m = g.match(/^(.{12,}?[.!?])(\s|$)/)
  return clip(m ? m[1] : g, n)
}

/** Services named on a ServiceM8 job description, one per line. */
export function servicesOf(job = {}) {
  return String(job.description || '').split(/\n+/).map((l) => l.trim()).filter((l) => l && !/^quote\b|^q-|^\d+$/i.test(l)).slice(0, 5)
}

/**
 * The notification for one outbound email. `summary` (optional) is Claude's {they, we}.
 * Short title with the facts that matter; one or two short lines underneath.
 */
export function recapFor(out, asked, job = {}, summary = null) {
  const who = job.customer || out.to_email || 'customer'
  const ref = `${who}${job.number ? ` #${job.number}` : ''}`
  const kind = emailType({ ...out, direction: 'outbound' })
  const price = money(job.total)
  const services = servicesOf(job)
  const subject = String(out.subject || '')
  if (kind === 'quote') {
    return { kind, title: clip(`Quote sent · ${price || 'price on PDF'} · ${ref}`, 90), message: lines([services.join(', ') || 'Services on the quote', job.address], 150) }
  }
  if (kind === 'followup') {
    return { kind, who: ref, title: clip(`Follow-up sent · ${ref}`, 90), message: clip(`Check-in on the ${price ? `${price} ` : ''}quote${services.length ? ` (${services.join(', ')})` : ''}. No reply from them yet.`, 300) }
  }
  if (/invoice/i.test(subject)) return { kind: 'invoice', title: clip([`Invoice sent`, price, ref].filter(Boolean).join(' · '), 90), message: clip(services.join(', ') || gist(out.message_text, 120), 200) }
  if (/how did we do|review/i.test(subject)) return { kind: 'review', who: ref, title: clip(`Review request sent · ${ref}`, 90), message: 'Asked for a Google review.' }
  const they = summary?.they || (asked ? firstPoint(asked.message_text || asked.subject) : null)
  const we = summary?.we || firstPoint(out.message_text || out.subject, 110)
  const title = clip(`${asked ? 'Replied' : 'Email sent'} · ${ref}`, 90)
  return { kind, title, message: lines([they ? `They: ${they}` : null, `We: ${we}`], 150) }
}

/**
 * @param {object} d
 * @param {(businessId:string, path:string) => Promise<object[]>} d.readList ServiceM8 list reader
 * @param {(db:object, n:object) => Promise<object>} d.notify sendNotification
 */
export function createEmailRecaps({ db, readList, notify, log, summarise = null, now = () => Date.now(), windowMin = 120 }) {
  const wall = (ms) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Pacific/Auckland', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value])); return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}` }
  const list = (businessId, direction) => readList(businessId, '/email.json?$filter=' + encodeURIComponent(`direction eq ${direction} and related_object eq job`) + '&limit=500&cursor=-1').then((r) => r || [])

  async function scan(businessId, { dryRun = false } = {}) {
    const since = wall(now() - windowMin * MIN)
    const out = (await list(businessId, 'outbound')).filter((e) => e.uuid && e.related_object_uuid && String(e.timestamp || '') >= since)
    if (!out.length) return { seen: 0, sent: [] }
    const doneRows = await db.from('ai_activity_log').select('detail').eq('business_id', businessId).eq('stage', 'email_recap').gte('created_at', new Date(now() - (windowMin + 60) * MIN).toISOString()).limit(1000)
    if (doneRows.error) throw doneRows.error
    const done = new Set((doneRows.data || []).map((r) => r.detail?.emailUuid).filter(Boolean))
    const fresh = out.filter((e) => !done.has(e.uuid)).sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))
    if (!fresh.length) return { seen: out.length, sent: [] }
    const inbound = await list(businessId, 'inbound').catch(() => [])
    const jobUuids = [...new Set(fresh.map((e) => e.related_object_uuid))]
    const jobs = new Map()
    for (const uuid of jobUuids.slice(0, 30)) {
      const j = (await readList(businessId, `/job.json?$filter=${encodeURIComponent(`uuid eq '${uuid}'`)}`).catch(() => []))[0]
      if (!j) continue
      const c = j.company_uuid ? (await readList(businessId, `/company.json?$filter=${encodeURIComponent(`uuid eq '${j.company_uuid}'`)}`).catch(() => []))[0] : null
      jobs.set(uuid, { number: j.generated_job_id || null, customer: c?.name || null, total: j.total_invoice_amount || null, description: j.job_description || '', address: String(j.job_address || '').split('\n')[0] })
    }
    const sent = []
    for (const e of fresh.slice(0, 25)) {
      const asked = inbound.filter((i) => i.related_object_uuid === e.related_object_uuid && String(i.timestamp) <= String(e.timestamp)).sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))[0] || null
      // Claude boils a conversation down to a few words each way; the plain-text version is the fallback.
      const plain = emailType({ ...e, direction: 'outbound' }) === 'email' && !/invoice|how did we do|review/i.test(e.subject || '')
      const summary = plain && summarise ? await summarise({ asked: asked ? cleanText(asked.message_text || asked.subject).slice(0, 1500) : null, sent: cleanText(e.message_text || e.subject).slice(0, 1500) }).catch(() => null) : null
      const r = recapFor(e, asked, jobs.get(e.related_object_uuid) || {}, summary)
      sent.push({ emailUuid: e.uuid, ...r })
      if (dryRun) continue
      // Routine automated sends (follow-ups, review requests) get no alert of their own: the nightly summary lists them.
      const quiet = QUIET_KINDS.includes(r.kind)
      if (!quiet) await Promise.resolve(notify(db, { business_id: businessId, type: 'email_sent', title: r.title, message: r.message, url: '/index.html?open=ai&tab=activity' })).catch(() => {})
      await log(businessId, { automation: 'email_assistant', stage: 'email_recap', outcome: 'info', summary: r.title, detail: { emailUuid: e.uuid, jobUuid: e.related_object_uuid, kind: r.kind, quiet, who: r.who || null } }).catch(() => {})
    }
    return { seen: out.length, sent }
  }

  return { scan }
}
