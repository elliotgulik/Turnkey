// One notification each evening listing every routine automated send of the day: quote follow-ups, review
// requests and booking reminders. Those sends raise no alert of their own (Elliot, 22 Dec 2026).

const clip = (s, n) => { const t = String(s || '').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }
const nzParts = (ms) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Pacific/Auckland', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]))
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** Title and message for the day's rows (ai_activity_log rows, any order). */
export function summarise(rows) {
  const names = (xs) => [...new Set(xs.filter(Boolean))]
  // Rows logged before the quiet flag existed are recognised by their title.
  const kindOf = (r) => r.detail?.kind || (/^Follow-up sent/.test(r.summary || '') ? 'followup' : /^Review request sent/.test(r.summary || '') ? 'review' : null)
  const recap = rows.filter((r) => r.stage === 'email_recap')
  const who = (r) => r.detail?.who || String(r.summary || '').split(' · ').slice(1).join(' · ')
  const followUps = names(recap.filter((r) => kindOf(r) === 'followup').map(who))
  const reviews = names(recap.filter((r) => kindOf(r) === 'review').map(who))
  const reminders = names(rows.filter((r) => r.stage === 'booking_reminder_sent').map((r) => String(r.summary || '').split(' · ').slice(1).join(' · ')))
  const failed = names(rows.filter((r) => r.outcome === 'failed' && /follow|reminder/.test(r.stage || '')).map((r) => r.summary))
  const total = followUps.length + reviews.length + reminders.length
  const parts = [followUps.length && plural(followUps.length, 'follow-up'), reminders.length && plural(reminders.length, 'booking reminder'), reviews.length && plural(reviews.length, 'review request'), failed.length && `${failed.length} failed`].filter(Boolean)
  const title = total || failed.length ? `Today's automations · ${parts.join(' · ')}` : "Today's automations · nothing sent"
  const block = (label, xs) => (xs.length ? `${label}: ${clip(xs.join(', '), 260)}` : null)
  const message = [block('Follow-ups', followUps), block('Booking reminders', reminders), block('Review requests', reviews), block('Failed', failed)].filter(Boolean).join('\n') || 'No follow-ups, booking reminders or review requests went out today.'
  return { title: clip(title, 90), message, total, failed: failed.length }
}

export function createNightlySummary({ db, notify, log, now = () => Date.now(), hour = 17 }) {
  async function run(businessId, { dryRun = false, force = false } = {}) {
    const t = now(), p = nzParts(t)
    if (!force && Number(p.hour) !== hour) return { skipped: 'not_time' }
    const day = `${p.year}-${p.month}-${p.day}`
    // The last 24 hours.
    const res = await db.from('ai_activity_log').select('stage,outcome,summary,detail,created_at').eq('business_id', businessId).gte('created_at', new Date(t - 24 * 3600000).toISOString()).in('stage', ['email_recap', 'booking_reminder_sent', 'booking_reminder_failed', 'quote_followup', 'nightly_summary']).limit(2000)
    if (res.error) throw res.error
    const rows = res.data || []
    const sameDay = (r) => { const q = nzParts(Date.parse(r.created_at)); return `${q.year}-${q.month}-${q.day}` === day }
    if (!force && rows.some((r) => r.stage === 'nightly_summary' && sameDay(r))) return { skipped: 'already_sent' }
    // Everything since yesterday's summary, so a send after 5pm is counted the next afternoon.
    const s = summarise(rows)
    if (dryRun) return { ...s, day }
    // Claim first: the worker passes every two minutes and must send one summary, not thirty.
    await log(businessId, { automation: 'quote_followups', stage: 'nightly_summary', outcome: 'info', summary: s.title, detail: { day, total: s.total } })
    // Nothing sent, nothing to say: the owner asked for fewer notifications, not a daily empty one.
    if (s.total || s.failed) await Promise.resolve(notify(db, { business_id: businessId, type: 'general', title: s.title, message: s.message, url: '/index.html?open=ai&tab=activity' })).catch(() => {})
    return { ...s, day, sent: true }
  }
  return { run }
}
