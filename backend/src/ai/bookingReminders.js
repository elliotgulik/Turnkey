// Radar's own pre-booking reminder text, so no booking depends on someone adding ServiceM8's "Booking Reminder"
// badge to the job (Elliot, 22 Dec 2026). Same wording and timing as ServiceM8's automation: a text about 20 hours
// before the booking starts. A job that does carry the badge is left to ServiceM8, so nobody gets two.
// Runs on the server: no laptop, no Claude session.

import { sm8Wall, fromWall } from './quoteFollowUps.js'

export const REMINDER_BADGE = /booking reminder/i
const HOUR = 3600000
const first = (s) => String(s || '').trim().split(/\s+/)[0] || 'there'

/** "18/12/2026 at 3:00 PM", as ServiceM8 writes it. */
export function whenText(startWall) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(startWall || ''))
  if (!m) return null
  const h = Number(m[4])
  return `${m[3]}/${m[2]}/${m[1]} at ${h % 12 || 12}:${m[5]} ${h < 12 ? 'AM' : 'PM'}`
}

/** The reminder, word for word what ServiceM8's automation sends. */
export function reminderText({ firstName, address, startWall }) {
  return [
    `Hi ${first(firstName)}, a reminder your Nova Exterior booking at ${String(address || '').replace(/\s*\n\s*/g, ', ').trim()} is on ${whenText(startWall)}.`,
    'Before we arrive, please:\n- Move everything away from the edges of the house and any surfaces we are cleaning\n- Close all windows and doors',
    'On tank water and getting a roof treatment? Please disconnect your tank downpipes before we arrive and keep them disconnected until at least 40mm of rain has fallen, then reconnect them.',
    'Questions? Text or call 020 418 35119.',
    'Thanks,\nThe Nova Exterior team',
  ].join('\n\n')
}

export const normaliseMobile = (s) => { const d = String(s || '').replace(/[^\d+]/g, ''); if (/^\+?64\d{8,10}$/.test(d)) return d.startsWith('+') ? d : `+${d}`; if (/^02\d{7,9}$/.test(d)) return `+64${d.slice(1)}`; return null }

/**
 * @param {object} d
 * @param {(businessId:string, path:string) => Promise<object[]>} d.readList ServiceM8 list reader
 * @param {(businessId:string, m:object) => Promise<object>} d.sendSms
 * @param {{send:Function}} [d.email] used when the customer has no mobile or ServiceM8 refuses the text
 * @param {(p:object) => Promise<{action:string}>} d.gate
 */
