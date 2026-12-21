import test from 'node:test'
import assert from 'node:assert/strict'
import { createRepliedBadge, repliedState, BADGE_NAME } from './repliedBadge.js'

const A = '11111111-1111-1111-1111-111111111111' // answered
const B = '22222222-2222-2222-2222-222222222222' // customer wrote last
const C = '33333333-3333-3333-3333-333333333333' // only an automated follow-up after the customer
const BADGE = '99999999-9999-9999-9999-999999999999'
const OTHER = '88888888-8888-8888-8888-888888888888'

const inbound = [
  { related_object_uuid: A, from_email: 'a@example.com', timestamp: '2026-12-20 09:00:00' },
  { related_object_uuid: B, from_email: 'b@example.com', timestamp: '2026-12-21 08:00:00' },
  { related_object_uuid: C, from_email: 'c@example.com', timestamp: '2026-12-20 09:00:00' },
]
const outbound = [
  { related_object_uuid: A, subject: 'Re: your quote', timestamp: '2026-12-20 10:00:00' },
  { related_object_uuid: B, subject: 'Re: your quote', timestamp: '2026-12-20 10:00:00' },
  { related_object_uuid: C, subject: 'Quote Follow Up', timestamp: '2026-12-21 10:00:00' },
]

test('a job is answered only when a real email went out after the customer\'s latest', () => {
  const s = repliedState(inbound, outbound, '2026-12-01 00:00:00')
  assert.equal(s.get(A), true)
  assert.equal(s.get(B), false)
  assert.equal(s.get(C), false, 'an automated follow-up is not an answer')
  assert.equal(repliedState(inbound, outbound, '2026-12-21 00:00:00').has(A), false, 'old emails are left alone')
})

function harness({ badges = { [A]: [OTHER], [B]: [BADGE, OTHER], [C]: [] }, catalog = [{ uuid: BADGE, name: BADGE_NAME, active: 1 }] } = {}) {
  const calls = []
  const readList = async (b, path) => path.startsWith('/badge.json') ? catalog : path.includes('inbound') ? inbound : outbound
  const request = async (b, path, opts) => {
    calls.push({ path, opts })
    if (path === '/badge.json') { catalog.push({ uuid: opts.body.uuid, name: opts.body.name, active: 1 }); return {} }
    const id = path.match(/\/job\/(.+)\.json/)[1]
    if (opts?.method === 'POST') { badges[id] = JSON.parse(opts.body.badges); return {} }
    return { data: { uuid: id, badges: JSON.stringify(badges[id]) } }
  }
  const rb = createRepliedBadge({ readList, request, wall: () => '2026-12-01 00:00:00' })
  return { rb, calls, badges, catalog }
}

test('adds the badge to answered jobs, removes it when the customer writes again, keeps other badges', async () => {
  const h = harness()
  const r = await h.rb.sync('biz')
  assert.deepEqual({ added: r.added, removed: r.removed }, { added: 1, removed: 1 })
  assert.deepEqual(h.badges[A], [OTHER, BADGE])
  assert.deepEqual(h.badges[B], [OTHER])
  assert.deepEqual(h.badges[C], [])
})

test('a second sweep with nothing changed touches no job', async () => {
  const h = harness()
  await h.rb.sync('biz')
  const before = h.calls.length
  const r = await h.rb.sync('biz')
  assert.equal(h.calls.length, before)
  assert.deepEqual({ added: r.added, removed: r.removed }, { added: 0, removed: 0 })
})

test('creates the badge once when ServiceM8 has none', async () => {
  const h = harness({ catalog: [] })
  await h.rb.sync('biz')
  assert.equal(h.calls.filter((c) => c.path === '/badge.json').length, 1)
  assert.equal(h.catalog[0].name, BADGE_NAME)
  assert.equal(h.badges[A].length, 2)
})
