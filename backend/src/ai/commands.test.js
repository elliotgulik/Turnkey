import test from 'node:test'
import assert from 'node:assert/strict'
import { parseCommand, resolveDay, createCommandRunner, COMMAND_TEMPLATES, dayLabel } from './commands.js'

const TODAY = '2026-12-16' // Wednesday

test('resolveDay: weekdays, relative words and dates resolve to the coming Auckland date', () => {
  assert.equal(resolveDay('today', TODAY), '2026-12-16')
  assert.equal(resolveDay('tomorrow', TODAY), '2026-12-17')
  assert.equal(resolveDay('thursday', TODAY), '2026-12-17')
  assert.equal(resolveDay('Thu', TODAY), '2026-12-17')
  assert.equal(resolveDay('friday', TODAY), '2026-12-18')
  assert.equal(resolveDay('wednesday', TODAY), '2026-12-16', 'the same weekday means today')
  assert.equal(resolveDay('next wednesday', TODAY), '2026-12-23')
  assert.equal(resolveDay('monday', TODAY), '2026-12-21')
  assert.equal(resolveDay('the 18th', TODAY), '2026-12-18')
  assert.equal(resolveDay('3rd', TODAY), '2027-01-03', 'a day already passed this month means next month')
  assert.equal(resolveDay('5 jan', TODAY), '2027-01-05')
  assert.equal(resolveDay('18/12', TODAY), '2026-12-18')
  assert.equal(resolveDay('2026-12-19', TODAY), '2026-12-19')
  assert.equal(resolveDay('booking', TODAY), null)
})

test('parseCommand: the sentences Elliot will type map to intents and days', () => {
  const p = (t) => parseCommand(t, { today: TODAY })
  assert.deepEqual([p('see if the Thursday booking can move to Friday').intent, p('see if the Thursday booking can move to Friday').from, p('see if the Thursday booking can move to Friday').to], ['move_booking', '2026-12-17', '2026-12-18'])
  assert.equal(p('move thursdays jobs to saturday').intent, 'move_booking')
  assert.equal(p('move the Thursday bookings').needs?.startsWith('Which day should it move to'), true)
  assert.equal(p("what's on monday").intent, 'schedule_day'); assert.equal(p("what's on monday").day, '2026-12-21')
  assert.equal(p('weather this week').intent, 'weather'); assert.equal(p('weather this week').horizonDays, 7)
  assert.equal(p('which bookings are at risk from rain next week').intent, 'weather'); assert.equal(p('which bookings are at risk from rain next week').horizonDays, 14)
  assert.equal(p('reschedule the rained out jobs').intent, 'weather_reschedule')
  assert.equal(p('follow ups').intent, 'followups'); assert.equal(p('chase the quotes').intent, 'followups')
  assert.equal(p('review requests').intent, 'reviews')
  assert.equal(p('payment reminders').intent, 'payments'); assert.equal(p('who owes us money').intent, 'payments')
  assert.equal(p('help').intent, 'help')
  assert.equal(p('order more chemicals').intent, 'unknown')
})

function fakeDb(tables) {
  // Applies eq / gte / lte / in filters on the named columns, so date windows behave like Postgres would.
  const q = (rows) => {
    const conds = []
    const apply = () => rows.filter((r) => conds.every(([op, col, v]) => (col in r ? (op === 'eq' ? r[col] === v : op === 'gte' ? r[col] >= v : op === 'lte' ? r[col] <= v : v.includes(r[col])) : true)))
    const self = { select() { return self }, eq(c, v) { conds.push(['eq', c, v]); return self }, gte(c, v) { conds.push(['gte', c, v]); return self }, lte(c, v) { conds.push(['lte', c, v]); return self }, in(c, v) { conds.push(['in', c, v]); return self }, order() { return self }, not() { return self }, limit() { return self },
      maybeSingle() { return Promise.resolve({ data: apply()[0] || null, error: null }) }, then(res) { return Promise.resolve({ data: apply(), error: null }).then(res) } }
    return self
  }
  return { from: (t) => q(tables[t] || []) }
}
const NZ = (d, hhmm) => new Date(`${d}T${hhmm}:00+13:00`).toISOString()