export function createBookingReminders({ db, readList, sendSms, email = null, gate, log, settings = async () => ({}), now = () => Date.now(), leadHours = 20, sendHours = [8, 20], minNoticeHours = 2 }) {
  const enc = encodeURIComponent
  const key = (a) => `booking_reminder:${a.job_uuid}:${String(a.start_date).slice(0, 16)}`

  async function scan(businessId, { dryRun = false } = {}) {
    const cfg = (await settings(businessId).catch(() => ({}))) || {}
    if (cfg.enabled === false) return { checked: 0, results: [], off: true }
    const t = now()
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Pacific/Auckland', hour: '2-digit', hourCycle: 'h23' }).format(new Date(t)))
    if (hour < sendHours[0] || hour >= sendHours[1]) return { checked: 0, results: [], quietHours: true }
    // Bookings starting within the lead time. Overnight catch-up: anything the quiet hours skipped is sent at 8am.
    const from = sm8Wall(t + minNoticeHours * HOUR), to = sm8Wall(t + leadHours * HOUR)
    // ServiceM8 rejects date-range filters on bookings (400, seen live 22 Dec 2026): read scheduled bookings and cut here.
    const acts = ((await readList(businessId, `/jobactivity.json?$filter=${enc('activity_was_scheduled eq 1')}`)) || []).filter((a) => String(a.active) !== '0' && String(a.start_date || '') >= from && String(a.start_date || '') <= to)
    // One reminder per job and start time, however many crew are on it.
    const byJob = new Map()
    for (const a of acts.sort((x, y) => String(x.start_date).localeCompare(String(y.start_date)))) if (a.job_uuid && !byJob.has(a.job_uuid)) byJob.set(a.job_uuid, a)
    if (!byJob.size) return { checked: 0, results: [] }
    const done = await db.from('ai_activity_log').select('detail,outcome').eq('business_id', businessId).eq('stage', 'booking_reminder').gte('created_at', new Date(t - 3 * 24 * HOUR).toISOString()).limit(1000)
    if (done.error) throw done.error
    // A "no contact" row is a flag for staff, not a claim: once a number is added the reminder still goes.
    const sent = new Set((done.data || []).filter((r) => !r.detail?.noContact).map((r) => r.detail?.key).filter(Boolean))
    const flagged = new Set((done.data || []).filter((r) => r.detail?.noContact).map((r) => r.detail?.key).filter(Boolean))
    const badges = (await readList(businessId, '/badge.json').catch(() => [])) || []
    const reminderBadges = new Set(badges.filter((b) => REMINDER_BADGE.test(b.name || '')).map((b) => b.uuid))
    const results = []
    for (const a of byJob.values()) {
      const r = { job: a.job_uuid, start: a.start_date }
      results.push(r)
      if (sent.has(key(a))) { r.outcome = 'done'; continue }
      const job = ((await readList(businessId, `/job.json?$filter=${enc(`uuid eq '${a.job_uuid}'`)}`).catch(() => [])) || [])[0]
      if (!job || String(job.active) === '0') { r.outcome = 'job_inactive'; continue }
      r.jobNumber = job.generated_job_id
      if (job.status !== 'Work Order') { r.outcome = `status_${String(job.status || 'unknown').toLowerCase().replace(/\s+/g, '_')}`; continue }
      let onJob = []
      try { onJob = JSON.parse(job.badges || '[]') } catch { onJob = [] }
      if (onJob.some((b) => reminderBadges.has(b))) { r.outcome = 'servicem8_automation'; continue }
      const contacts = (await readList(businessId, `/jobcontact.json?$filter=${enc(`job_uuid eq '${a.job_uuid}' and active eq 1`)}`).catch(() => [])) || []
      let c = contacts.find((x) => /job/i.test(x.type || '') && (x.mobile || x.phone || x.email)) || contacts.find((x) => x.mobile || x.phone || x.email) || null
      // A job with an empty contact card (a repeat booking typed in by hand, #774 on 22 Dec 2026): use the client's
      // card, then the number or email staff wrote in the job description.
      if (!c && job.company_uuid) {
        const cc = (await readList(businessId, `/companycontact.json?$filter=${enc(`company_uuid eq '${job.company_uuid}'`)}`).catch(() => [])) || []
        c = cc.find((x) => String(x.active) !== '0' && (x.mobile || x.phone || x.email)) || null
      }
      if (!c) {
        const text = String(job.job_description || '')
        const m = text.match(/(?:\+?64|0)\s?2\d(?:[\s-]?\d){6,8}/), em = text.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/)
        if (m || em) c = { first: job.company_name, mobile: m ? m[0] : '', email: em ? em[0] : '' }
      }
      const mobile = normaliseMobile(c?.mobile) || normaliseMobile(c?.phone)
      if (!mobile && !c?.email) { r.outcome = 'no_contact'; if (!dryRun && !flagged.has(key(a))) await log(businessId, { automation: 'auto_booking', stage: 'booking_reminder', outcome: 'escalated', summary: `No mobile or email on job #${job.generated_job_id}: booking reminder not sent`, detail: { key: key(a), jobUuid: a.job_uuid, noContact: true } }).catch(() => {}); continue }
      const message = reminderText({ firstName: c.first || job.company_name, address: job.job_address, startWall: a.start_date })
      r.to = mobile || c.email; r.message = message
      if (dryRun) { r.outcome = 'would_send'; continue }
      const d = await gate({ businessId, step: 'booking_reminder', confidence: 0.99, escalations: [], kind: 'sms' })
      if (d.action !== 'execute') { r.outcome = d.action; continue }
      // Claim before sending, so a second worker (or the next pass) never texts twice.
      await log(businessId, { automation: 'auto_booking', stage: 'booking_reminder', outcome: 'info', summary: `Booking reminder for #${job.generated_job_id} ${c.first || job.company_name || ''}: sending`.trim(), detail: { key: key(a), jobUuid: a.job_uuid, claim: true } })
      const who = `#${job.generated_job_id} ${c.first || job.company_name || ''}`.trim()
      try {
        let via = null
        if (mobile) { try { await sendSms(businessId, { to: mobile, message, jobUuid: a.job_uuid, kind: 'booking_reminder', idempotencyKey: key(a) }); via = 'text' } catch (e) { if (!c.email || !email) throw e; r.smsError = String(e.message).slice(0, 160) } }
        if (!via) { await email.send({ businessId, kind: 'booking_reminder', to: c.email, subject: `Reminder: your Nova Exterior booking on ${whenText(a.start_date)}`, bodyText: message, jobUuid: a.job_uuid, jobNumber: job.generated_job_id, idempotencyKey: key(a) }); via = 'email' }
        r.outcome = 'sent'; r.via = via
        await log(businessId, { automation: 'auto_booking', stage: 'booking_reminder_sent', outcome: 'success', summary: `Booking reminder sent by ${via} · ${who} · ${whenText(a.start_date)}`, detail: { key: key(a), jobUuid: a.job_uuid, via, quiet: true, smsError: r.smsError || null } }).catch(() => {})
      } catch (e) {
        r.outcome = 'error'; r.error = String(e.message).slice(0, 200)
        await log(businessId, { automation: 'auto_booking', stage: 'booking_reminder_failed', outcome: 'failed', summary: `Booking reminder for ${who} was not sent: ${r.error}`, detail: { key: key(a), jobUuid: a.job_uuid } }).catch(() => {})
      }
    }
    return { checked: byJob.size, results }
  }
  return { scan }
}
