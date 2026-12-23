import test from 'node:test'
import assert from 'node:assert/strict'
import { createRadarChat, TOOLS } from './radarChat.js'

const BIZ = 'biz1'
const J1 = '11111111-1111-4111-8111-111111111111' // quote, priced, contact with email and mobile
const J2 = '22222222-2222-4222-8222-222222222222' // work order
const AP1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' // journey quote
const AP2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' // drafted email
const S1 = '99999999-9999-4999-8999-999999999991', S2 = '99999999-9999-4999-8999-999999999992'
const NOW = Date.parse('2026-12-21T00:00:00Z')

// Just enough of the supabase client for the action tools.
function fakeDb(tables) {
  const from = (table) => {
    const rows = tables[table] || (tables[table] = [])
    const f = []
    let single = false, lim = null
    const q = {
      select: () => q, eq: (k, v) => { f.push((r) => r[k] === v); return q }, in: (k, vs) => { f.push((r) => vs.includes(r[k])); return q }, gte: () => q, lt: () => q, lte: () => q, gt: () => q, not: () => q, or: () => q, neq: () => q, order: () => q,
      limit: (n) => { lim = n; return q }, maybeSingle: () => { single = true; return q },
      then: (res, rej) => { let data = rows.filter((r) => f.every((fn) => fn(r))); if (lim != null) data = data.slice(0, lim); return Promise.resolve({ data: single ? data[0] || null : data, error: null }).then(res, rej) },
    }
    return q
  }
  return { from, tables }
}

function setup({ global = {}, setting = { enabled: true, mode: 'assisted' }, smsFails = false, bookings = [], staffProfiles = [{ staff_key: 's1', display_name: 'Luca Anderson', unavailable_days: [], active: true }, { staff_key: 's2', display_name: 'Matthew Wright', unavailable_days: [], active: true }], lines = {} } = {}) {
  const jobs = { [J1]: { uuid: J1, active: 1, status: 'Quote', generated_job_id: '648', total_invoice_amount: '220.00', job_address: '2 Example Road', job_description: 'Soft wash' }, [J2]: { uuid: J2, active: 1, status: 'Work Order', generated_job_id: '683', total_invoice_amount: '400.00' } }
  const contacts = { [J1]: [{ type: 'JOB', first: 'Sam', last: 'Test', email: 'sam@example.test', mobile: '021 555 0100' }], [J2]: [{ type: 'JOB', first: 'Ollie', email: '', mobile: '' }] }
  const writes = [], emails = [], texts = [], quotes = [], decisions = [], sentApproved = [], approvals = [], leads = [], activities = [...bookings]
  const db = fakeDb({
    ai_approval_items: [
      { id: AP1, business_id: BIZ, status: 'pending', kind: 'quote', title: 'Quote ready: $413 for Reena', journey_id: 'j1', payload: { quote: { customerTotalInclGst: 413, lines: [{ service: 'house_wash', priceInclGst: 413 }] }, property: { address: '1 Test St' } } },
      { id: AP2, business_id: BIZ, status: 'pending', kind: 'email_draft', title: 'Reply to Jan', payload: { to: 'jan@example.test', subject: 'Re: quote', bodyText: 'Hi Jan' } },
    ],
    ai_journeys: [{ id: 'j9', business_id: BIZ, state: 'quoting', data: {} }],
    ai_staff_profiles: staffProfiles.map((s) => ({ ...s, business_id: BIZ })), businesses: [{ id: BIZ, pricing_config: {} }], ai_bookings: [], jobs: [],
  })
  const readList = async (b, path) => {
    const p = decodeURIComponent(path)
    if (p.startsWith('/job.json')) { const u = p.match(/uuid eq '([^']+)'/)?.[1]; if (u && !/generated_job_id/.test(p)) return jobs[u] ? [jobs[u]] : []; const n = p.match(/generated_job_id eq '(\d+)'/)?.[1]; return Object.values(jobs).filter((j) => j.generated_job_id === n) }
    if (p.startsWith('/jobmaterial.json')) return lines[p.match(/job_uuid eq '([^']+)'/)[1]] || []
    if (p.startsWith('/jobcontact.json')) return contacts[p.match(/job_uuid eq '([^']+)'/)[1]] || []
    if (p.startsWith('/staff.json')) return [{ uuid: S1, first: 'Luca', active: 1 }, { uuid: S2, first: 'Matthew', active: 1 }]
    if (p.startsWith('/jobactivity.json')) return activities
    return []
  }
  const sm8Request = async (b, path, opts) => { if (opts?.method === 'POST') { writes.push({ path, body: opts.body }); if (path === '/jobactivity.json') activities.push(opts.body); const m = path.match(/\/job\/(.+)\.json/); if (m && opts.body.status) jobs[m[1]].status = opts.body.status } return { data: {} } }
  const chat = createRadarChat({
    db, now: () => NOW, log: async () => {}, client: {},
    globalControls: async () => ({ emergency_stop: false, shadow_mode: false, live_actions_enabled: true, ...global }),
    settingsMap: async () => ({ email_assistant: setting }),
    enqueueApproval: async (b, item) => { approvals.push(item); return { id: `ap${approvals.length}` } },
    email: { send: async () => ({ id: 'x' }) }, readList, sm8Request, sleep: async () => {},
    messaging: {
      sendEmail: async (b, m) => { emails.push(m); return { id: 'm1', via: 'servicem8' } },
      sendSms: async (b, m) => { if (smsFails) throw Object.assign(new Error('ServiceM8 did not send the text: Forbidden'), { status: 403 }); texts.push(m); return { id: 's1' } },
      sendQuote: async (b, q) => { quotes.push(q); return { to: 'sam@example.test', documents: 2 } },
      queueForFollowUp: async () => ({ ok: true, queue: 'Pending Quotes' }),
    },
    decideApproval: async (b, u, id, body) => { decisions.push({ id, ...body }); return { item: id === AP1 ? { journeyHandled: true, result: { delivery: 'servicem8', servicem8Url: 'https://go.servicem8.com/job' } } : {} } },
    sendApproved: async (b, u, id) => { sentApproved.push(id); return { ok: true, via: 'servicem8' } },
    startLead: async (b, lead) => { leads.push(lead); return { journey: { id: 'j9' } } },
  })
  const ctx = () => ({ conversationId: 'c', taskId: 't', userId: 'u', receipts: [] })
  return { chat, t: chat.tools, ctx, writes, emails, texts, quotes, decisions, sentApproved, approvals, leads, jobs, db }
}