function runner({ events = [], forecast = [], staff = [], jobs = null, contacts = {}, ai = null } = {}) {
  const approvals = [], logs = [], moves = []
  const r = createCommandRunner({
    db: fakeDb({ calendar_events: events, ai_staff_profiles: staff, businesses: [{ name: 'Nova Exterior', home_lat: -36.8, home_lng: 174.7, post_job_settings: { reviewUrl: 'https://g.page/r/nova/review' } }], ai_approval_items: [] }),
    now: () => Date.parse('2026-12-16T09:00:00+13:00'),
    weatherFor: async () => ({ forecast: async () => forecast, forDate: async (lat, lng, date) => { const d = forecast.find((x) => x.date === date); return !d ? { suitable: true, unknown: true, risks: [] } : d.rain >= 60 ? { suitable: false, reason: `Rain risk ${d.rain}%`, risks: ['rain'], day: d } : { suitable: true, risks: [], day: d } } }),
    readList: jobs ? async (biz, path) => (path.startsWith('/job.json') ? jobs : path.startsWith('/companycontact.json') ? (contacts[decodeURIComponent(path).match(/company_uuid eq '([^']+)'/)?.[1]] || []) : []) : null,
    sm8Request: async (biz, path, opts) => { moves.push({ path, ...opts }); return { data: {} } },
    senderName: async () => 'Elliot',
    enqueueApproval: async (biz, item) => { approvals.push(item); return { id: 'a' + approvals.length } },
    log: async (biz, e) => { logs.push(e) }, ai,
  })
  return { r, approvals, logs, moves }
}
const booking = (o) => ({ id: o.id, external_id: o.activity || null, source: 'servicem8', title: o.name, start_time: NZ(o.date, o.start || '09:00'), end_time: NZ(o.date, o.end || '12:00'), details: { personName: o.name, email: o.email ?? `${o.name.toLowerCase().split(' ')[0]}@example.com`, address: o.address || '1 Example St, Howick', services: o.services || ['House wash'], assignedStaffIds: o.staff || ['servicem8:s1'], assignedStaff: ['Luca'], jobUuid: o.job || 'job-' + o.id, status: o.status || 'Work Order' } })
const crew = [{ staff_key: 'servicem8:s1', display_name: 'Luca', unavailable_days: [], active: true }, { staff_key: 'servicem8:s2', display_name: 'Matt', unavailable_days: ['Fri'], active: true }]

test('move_booking: checks the crew, the other day\'s bookings and the forecast; drafts a Nova-voice ask only where it fits', async () => {
  const events = [
    booking({ id: 'e1', activity: 'act-1', name: 'Anna Smith', date: '2026-12-17' }),
    booking({ id: 'e2', activity: 'act-2', name: 'Ben Jones', date: '2026-12-17', start: '13:00', end: '16:00', staff: ['servicem8:s2'] }),
    booking({ id: 'e3', activity: 'act-3', name: 'Cara Lee', date: '2026-12-17', start: '13:00', end: '15:00', email: '' }),
    booking({ id: 'e4', activity: 'act-4', name: 'Dan Wu', date: '2026-12-18', start: '10:00', end: '12:00' }),
  ]
  const { r, approvals } = runner({ events, staff: crew, forecast: [{ date: '2026-12-18', rain: 10, wind: 12 }] })
  const out = await r.run('biz', 'see if the Thursday bookings can move to Friday')
  assert.equal(out.intent, 'move_booking')
  assert.match(out.summary, /3 bookings on Thursday 17 December/)
  const f = Object.fromEntries(out.findings.map((x) => [x.booking.split(',')[0], x]))
  assert.equal(f['Anna Smith'].ok, false); assert.match(f['Anna Smith'].detail, /clashes with Dan Wu at 10:00/)
  assert.equal(f['Ben Jones'].ok, false); assert.match(f['Ben Jones'].detail, /Matt is off on Fri/)
  assert.equal(f['Cara Lee'].ok, true)
  assert.equal(out.proposals.length, 0, 'Cara has no email, so no draft')
  assert.match(out.warnings[0], /Cara Lee: no email on file/)

  // Same ask, but Dan's booking moved later: Anna now fits, and her draft is in Nova's voice with the real dates and time.
  events[3].start_time = NZ('2026-12-18', '13:00'); events[3].end_time = NZ('2026-12-18', '15:00')
  const out2 = await r.run('biz', 'move thursday to friday')
  const pr = out2.proposals.find((p) => p.to === 'anna@example.com')
  assert.ok(pr); assert.equal(pr.template, 'move_request')
  assert.match(pr.bodyText, /^Hi Anna,/); assert.match(pr.bodyText, /house wash booked for Thursday 17 December/); assert.match(pr.bodyText, /on Friday 18 December instead, around the same time \(9:00 am\)/); assert.match(pr.bodyText, /Cheers,\nElliot$/)
  assert.deepEqual(pr.move, { activityUuid: 'act-1', startUtc: NZ('2026-12-18', '09:00'), endUtc: NZ('2026-12-18', '12:00') })
  assert.doesNotMatch(pr.bodyText, /\{\{/)

  // Proposing parks an approval item; nothing is sent.
  const items = await r.propose('biz', out2.proposals, { userId: 'u1' })
  assert.equal(items.length, 1); assert.equal(approvals[0].kind, 'email_draft'); assert.equal(approvals[0].idempotency_key, 'cmd:move:act-1:2026-12-18')
  assert.equal(approvals[0].payload.to, 'anna@example.com'); assert.equal(approvals[0].payload.command.move.activityUuid, 'act-1')
})

test('move_booking: a Sunday or a past day is refused with the reason, and an empty day says so', async () => {
  const { r } = runner({ events: [booking({ id: 'e1', activity: 'a', name: 'Anna Smith', date: '2026-12-19' })], staff: crew })
  const out = await r.run('biz', 'move saturday bookings to sunday')
  assert.equal(out.findings[0].ok, false); assert.match(out.findings[0].detail, /Sunday is not a work day/)
  const none = await r.run('biz', "move monday's jobs to tuesday")
  assert.match(none.summary, /Nothing is booked on Monday 21 December/)
})

test('weather: a week of verdicts with the bookings on each day; the rescheduling form proposes the next clear day the crew is free', async () => {
  const forecast = [
    { date: '2026-12-16', rain: 5, wind: 10 }, { date: '2026-12-17', rain: 80, wind: 20, code: 61 }, { date: '2026-12-18', rain: 50, wind: 15 },
    { date: '2026-12-19', rain: 10, wind: 30 }, { date: '2026-12-20', rain: 0, wind: 10 }, { date: '2026-12-21', rain: 5, wind: 8 }, { date: '2026-12-22', rain: 90, wind: 40, code: 95 }, { date: '2026-12-23', rain: 0, wind: 0 },
  ]
  const events = [booking({ id: 'e1', activity: 'act-1', name: 'Anna Smith', date: '2026-12-17' }), booking({ id: 'e2', activity: 'act-2', name: 'Ben Jones', date: '2026-12-21' })]
  const { r } = runner({ events, forecast, staff: crew })
  const wx = await r.run('biz', 'weather this week')
  assert.equal(wx.intent, 'weather')
  assert.equal(wx.findings.length, 8, 'today plus 7 days')
  assert.equal(wx.findings.find((f) => f.day === '2026-12-17').verdict, 'not suitable'); assert.match(wx.findings.find((f) => f.day === '2026-12-17').detail, /1 booking: Anna Smith/)
  assert.equal(wx.findings.find((f) => f.day === '2026-12-18').verdict, 'marginal'); assert.equal(wx.findings.find((f) => f.day === '2026-12-19').verdict, 'marginal', 'wind 30 is marginal')
  assert.match(wx.summary, /1 booking\(s\) sit on marginal or wet days/)
  assert.equal(wx.proposals.length, 0, 'a weather question proposes nothing')

  const re = await r.run('biz', 'reschedule the jobs that will get rained out this week')
  assert.equal(re.intent, 'weather_reschedule')
  assert.equal(re.proposals.length, 1)
  const pr = re.proposals[0]
  assert.equal(pr.template, 'weather_move'); assert.equal(pr.to, 'anna@example.com')
  assert.match(pr.bodyText, /forecast for Thursday 17 December is looking wet \(80% chance of rain\)/)
  assert.match(pr.bodyText, /next clear day we have free is Wednesday 23 December/, 'Fri marginal, Sat windy, Sun not a work day, Mon has Ben with the same crew, Tue wet')
  assert.equal(pr.move.activityUuid, 'act-1')
})

test('followups, reviews and payments read ServiceM8 and respect its own automations before drafting', async () => {
  const d = (daysAgo) => { const x = new Date(Date.parse('2026-12-16T09:00:00+13:00') - daysAgo * 86400000); return x.toISOString().slice(0, 10) + ' 10:00:00' }
  const jobs = [
    { uuid: 'q1', generated_job_id: 701, status: 'Quote', quote_date: d(3), job_address: '1 A St', total_invoice_amount: 500, company_uuid: 'c1' },
    { uuid: 'q2', generated_job_id: 702, status: 'Quote', quote_date: d(16), job_address: '2 B St', total_invoice_amount: 640, company_uuid: 'c2' },
    { uuid: 'q3', generated_job_id: 703, status: 'Quote', quote_date: d(35), job_address: '3 C St', total_invoice_amount: 300, company_uuid: 'c3' },
    { uuid: 'j1', generated_job_id: 704, status: 'Completed', completion_date: d(2), job_address: '4 D St', total_invoice_amount: 800, payment_received: 1, invoice_sent: 1, company_uuid: 'c4' },
    { uuid: 'j2', generated_job_id: 705, status: 'Completed', completion_date: d(12), job_address: '5 E St', total_invoice_amount: 450, payment_received: 0, invoice_sent: 1, company_uuid: 'c5' },
  ]
  const contacts = { c2: [{ first: 'Bea', last: 'Kahu', email: 'bea@example.com', is_primary_contact: 1 }], c4: [{ first: 'Dee', last: 'Rao', email: 'dee@example.com' }], c5: [{ first: 'Eli', last: 'Park', email: 'eli@example.com' }] }
  const { r } = runner({ jobs, contacts })
  const f = await r.run('biz', 'follow ups')
  assert.match(f.summary, /3 quotes open in ServiceM8; 1 ready/)
  assert.equal(f.proposals.length, 1); assert.equal(f.proposals[0].to, 'bea@example.com'); assert.match(f.proposals[0].bodyText, /quote we sent for 2 B St \(\$640 incl\. GST\)/)
  assert.match(f.findings.find((x) => x.booking.startsWith('#701')).detail, /ServiceM8's own follow-up emails are still running/)
  assert.match(f.findings.find((x) => x.booking.startsWith('#703')).detail, /past 30 days/)

  const rv = await r.run('biz', 'review requests')
  assert.equal(rv.proposals.length, 1); assert.equal(rv.proposals[0].to, 'dee@example.com'); assert.match(rv.proposals[0].bodyText, /https:\/\/g\.page\/r\/nova\/review/); assert.match(rv.proposals[0].bodyText, /having us round to 4 D St/)
  assert.match(rv.findings.find((x) => x.booking.startsWith('#705')).detail, /not yet paid/)

  const pay = await r.run('biz', 'payment reminders')
  assert.equal(pay.proposals.length, 1); assert.equal(pay.proposals[0].to, 'eli@example.com'); assert.match(pay.proposals[0].bodyText, /\(\$450 incl\. GST\) is still showing as unpaid/)
  assert.match(pay.warnings.at(-1), /Check Xero too/)
})

test('moveActivity writes the new wall-clock times to the ServiceM8 activity', async () => {
  const { r, moves } = runner({})
  const out = await r.moveActivity('biz', { activityUuid: '11111111-2222-3333-4444-555555555555', startUtc: NZ('2026-12-18', '09:00'), endUtc: NZ('2026-12-18', '12:00') })
  assert.equal(out.ok, true)
  assert.deepEqual(moves[0], { path: '/jobactivity/11111111-2222-3333-4444-555555555555.json', method: 'POST', body: { start_date: '2026-12-18 09:00:00', end_date: '2026-12-18 12:00:00' } })
  await assert.rejects(r.moveActivity('biz', { activityUuid: 'nope', startUtc: 'x', endUtc: 'y' }), /activityUuid/)
})

test('every prompt-box template is in Nova\'s voice: greeting, sign-off, no stray placeholders once filled', () => {
  for (const [k, t] of Object.entries(COMMAND_TEMPLATES)) {
    assert.match(t.body, /^Hi \{\{first_name\}\},/, k); assert.match(t.body, /Cheers,\n\{\{sender\}\}$/, k)
  }
  assert.equal(dayLabel('2026-12-25'), 'Friday 25 December')
})

test('prompt box with Claude: an unrecognised request is read into an intent, and an instruction rewords the messages', async () => {
  const reads = [], adapts = []
  const ai = { enabled: () => true, readCommand: async (p) => { reads.push(p); return { intent: 'move_booking', from: '2026-12-17', to: '2026-12-18', day: null, horizonDays: null, note: 'apologise, the forecast is awful', needs: null } }, adapt: async (p) => { adapts.push(p); return { subject: p.reference.subject, body: `Hi ${p.customerFirstName}, sorry about this, the forecast is awful for Thursday. ${p.reference.body.split('\n').slice(-2).join(' ')}`, needsHuman: false } } }
  const events = [booking({ id: 1, name: 'Ana Smith', date: '2026-12-17', job: 'job-1', activity: 'act-1' }), booking({ id: 2, name: 'Ben Jones', date: '2026-12-17', start: '13:00', end: '16:00', job: 'job-2', activity: 'act-2' })]
  const { r } = runner({ events, ai, staff: [{ staff_key: 'servicem8:s1', display_name: 'Luca', unavailable_days: [] }] })
  const out = await r.run('biz', "Thursday's weather looks awful, move everyone to Friday and say sorry about it")
  assert.equal(out.intent, 'move_booking'); assert.equal(out.readBy, 'claude')
  assert.ok(reads[0].help.length && /2026-12-16/.test(reads[0].today))
  assert.ok(out.proposals.length >= 1, 'move asks drafted')
  assert.ok(out.proposals.every((p) => p.reworded && /forecast is awful/.test(p.bodyText)), 'every message reworded around the note')
  assert.equal(adapts[0].note, 'apologise, the forecast is awful')
})
