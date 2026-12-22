import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBookingReminders, reminderText, whenText, normaliseMobile } from './bookingReminders.js'
import { summarise, createNightlySummary } from './nightlySummary.js'

const NOW = Date.parse('2026-12-17T01:00:00Z') // 2pm Auckland, Thu 17 Dec

test('the reminder is ServiceM8\'s wording', () => {
  assert.equal(whenText('2026-12-18 15:00:00'), '18/12/2026 at 3:00 PM')
  assert.equal(whenText('2026-12-18 10:00:00'), '18/12/2026 at 10:00 AM')
  const t = reminderText({ firstName: 'Test Person', address: '20 Example Lane\nAuckland', startWall: '2026-12-18 10:00:00' })
  assert.match(t, /^Hi Test, a reminder your Nova Exterior booking at 20 Example Lane, Auckland is on 18\/12\/2026 at 10:00 AM\./)
  assert.match(t, /- Close all windows and doors/); assert.match(t, /at least 40mm of rain/); assert.match(t, /Questions\? Text or call 020 418 35119\.\n\nThanks,\nThe Nova Exterior team$/)
  assert.equal(normaliseMobile('021 000 0000'), '+64210000000'); assert.equal(normaliseMobile('64210000000'), '+64210000000'); assert.equal(normaliseMobile('09 555 1234'), null)
})

function setup({ badges = '', status = 'Work Order', contact = { type: 'Job Contact', first: 'Test', mobile: '0210000000', email: 'w@x.nz' }, gate = 'execute', smsFails = false, now = NOW } = {}) {
  const logs = [], texts = [], emails = []
  const q = { select: () => q, eq: () => q, gte: () => q, limit: async () => ({ data: logs, error: null }) }
  const readList = async (b, path) => {
    const p = decodeURIComponent(path)
    if (p.startsWith('/jobactivity')) return [{ job_uuid: 'job-1', start_date: '2026-12-18 10:00:00' }, { job_uuid: 'job-1', start_date: '2026-12-18 10:00:00' }]
    if (p.startsWith('/badge')) return [{ uuid: 'b-rem', name: 'Booking Reminder' }, { uuid: 'b-x', name: 'Replied' }]
    if (p.startsWith('/jobcontact')) return contact ? [contact] : []
    if (p.startsWith('/job.json')) return [{ uuid: 'job-1', active: 1, status, generated_job_id: '100', company_name: 'Test Person', job_address: '20 Example Lane, Auckland', badges }]
    return []
  }
  const r = createBookingReminders({ db: { from: () => q }, readList, now: () => now, log: async (b, e) => logs.push(e), gate: async () => ({ action: gate, reasons: [] }),
    sendSms: async (b, m) => { if (smsFails) throw new Error('ServiceM8 did not send the text: 403'); texts.push(m) }, email: { send: async (m) => emails.push(m) } })
  return { r, logs, texts, emails }
}

test('a booking 20 hours out gets one text, however many crew or passes', async () => {
  const h = setup()
  const a = await h.r.scan('biz')
  assert.equal(a.results[0].outcome, 'sent'); assert.equal(h.texts.length, 1)
  assert.equal(h.texts[0].to, '+64210000000'); assert.equal(h.texts[0].jobUuid, 'job-1')
  assert.equal((await h.r.scan('biz')).results[0].outcome, 'done'); assert.equal(h.texts.length, 1)
})

test('left to ServiceM8 when the job has its Booking Reminder badge; skipped off Work Order, overnight, or when switched off', async () => {
  let h = setup({ badges: '["b-rem"]' }); assert.equal((await h.r.scan('biz')).results[0].outcome, 'servicem8_automation'); assert.equal(h.texts.length, 0)
  h = setup({ badges: '["b-x"]' }); assert.equal((await h.r.scan('biz')).results[0].outcome, 'sent')
  h = setup({ status: 'Completed' }); assert.equal((await h.r.scan('biz')).results[0].outcome, 'status_completed')
  h = setup({ now: Date.parse('2026-12-17T10:00:00Z') }); assert.equal((await h.r.scan('biz')).quietHours, true) // 11pm
  h = setup({ gate: 'blocked' }); assert.equal((await h.r.scan('biz')).results[0].outcome, 'blocked'); assert.equal(h.texts.length, 0)
})

test('falls back to email when ServiceM8 refuses the text; reports a job with no contact', async () => {
  let h = setup({ smsFails: true })
  const r = await h.r.scan('biz')
  assert.equal(r.results[0].via, 'email'); assert.equal(h.emails[0].to, 'w@x.nz'); assert.match(h.emails[0].subject, /18\/12\/2026 at 10:00 AM/)
  h = setup({ contact: null }); assert.equal((await h.r.scan('biz')).results[0].outcome, 'no_contact')
  h = setup({ smsFails: true, contact: { type: 'Job Contact', first: 'W', mobile: '0210000000' } })
  assert.equal((await h.r.scan('biz')).results[0].outcome, 'error'); assert.equal(h.logs.at(-1).outcome, 'failed')
})

