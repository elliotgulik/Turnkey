import test from 'node:test'
import assert from 'node:assert/strict'
import { createExternalAutomations, cleanItem, stillDesired } from './externalAutomations.js'

function fakeDb() {
  const rows = []
  const from = () => {
    let mode = 'select', patch = null, single = false
    const f = []
    const api = {
      select: () => api, order: () => api,
      update: (p) => { mode = 'update'; patch = p; return api },
      delete: () => { mode = 'delete'; return api },
      upsert: (r) => { const i = rows.findIndex((x) => x.business_id === r.business_id && x.source === r.source && x.id === r.id); if (i >= 0) Object.assign(rows[i], r); else rows.push({ desired: {}, ...r }); return Promise.resolve({ data: null, error: null }) },
      eq: (k, v) => { f.push((r) => r[k] === v); return api },
      neq: (k, v) => { f.push((r) => JSON.stringify(r[k]) !== v); return api },
      in: (k, vs) => { f.push((r) => vs.includes(r[k])); return api },
      maybeSingle: () => { single = true; return api },
      then: (res, rej) => {
        const hit = rows.filter((r) => f.every((fn) => fn(r)))
        if (mode === 'update') hit.forEach((r) => Object.assign(r, patch))
        if (mode === 'delete') hit.forEach((r) => rows.splice(rows.indexOf(r), 1))
        return Promise.resolve({ data: single ? (hit[0] || null) : hit, error: null }).then(res, rej)
      },
    }
    return api
  }
  return { from, rows }
}
const task = (o = {}) => ({ id: 'trig_1', name: 'Nightly email recap', schedule: '0 18 * * *', enabled: true, status: 'Active', prompt: 'Summarise today\'s emails for the owners.', ...o })

test('cleanItem keeps known fields, clips, and refuses ids that are not plain', () => {
  assert.equal(cleanItem({ id: 'a b' }), null); assert.equal(cleanItem({}), null)
  const c = cleanItem({ id: 'trig_1', name: 'x'.repeat(500), last_run_at: 'nonsense', extra: 1 })
  assert.equal(c.name.length, 200); assert.equal(c.last_run_at, null); assert.equal('extra' in c, false); assert.equal(c.enabled, true)
})

test('stillDesired drops what the task already is', () => {
  assert.deepEqual(stillDesired({ enabled: false, schedule: '0 9 * * *', junk: 1 }, { enabled: false, schedule: '0 8 * * *' }), { schedule: '0 9 * * *' })
})

test('a switch in Radar is recorded as a request, shown as pending, and cleared when Claude reports it applied', async () => {
  const db = fakeDb(); const a = createExternalAutomations({ db })
  await a.sync('b', { source: 'claude_cloud', items: [task()] })
  const r = await a.request('b', 'u', 'claude_cloud', 'trig_1', { enabled: false })
  assert.equal(r.pending, true); assert.deepEqual(r.desired, { enabled: false })
  assert.equal((await a.list('b')).items[0].enabled, true) // not claimed as off until Claude says so
  assert.equal((await a.list('b')).items[0].pending, true)
  assert.deepEqual((await a.requests('b')).requests.map((x) => x.change), [{ enabled: false }])
  // A status-only sync that still reads "on" keeps the request waiting and keeps the prompt.
  await a.sync('b', { source: 'claude_cloud', items: [task({ prompt: undefined })] })
  assert.equal(db.rows[0].prompt, task().prompt); assert.deepEqual(db.rows[0].desired, { enabled: false })
  const s = await a.sync('b', { source: 'claude_cloud', items: [task({ enabled: false, status: 'Paused' })] })
  assert.equal(s.applied, 1); assert.deepEqual(db.rows[0].desired, {}); assert.equal((await a.requests('b')).requests.length, 0)
})

test('switching back before a sync withdraws the request; edits are validated', async () => {
  const db = fakeDb(); const a = createExternalAutomations({ db })
  await a.sync('b', { source: 'claude_cloud', items: [task()] })
  await a.request('b', 'u', 'claude_cloud', 'trig_1', { enabled: false })
  assert.equal((await a.request('b', 'u', 'claude_cloud', 'trig_1', { enabled: true })).pending, false)
  await assert.rejects(a.request('b', 'u', 'claude_cloud', 'trig_1', { schedule: 'every day' }), /five cron fields/)
  await assert.rejects(a.request('b', 'u', 'claude_cloud', 'trig_1', { prompt: 'hi' }), /too short/)
  await assert.rejects(a.request('b', 'u', 'claude_cloud', 'nope', { enabled: false }), /Unknown automation/)
  assert.deepEqual((await a.request('b', 'u', 'claude_cloud', 'trig_1', { schedule: '30 7 * * 1-5', prompt: 'Summarise today\'s emails, shorter.' })).desired, { prompt: 'Summarise today\'s emails, shorter.', schedule: '30 7 * * 1-5' })
  assert.equal((await a.request('b', 'u', 'claude_cloud', 'trig_1', { cancel: true })).pending, false)
})

test('reference-only rows cannot be changed from Radar; a complete sync removes tasks that no longer exist; other businesses are untouched', async () => {
  const db = fakeDb(); const a = createExternalAutomations({ db })
  await a.sync('b', { source: 'servicem8', items: [{ id: 'booking-reminder', name: 'Booking reminder text', editable: false }] })
  await assert.rejects(a.request('b', 'u', 'servicem8', 'booking-reminder', { enabled: false }), /its own system/)
  await a.sync('b', { source: 'claude_cloud', items: [task(), task({ id: 'trig_2' })] })
  await a.sync('other', { source: 'claude_cloud', items: [task({ id: 'trig_9' })] })
  const s = await a.sync('b', { source: 'claude_cloud', items: [task()], complete: true })
  assert.equal(s.removed, 1)
  assert.deepEqual(db.rows.filter((r) => r.business_id === 'b' && r.source === 'claude_cloud').map((r) => r.id), ['trig_1'])
  assert.equal(db.rows.some((r) => r.business_id === 'other'), true)
})