test('every tool the model is offered has an implementation', () => {
  const { t } = setup()
  for (const tool of TOOLS) if (tool.name !== 'ask_owner') assert.equal(typeof t[tool.name], 'function', tool.name)
})

test('an email on a job goes to the job contact through ServiceM8, linked to the job', async () => {
  const h = setup(), c = h.ctx()
  const r = await h.t.send_job_email(BIZ, { job_number: '#648', body: 'Hi Sam, Friday works.' }, c)
  assert.equal(r.status, 'sent')
  assert.equal(h.emails.length, 1)
  assert.equal(h.emails[0].to, 'sam@example.test')
  assert.equal(h.emails[0].jobUuid, J1)
  assert.match(c.receipts[0].label, /Sent to sam@example.test via ServiceM8/)
})

test('Draft mode parks a job email as one approval; the emergency stop sends and parks nothing', async () => {
  const d = setup({ setting: { enabled: true, mode: 'draft' } })
  const r = await d.t.send_job_email(BIZ, { job_number: '648', body: 'Hi Sam' }, d.ctx())
  assert.equal(r.status, 'held_for_approval')
  assert.equal(d.emails.length, 0)
  assert.equal(d.approvals.length, 1)
  assert.equal(d.approvals[0].payload.servicem8.jobUuid, J1)
  const s = setup({ global: { emergency_stop: true } })
  const r2 = await s.t.send_job_email(BIZ, { job_number: '648', body: 'Hi Sam' }, s.ctx())
  assert.equal(r2.status, 'not_sent')
  assert.equal(s.emails.length + s.approvals.length, 0)
})

