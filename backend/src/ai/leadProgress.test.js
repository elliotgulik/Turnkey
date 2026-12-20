import test from 'node:test'
import assert from 'node:assert/strict'
import { createLeadProgress, progressFromLog, progressFromApproval, combine } from './leadProgress.js'

test('only successful sends count as progress', () => {
  assert.equal(progressFromLog({ stage: 'email_sent', outcome: 'success', summary: 'questions email sent to a@b.nz through ServiceM8' }), 'contacted')
  assert.equal(progressFromLog({ stage: 'email_sent', outcome: 'success', summary: 'quote email sent to a@b.nz' }), 'quoted')
  assert.equal(progressFromLog({ stage: 'quote_sent', outcome: 'failed' }), null)
  assert.equal(progressFromApproval({ kind: 'email_draft', status: 'executed' }), 'contacted')
  assert.equal(progressFromApproval({ kind: 'quote', status: 'pending' }), null)
  const c = combine([{ jobId: 'j', to: 'contacted', at: '2026-12-19T01:00:00Z', source: 'radar' }, { jobId: 'j', to: 'quoted', at: '2026-12-20T01:00:00Z', source: 'servicem8' }])
  assert.deepEqual(c.get('j'), { to: 'quoted', contactedAt: '2026-12-19T01:00:00Z', quoteSentAt: '2026-12-20T01:00:00Z', sources: ['radar', 'servicem8'] })
  const blank = combine([{ jobId: 'k', to: 'quoted', at: null, source: 'servicem8' }, { jobId: 'k', to: 'contacted', at: '1899-11-29T12:30:00Z', source: 'x' }, { jobId: 'k', to: 'contacted', at: '2026-12-18T01:00:00Z', source: 'approval' }])
  assert.equal(blank.get('k').to, 'quoted'); assert.equal(blank.get('k').contactedAt, '2026-12-18T01:00:00Z'); assert.equal(blank.get('k').quoteSentAt, undefined)
})

function fakeDb(tables) {
  const updates = []
  const from = (name) => {
    const f = []
    const q = {
      select: () => q, eq: (k, v) => (f.push((r) => String(r[k]) === String(v)), q), in: (k, vs) => (f.push((r) => vs.map(String).includes(String(r[k]))), q), gte: () => q, limit: () => q,
      update: (patch) => { q.patch = patch; return q },
      then: (ok) => {
        const rows = (tables[name] || []).filter((r) => f.every((fn) => fn(r)))
        if (q.patch) { updates.push({ name, id: rows[0]?.id, patch: q.patch }); rows.forEach((r) => Object.assign(r, q.patch)) }
        return ok({ data: rows, error: null })
      },
    }
    return q
  }
  return { from, updates }
}

test('moves answered leads out of New with the real send time, leaves the rest', async () => {
  const tables = {
    jobs: [
      { id: 'asked', business_id: 'b', status: 'new', details: {}, created_at: '2026-12-20T09:23:00Z' },
      { id: 'quotedSm8', business_id: 'b', status: 'new', details: { salesHistory: [] }, created_at: '2026-12-20T06:48:00Z' },
      { id: 'blankStamp', business_id: 'b', status: 'new', details: {}, created_at: '2026-12-20T06:00:00Z' },
      { id: 'untouched', business_id: 'b', status: 'new', details: {}, created_at: '2026-12-20T10:00:00Z' },
    ],
    ai_activity_log: [{ business_id: 'b', job_id: 'asked', stage: 'email_sent', outcome: 'success', summary: 'questions email sent to x through ServiceM8', created_at: '2026-12-20T09:23:47Z' }],
    ai_approval_items: [],
    external_object_mappings: [{ business_id: 'b', object_type: 'job', local_id: 'quotedSm8', external_uuid: 'sm8-1' }, { business_id: 'b', object_type: 'job', local_id: 'blankStamp', external_uuid: 'sm8-2' }],
  }
  const db = fakeDb(tables)
  const sm8Request = async (_b, path) => ({ data: path.includes('sm8-1') ? { quote_sent: '1', quote_sent_stamp: '2026-12-20 20:15:00' } : path.includes('sm8-2') ? { quote_sent: '1', quote_sent_stamp: '0000-00-00 00:00:00' } : {} })
  const r = await createLeadProgress({ db, sm8Request, now: () => Date.parse('2026-12-20T11:00:00Z') }).sync('b')
  assert.deepEqual(r.changed.map((c) => [c.jobId, c.to]), [['asked', 'contacted'], ['quotedSm8', 'quoted'], ['blankStamp', 'quoted']])
  assert.equal(tables.jobs.find((j) => j.id === 'blankStamp').details.quoteSentAt, Date.parse('2026-12-20T11:00:00.000Z'), 'a blank ServiceM8 stamp never becomes 1899 (epoch ms, as the app writes it)')
  const asked = tables.jobs.find((j) => j.id === 'asked')
  assert.equal(asked.status, 'contacted'); assert.equal(asked.details.contactedAt, '2026-12-20T09:23:47Z')
  const q = tables.jobs.find((j) => j.id === 'quotedSm8')
  assert.equal(q.status, 'quoted'); assert.equal(q.details.quoteSentAt, Date.parse('2026-12-20T07:15:00.000Z'), 'ServiceM8 wall clock is NZ time')
  assert.equal(q.details.salesHistory[0].automatic, true)
  assert.equal(tables.jobs.find((j) => j.id === 'untouched').status, 'new')
})
