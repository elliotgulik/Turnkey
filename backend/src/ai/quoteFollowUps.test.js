import test from 'node:test'
import assert from 'node:assert/strict'
import { createQuoteFollowUps, followUpSteps, dueStep, fromWall, sm8Wall } from './quoteFollowUps.js'

const A = '11111111-1111-1111-1111-111111111111' // quote 4 days old (step 2 due)
const B = '22222222-2222-2222-2222-222222222222' // customer replied
const C = '33333333-3333-3333-3333-333333333333' // sent with the Send Quote button: ServiceM8 follows it up
const D = '44444444-4444-4444-4444-444444444444' // job no longer at Quote
const E = '55555555-5555-5555-5555-555555555555' // quote 12 hours old: nothing due
const NOW = Date.parse('2026-12-20T00:00:00Z') // 1 pm in Auckland (NZDT)
const wall = (daysAgo) => sm8Wall(NOW - daysAgo * 86400000)

function fakeDb() {
  const items = []
  const from = (table) => {
    let mode = 'select', patch = null
    const f = []
    const api = {
      select: () => api,
      update: (p) => { mode = 'update'; patch = p; return api },
      eq: (k, v) => { f.push((r) => r[k] === v); return api },
      in: (k, vs) => { f.push((r) => vs.includes(r[k])); return api },
      then: (res, rej) => {
        const rows = table === 'ai_approval_items' ? items.filter((r) => f.every((fn) => fn(r))) : []
        if (mode === 'update') rows.forEach((r) => Object.assign(r, patch))
        return Promise.resolve({ data: rows, error: null }).then(res, rej)
      },
    }
    return api
  }
  return { from, items }
}

function harness({ action = 'approve', now = NOW, settings = {} } = {}) {
  const db = fakeDb(), sent = [], logs = [], jobReads = []
  const jobs = {
    [A]: { uuid: A, active: 1, status: 'Quote', generated_job_id: '763', company_name: 'Shaireen', quote_sent: true, quote_sent_stamp: '0000-00-00 00:00:00' },
    [B]: { uuid: B, active: 1, status: 'Quote', generated_job_id: '764', quote_sent: true, quote_sent_stamp: '0000-00-00 00:00:00' },
    [C]: { uuid: C, active: 1, status: 'Quote', generated_job_id: '731', quote_sent: true, quote_sent_stamp: '2026-12-16 18:09:33' },
    [D]: { uuid: D, active: 1, status: 'Work Order', generated_job_id: '765', quote_sent: true, quote_sent_stamp: '0000-00-00 00:00:00' },
    [E]: { uuid: E, active: 1, status: 'Quote', generated_job_id: '766', quote_sent: true, quote_sent_stamp: '0000-00-00 00:00:00' },
  }
  const outbound = [
    { uuid: 'e1', related_object_uuid: A, subject: 'Nova Exterior Quote 31A Martin rd Manurewa', timestamp: wall(4) },
    { uuid: 'e1b', related_object_uuid: A, subject: 'Re: something else', timestamp: wall(1) },
    { uuid: 'e2', related_object_uuid: B, subject: 'Nova Exterior Quote 3/19 Korimako Avenue', timestamp: wall(4) },
    { uuid: 'e3', related_object_uuid: C, subject: 'Nova Exterior Quote 22 William Denny Avenue', timestamp: wall(4) },
    { uuid: 'e4', related_object_uuid: D, subject: 'Nova Exterior Quote 4 Daffodil Street', timestamp: wall(4) },
    { uuid: 'e5', related_object_uuid: E, subject: 'Nova Exterior Quote 1 Kearns Drive', timestamp: wall(0.5) },
    { uuid: 'old', related_object_uuid: 'x', subject: 'Nova Exterior Quote old', timestamp: wall(40) },
  ]
  const inbound = [{ uuid: 'i1', related_object_uuid: B, from_email: 'p@example.com', timestamp: wall(2) }]
  const readList = async (biz, path) => {
    const p = decodeURIComponent(path)
    if (p.startsWith('/email.json')) return /direction eq outbound/.test(p) ? outbound : inbound
    if (p.startsWith('/jobcontact.json')) { const id = p.match(/job_uuid eq '([^']+)'/)[1]; return [{ type: 'JOB', first: id === A ? 'Shaireen' : 'Pat', email: `${id.slice(0, 4)}@example.com` }] }
    return []
  }
  const sm8Request = async (biz, path) => { const id = path.match(/\/job\/([^.]+)\.json/)[1]; jobReads.push(id); return { data: jobs[id] } }
  const email = { send: async (m) => { sent.push(m); return { via: 'servicem8' } } }
  const gate = async () => ({ action, reasons: action === 'approve' ? ['Draft Only mode'] : [] })
  const enqueueApproval = async (biz, item) => {
    if (db.items.some((r) => r.idempotency_key === item.idempotency_key)) return { duplicate: true }
    db.items.push({ business_id: biz, status: 'pending', ...item }); return { id: `a${db.items.length}` }
  }
  const f = createQuoteFollowUps({ db, readList, sm8Request, email, gate, enqueueApproval, senderName: async () => 'Anton', log: async (b, e) => { logs.push(e) }, settings: async () => settings, now: () => now })
  return { f, db, sent, logs, jobReads, outbound }
}