test('the daily summary lists the quiet sends once, at 5pm', async () => {
  const at = '2026-12-22T02:00:00Z'
  const rows = [
    { stage: 'email_recap', outcome: 'info', summary: 'Follow-up sent · Ann #1', detail: { quiet: true, kind: 'followup', who: 'Ann #1' }, created_at: at },
    { stage: 'email_recap', outcome: 'info', summary: 'Follow-up sent · Bob #2', detail: { quiet: true, kind: 'followup', who: 'Bob #2' }, created_at: at },
    { stage: 'email_recap', outcome: 'info', summary: 'Review request sent · Cat #3', detail: { quiet: true, kind: 'review', who: 'Cat #3' }, created_at: at },
    { stage: 'email_recap', outcome: 'info', summary: 'Replied · Sam #1', detail: { quiet: false, kind: 'email' }, created_at: at },
    { stage: 'booking_reminder_sent', outcome: 'success', summary: 'Booking reminder sent by text · #100 Test · 18/12/2026 at 10:00 AM', detail: {}, created_at: at },
    { stage: 'email_recap', outcome: 'info', summary: 'Follow-up sent · Old #1', detail: { quiet: true, kind: 'followup', who: 'Old #1' }, created_at: '2026-12-20T05:00:00Z' }, // before yesterday's summary
  ]
  const s = summarise(rows.slice(0, 5))
  assert.equal(s.title, "Today's automations · 2 follow-ups · 1 booking reminder · 1 review request")
  assert.equal(s.message, 'Follow-ups: Ann #1, Bob #2\nBooking reminders: #100 Test · 18/12/2026 at 10:00 AM\nReview requests: Cat #3')
  const notes = []
  let since = ''
  const q = { select: () => q, eq: () => q, gte: (c, v) => { since = v; return q }, in: () => q, limit: async () => ({ data: rows.filter((r) => r.created_at >= since), error: null }) }
  const mk = (now) => createNightlySummary({ db: { from: () => q }, notify: async (db, n) => notes.push(n), log: async (b, e) => rows.push({ ...e, created_at: new Date(now).toISOString() }), now: () => now })
  assert.equal((await mk(Date.parse('2026-12-22T03:00:00Z')).run('biz')).skipped, 'not_time') // 4pm
  const eight = Date.parse('2026-12-22T04:10:00Z') // 5:10pm
  const r = await mk(eight).run('biz')
  assert.equal(r.sent, true); assert.equal(r.total, 4); assert.equal(notes.length, 1); assert.doesNotMatch(notes[0].message, /Old #1/)
  assert.equal((await mk(eight + 120000).run('biz')).skipped, 'already_sent'); assert.equal(notes.length, 1)
})

test('a job with an empty contact card is reminded on the number written in its description', async () => {
  const texts = [], logs = []
  const q = { select: () => q, eq: () => q, gte: () => q, limit: async () => ({ data: logs, error: null }) }
  const readList = async (b, path) => {
    const p = decodeURIComponent(path)
    if (p.startsWith('/jobactivity')) return [{ job_uuid: 'job-2', start_date: '2026-12-18 10:00:00' }]
    if (p.startsWith('/job.json')) return [{ uuid: 'job-2', active: 1, status: 'Work Order', generated_job_id: '101', company_name: 'Sam', job_address: '1 Example Road', job_description: 'Repeat booking. Contact: 021 000 0000, sam@example.com', badges: '' }]
    return []
  }
  const r = createBookingReminders({ db: { from: () => q }, readList, now: () => NOW, log: async (b, e) => logs.push(e), gate: async () => ({ action: 'execute', reasons: [] }), sendSms: async (b, m) => texts.push(m), email: { send: async () => {} } })
  assert.equal((await r.scan('biz')).results[0].outcome, 'sent'); assert.equal(texts[0].to, '+64210000000'); assert.match(texts[0].message, /^Hi Sam,/)
})

test('a job flagged for having no contact is reminded once a number is added', async () => {
  const texts = [], logs = []
  let description = 'Repeat booking'
  const q = { select: () => q, eq: () => q, gte: () => q, limit: async () => ({ data: logs, error: null }) }
  const readList = async (b, path) => {
    const p = decodeURIComponent(path)
    if (p.startsWith('/jobactivity')) return [{ job_uuid: 'job-3', start_date: '2026-12-18 10:00:00' }]
    if (p.startsWith('/job.json')) return [{ uuid: 'job-3', active: 1, status: 'Work Order', generated_job_id: '102', company_name: 'Sam', job_address: '1 Example Road', job_description: description, badges: '' }]
    return []
  }
  const r = createBookingReminders({ db: { from: () => q }, readList, now: () => NOW, log: async (b, e) => logs.push(e), gate: async () => ({ action: 'execute', reasons: [] }), sendSms: async (b, m) => texts.push(m), email: { send: async () => {} } })
  assert.equal((await r.scan('biz')).results[0].outcome, 'no_contact')
  assert.equal((await r.scan('biz')).results[0].outcome, 'no_contact'); assert.equal(logs.length, 1, 'flagged once, not every pass')
  description = 'Repeat booking. Contact 021 000 0000'
  assert.equal((await r.scan('biz')).results[0].outcome, 'sent'); assert.equal(texts.length, 1)
})