test('a text goes to the mobile saved on the job; a ServiceM8 refusal is reported, not hidden', async () => {
  const h = setup()
  const r = await h.t.send_text(BIZ, { job_number: '648', body: 'Hi Sam, running 10 min late.' }, h.ctx())
  assert.equal(r.status, 'sent')
  assert.equal(h.texts[0].to, '0215550100')
  assert.equal(h.texts[0].jobUuid, J1)
  const f = setup({ smsFails: true })
  const r2 = await f.t.send_text(BIZ, { job_number: '648', body: 'Hi' + ' Sam' }, f.ctx())
  assert.equal(r2.status, 'failed')
  assert.match(r2.hint, /OAuth/)
  const none = await h.t.send_text(BIZ, { job_number: '683', body: 'Hi Ollie' }, h.ctx())
  assert.match(none.error, /no mobile/)
})

test('send_quote sends only a priced job still at Quote, then queues it for follow-up', async () => {
  const h = setup()
  const r = await h.t.send_quote(BIZ, { job_number: '648' }, h.ctx())
  assert.equal(r.status, 'sent')
  assert.equal(r.follow_up_queue, 'Pending Quotes')
  assert.equal(h.quotes[0].jobUuid, J1)
  const booked = await h.t.send_quote(BIZ, { job_number: '683' }, h.ctx())
  assert.match(booked.error, /Work Order/)
  assert.equal(h.quotes.length, 1)
})

test('approving a quote runs the same decision as the Approvals screen; price changes go as an edit', async () => {
  const h = setup()
  const r = await h.t.decide_approval(BIZ, { approval_id: AP1, decision: 'approve', price_changes: [{ service: 'house_wash', price_incl_gst: 450 }] }, h.ctx())
  assert.equal(r.status, 'approved_and_done')
  assert.equal(h.decisions[0].decision, 'edited')
  assert.deepEqual(h.decisions[0].editedPayload.quote.lines, [{ service: 'house_wash', priceInclGst: 450 }])
  const bad = await h.t.decide_approval(BIZ, { approval_id: AP1, decision: 'approve', price_changes: [{ service: 'roof_treatment', price_incl_gst: 300 }] }, h.ctx())
  assert.match(bad.error, /no roof_treatment line/)
})

test('approving a drafted email sends it; the emergency stop approves nothing', async () => {
  const h = setup()
  const r = await h.t.decide_approval(BIZ, { approval_id: AP2, decision: 'approve' }, h.ctx())
  assert.equal(r.status, 'sent')
  assert.deepEqual(h.sentApproved, [AP2])
  const s = setup({ global: { emergency_stop: true } })
  const r2 = await s.t.decide_approval(BIZ, { approval_id: AP2, decision: 'approve' }, s.ctx())
  assert.equal(r2.status, 'not_sent')
  assert.equal(s.decisions.length, 0)
})

test('a declined quote is marked Unsuccessful with a note; booked jobs are left alone', async () => {
  const h = setup()
  const r = await h.t.set_job_status(BIZ, { job_number: '648', status: 'Unsuccessful', reason: 'Doing it himself' }, h.ctx())
  assert.equal(r.status, 'changed')
  assert.equal(h.jobs[J1].status, 'Unsuccessful')
  assert.ok(h.writes.some((w) => w.path === '/note.json' && /Doing it himself/.test(w.body.note)))
  const no = await h.t.set_job_status(BIZ, { job_number: '683', status: 'Unsuccessful', reason: 'x' }, h.ctx())
  assert.match(no.error, /only quotes/)
})