test('steps: wording for days 1, 3, 7 and 14 (day 14 drafted 21 Dec 2026)', () => {
  const s = followUpSteps({})
  assert.deepEqual(s.map((x) => [x.step, x.days, x.enabled]), [[1, 1, true], [2, 3, true], [3, 7, true], [4, 14, true]])
  assert.match(s[3].body, /last check-in/)
  assert.match(s[0].body, /just checking you received our quote/)
  assert.equal(s[2].subject, 'RE: Your Quote from NZ Nova Exterior (Ref #{{job_number}})')
  const custom = followUpSteps({ steps: [{ step: 4, subject: 'Your quote', body: 'Hi {{first_name}}, last one.' }, { step: 2, enabled: false }] })
  assert.equal(custom[3].enabled, true); assert.equal(custom[1].enabled, false)
})

test('dueStep: the latest step that is due, none before day 1', () => {
  const s = followUpSteps({})
  assert.equal(dueStep(s, NOW - 0.5 * 86400000, NOW), null)
  assert.equal(dueStep(s, NOW - 4 * 86400000, NOW).step, 2)
  assert.equal(dueStep(s, NOW - 10 * 86400000, NOW).step, 3)
  assert.equal(dueStep(s, NOW - 20 * 86400000, NOW).step, 4)
})

test('fromWall reads ServiceM8 Auckland wall time back to the same instant', () => {
  for (const t of [NOW, Date.parse('2026-07-01T05:30:00Z')]) assert.equal(fromWall(sm8Wall(t)), t)
})

test('Draft mode: one follow-up per due quote parks for approval; replied, ServiceM8-followed, booked and young quotes are left alone', async () => {
  const { f, db, sent, jobReads } = harness({ settings: { autoSend: false } })
  const r = await f.scan('b')
  const by = Object.fromEntries(r.results.map((x) => [x.job, x.outcome]))
  assert.deepEqual(by, { [A]: 'approval', [B]: 'customer_replied', [C]: 'servicem8_automation', [D]: 'status_work_order', [E]: 'not_due' })
  assert.equal(sent.length, 0)
  assert.equal(db.items.length, 1)
  const it = db.items[0]
  assert.equal(it.idempotency_key, `quote_followup:${A}:2:202612161300`); assert.equal(it.kind, 'email_draft'); assert.equal(it.automation, 'quote_followups')
  assert.equal(it.payload.to, '1111@example.com'); assert.equal(it.payload.subject, 'Your Quote from Nova Exterior')
  assert.match(it.payload.bodyText, /^Hi Shaireen,\n\nJust following up on your quote/); assert.match(it.payload.bodyText, /Regards,\nAnton$/)
  assert.deepEqual(it.payload.servicem8, { jobUuid: A, jobNumber: '763', kind: 'quote_followup', step: 2 })
  // A second sweep does not add another, and does not re-read jobs already settled.
  jobReads.length = 0
  const again = await f.scan('b'); assert.equal(db.items.length, 1)
  assert.equal(again.results.find((x) => x.job === C).outcome, 'servicem8_automation')
  assert.deepEqual(jobReads.filter((x) => x === C || x === D), [])
})

test('a later step replaces an earlier draft nobody sent', async () => {
  const h = harness({ settings: { autoSend: false } })
  h.db.items.push({ business_id: 'b', status: 'pending', idempotency_key: `quote_followup:${A}:1` })
  await h.f.scan('b')
  assert.equal(h.db.items.find((x) => x.idempotency_key.endsWith(':1')).status, 'expired')
  assert.equal(h.db.items.find((x) => x.idempotency_key.endsWith(':2:202612161300')).status, 'pending')
})

