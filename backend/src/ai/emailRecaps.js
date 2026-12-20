// A notification for every customer email that goes out through ServiceM8
// (Radar's or a person's): who it went to, what the customer last asked on that
// job, and what was sent. Reads ServiceM8's job email history; sends nothing to
// customers. Each email is announced once (ai_activity_log stage email_recap).

import { freshText, emailType } from './activityFeed.js'

const MIN = 60000
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }
// Drop greeting and sign-off so the recap shows the substance.
export function gist(text, n = 160) {
  let lines = freshText(text).split(/\n+/).map((l) => l.trim()).filter(Boolean)
  // Everything from the sign-off down is the signature.
  const cut = lines.findIndex((l) => /^(cheers|thanks|thank you|kind regards|regards|many thanks|ngā mihi)[,!.]?$/i.test(l))
  if (cut > 0) lines = lines.slice(0, cut)
  lines = lines.filter((l) => !/^(hi|hey|hello|dear|kia ora)\b[^.!?]{0,40}[,!]?$/i.test(l))
  return clip(lines.join(' '), n)
}

/** Build the notification for one outbound email, given the customer's last message on the job. */
export function recapFor(out, asked, job = {}) {
  const who = job.customer || out.to_email || 'customer'
  const kind = emailType({ ...out, direction: 'outbound' })
  const label = kind === 'quote' ? 'Quote sent' : kind === 'followup' ? 'Follow-up sent' : 'Email sent'
  const title = `${label}: ${who}${job.number ? ` #${job.number}` : ''}`
  const askedText = asked ? `They asked: “${gist(asked.message_text || asked.subject, 140)}”` : 'No message from them on this job yet'
  const sentText = `We sent: “${gist(out.message_text || out.subject, 180)}”`
  return { title: clip(title, 90), message: clip(`${askedText}\n${sentText}`, 420), kind }
}

/**
 * @param {object} d
 * @param {(businessId:string, path:string) => Promise<object[]>} d.readList ServiceM8 list reader
 * @param {(db:object, n:object) => Promise<object>} d.notify sendNotification
 */
export function createEmailRecaps({ db, readList, notify, log, now = () => Date.now(), windowMin = 120 }) {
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
      jobs.set(uuid, { number: j.generated_job_id || null, customer: c?.name || null })
    }
    const sent = []
    for (const e of fresh.slice(0, 25)) {
      const asked = inbound.filter((i) => i.related_object_uuid === e.related_object_uuid && String(i.timestamp) <= String(e.timestamp)).sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))[0] || null
      const r = recapFor(e, asked, jobs.get(e.related_object_uuid) || {})
      sent.push({ emailUuid: e.uuid, ...r })
      if (dryRun) continue
      await Promise.resolve(notify(db, { business_id: businessId, type: 'email_sent', title: r.title, message: r.message, url: '/index.html?open=ai&tab=activity' })).catch(() => {})
      await log(businessId, { automation: 'email_assistant', stage: 'email_recap', outcome: 'info', summary: r.title, detail: { emailUuid: e.uuid, jobUuid: e.related_object_uuid } }).catch(() => {})
    }
    return { seen: out.length, sent }
  }

  return { scan }
}