test('booking writes the visit and moves the quote to Work Order; a clash or a full day books nothing', async () => {
  const h = setup()
  const r = await h.t.book_job(BIZ, { job_number: '648', date: '2027-01-08', start_time: '9:00', staff: 'Luca' }, h.ctx())
  assert.equal(r.status, 'booked')
  const act = h.writes.find((w) => w.path === '/jobactivity.json').body
  assert.deepEqual([act.job_uuid, act.staff_uuid, act.start_date, act.end_date], [J1, S1, '2027-01-08 09:00:00', '2027-01-08 11:00:00'])
  assert.equal(h.jobs[J1].status, 'Work Order')
  const again = await h.t.book_job(BIZ, { job_number: '648', date: '2027-01-08' }, h.ctx())
  assert.equal(again.status, 'already_booked')
  const busy = setup({ bookings: [{ job_uuid: J2, staff_uuid: S1, start_date: '2027-01-08 09:30:00', end_date: '2027-01-08 12:00:00' }] })
  const clash = await busy.t.book_job(BIZ, { job_number: '648', date: '2027-01-08', start_time: '10:00', staff: 'Luca' }, busy.ctx())
  assert.equal(clash.status, 'not_booked')
  assert.equal(busy.writes.length, 0)
  // One set of window gear: a window job cannot overlap another window job, even with a free crew member.
  const win = { [J1]: [{ name: 'Exterior Window Cleaning', active: 1 }], [J2]: [{ name: 'Exterior Window Cleaning', active: 1 }] }
  const other = [{ job_uuid: J2, staff_uuid: S2, start_date: '2027-01-08 10:00:00', end_date: '2027-01-08 12:00:00' }]
  const kit = setup({ lines: win, bookings: other })
  const noKit = await kit.t.book_job(BIZ, { job_number: '648', date: '2027-01-08', start_time: '10:00' }, kit.ctx())
  assert.equal(noKit.status, 'not_booked')
  assert.match(noKit.why, /window cleaning equipment is already out on job #683/)
  assert.equal(kit.writes.length, 0)
  const pm = await kit.t.book_job(BIZ, { job_number: '648', date: '2027-01-08' }, kit.ctx())
  assert.deepEqual([pm.status, pm.start], ['booked', '2027-01-08 13:30:00'], 'with no time asked for it takes the afternoon start instead')
  const wash = setup({ lines: { [J2]: win[J2] }, bookings: other })
  assert.equal((await wash.t.book_job(BIZ, { job_number: '648', date: '2027-01-08', start_time: '10:00' }, wash.ctx())).status, 'booked', 'a soft wash can run beside a window job')
  const away = setup({ staffProfiles: [{ staff_key: 's1', display_name: 'Luca Anderson', unavailable_days: ['2027-01-08'], active: true }] })
  const full = await away.t.book_job(BIZ, { job_number: '648', date: '2027-01-08' }, away.ctx())
  assert.equal(full.status, 'not_booked')
  assert.equal(away.writes.length, 0)
})

test('quoting a property needs an email, a street number and a known service, then reports what Radar is doing', async () => {
  const h = setup()
  assert.match((await h.t.quote_property(BIZ, { name: 'Pk', email: '', address: '21 Example Tce', services: ['house_wash'] }, h.ctx())).error, /email/)
  assert.match((await h.t.quote_property(BIZ, { name: 'Pk', email: 'pk@example.test', address: 'Example Tce', services: ['house_wash'] }, h.ctx())).error, /street number/)
  assert.match((await h.t.quote_property(BIZ, { name: 'Pk', email: 'pk@example.test', address: '21 Example Tce', services: ['patio'] }, h.ctx())).error, /at least one service/)
  const r = await h.t.quote_property(BIZ, { name: 'Pk', email: 'PK@example.test', address: '21 Example Tce', services: ['house_wash'], storeys: 2 }, h.ctx())
  assert.equal(r.status, 'still_working')
  assert.equal(h.leads[0].email, 'pk@example.test')
  assert.deepEqual(h.leads[0].requested, ['house_wash'])
  assert.equal(h.leads[0].propertyDetails.storeys, 2)
  assert.match(h.leads[0].key, /^chat:/)
})

test('list_approvals shows prices and message text the owner can act on', async () => {
  const h = setup()
  const r = await h.t.list_approvals(BIZ, {})
  assert.equal(r.waiting.length, 2)
  assert.equal(r.waiting.find((w) => w.approval_id === AP1).total_incl_gst, 413)
  assert.equal(r.waiting.find((w) => w.approval_id === AP2).to, 'jan@example.test')
})