test('autonomous: sends through the email router on the job within 8 am to 7 pm, and records it', async () => {
  const h = harness({ action: 'execute' })
  await h.f.scan('b')
  assert.equal(h.sent.length, 1)
  assert.deepEqual({ to: h.sent[0].to, jobUuid: h.sent[0].jobUuid, kind: h.sent[0].kind, key: h.sent[0].idempotencyKey }, { to: '1111@example.com', jobUuid: A, kind: 'quote_followup', key: `quote_followup:${A}:2:202612161300` })
  assert.equal(h.db.items[0].status, 'executed')
  const night = harness({ action: 'execute', now: Date.parse('2026-12-20T10:00:00Z') }) // 11 pm in Auckland
  const r = await night.f.scan('b')
  assert.equal(night.sent.length, 0); assert.equal(r.results.find((x) => x.job === A).outcome, 'waiting_for_hours')
})

test('dry run reports the message and changes nothing; switched off does nothing', async () => {
  const h = harness()
  const r = await h.f.scan('b', { dryRun: true, jobUuids: [A] })
  assert.equal(r.results.length, 1); assert.equal(r.results[0].outcome, 'would_send'); assert.match(r.results[0].bodyText, /Hi Shaireen/)
  assert.equal(h.db.items.length, 0)
  assert.equal((await harness({ settings: { enabled: false } }).f.scan('b')).off, true)
})

test('never two of our emails to one customer within 20 hours', async () => {
  const h = harness({ action: 'execute' })
  // We emailed job A two hours ago (a reply, or the previous follow-up sent late): step 2 waits.
  h.outbound.push({ uuid: 'recent', related_object_uuid: A, subject: 'Your Quote from Nova Exterior', timestamp: wall(2 / 24) })
  const r = await h.f.scan('b')
  assert.equal(r.results.find((x) => x.job === A).outcome, 'too_soon')
  assert.equal(h.sent.filter((m) => m.jobUuid === A).length, 0)
})

test('follow-ups send without approval by default (Elliot, 22 Dec 2026); blocked and shadow still hold them', async () => {
  const h = harness({ action: 'approve' })
  const r = await h.f.scan('b')
  assert.equal(r.results.find((x) => x.job === A).outcome, 'sent'); assert.equal(h.sent.length, 1)
  assert.equal(h.db.items[0].status, 'executed')
  for (const action of ['blocked', 'shadow']) {
    const held = harness({ action })
    await held.f.scan('b')
    assert.equal(held.sent.length, 0, action)
  }
})

test('drafts left waiting from before are released: the due step sends, earlier ones are closed', async () => {
  const h = harness()
  h.db.items.push({ business_id: 'b', status: 'pending', idempotency_key: `quote_followup:${A}:1` })
  h.db.items.push({ business_id: 'b', status: 'pending', idempotency_key: `quote_followup:${A}:2` })
  await h.f.scan('b')
  assert.equal(h.sent.length, 1)
  assert.equal(h.db.items.find((x) => x.idempotency_key.endsWith(':1')).status, 'expired')
  assert.equal(h.db.items.find((x) => x.idempotency_key.endsWith(':2')).status, 'executed')
  await h.f.scan('b'); assert.equal(h.sent.length, 1)
  const rejected = harness()
  rejected.db.items.push({ business_id: 'b', status: 'rejected', idempotency_key: `quote_followup:${A}:2` })
  await rejected.f.scan('b'); assert.equal(rejected.sent.length, 0)
})

test('a revised quote starts its own sequence; a send whose record was lost is not repeated', async () => {
  // Records from following up an earlier quote on this job (written before the latest quote email) do not count.
  const h = harness()
  h.db.items.push({ business_id: 'b', status: 'executed', idempotency_key: `quote_followup:${A}:2`, created_at: '2026-12-01T00:00:00Z' })
  await h.f.scan('b')
  assert.equal(h.sent.length, 1, 'the revised quote still gets its follow-up')
  // A record written after the latest quote email does count, whichever key form it has.
  const cur = harness()
  cur.db.items.push({ business_id: 'b', status: 'executed', idempotency_key: `quote_followup:${A}:2`, created_at: '2099-01-01T00:00:00Z' })
  await cur.f.scan('b')
  assert.equal(cur.sent.length, 0)
})
