import test from 'node:test'
import assert from 'node:assert/strict'
import { recordFromLeadPayload, intakeIdentity, createLeadConverter } from './leadConversion.js'

const meta = { business_id: 'biz', customer: { name: 'Murti Shah', email: 'm@example.com', phone: '021 555 0000', address: 'Drury', source: 'Meta' }, source: 'meta', requestedServices: ['House wash', { name: 'Gutter cleaning', service_id: 'gutter' }], external_id: 'lg_123', ad_id: '99', form_id: '77', submittedAt: 1797146806000 }
const wix = { business_id: 'biz', customer: { name: 'Alesha Marnewick', email: 'a@example.com', address: '106 Nelson Street, Howick, Auckland', source: 'Wix', timing: 'This month' }, source: 'wix', windowsRequested: true, requestedServices: [], external_id: 'wix_1', submittedAt: 1797140922091 }

test('record shape mirrors the CRM ingest: identity, contact, services, flags', () => {
  const r = recordFromLeadPayload(meta, { leadId: 12, now: () => 1000 })
  assert.equal(r.externalId, 'lg_123'); assert.equal(r.externalSource, 'meta')
  assert.equal(r.name, 'Murti Shah'); assert.equal(r.address, 'Drury'); assert.equal(r.suburb, '')
  assert.equal(r.stage, 'new'); assert.equal(r.total, 0); assert.equal(r.selfPriced, false)
  assert.deepEqual(r.requestedServices, [{ name: 'House wash', service_id: 'housewash' }, { name: 'Gutter cleaning', service_id: 'gutter' }])
  assert.equal(r.metaAdId, '99'); assert.equal(r.metaFormId, '77')
  assert.equal(r.requestSubmittedAt, 1797146806000); assert.equal(r.historicalImport, false)
  assert.equal(r.duetConverted, true, 'marks the row so the jobs trigger does not start a second journey')
  assert.match(r.notes, /Submitted via online quote tool/)
})

test('Wix keeps the full address; windows requests carry the standard note; an intake id is minted when the provider has none', () => {
  const r = recordFromLeadPayload({ ...wix, external_id: undefined }, { leadId: 31 })
  assert.equal(r.address, '106 Nelson Street, Howick, Auckland'); assert.equal(r.suburb, '')
  assert.equal(r.windowsRequested, true); assert.match(r.notes, /separate window cleaning quote/); assert.match(r.notes, /timing: This month/)
  assert.equal(r.externalId, 'intake:31')
  assert.deepEqual(intakeIdentity({ id: 31, payload: { ...wix, external_id: undefined } }), { externalId: 'intake:31', externalSource: 'wix' })
})

test('historical imports keep their original submit time as createdAt', () => {
  const r = recordFromLeadPayload({ ...meta, historicalImport: true }, { leadId: 1, now: () => 5 })
  assert.equal(r.historicalImport, true); assert.equal(r.createdAt, 1797146806000)
})

function fakeDb() {
  const t = { jobs: [], customers: [], leads: [], activity_log: [] }
  const q = (table) => {
    const rows = t[table]; const f = []; let op = 'select', payload = null, single = null
    const get = (r, k) => (k.includes('->>') ? r[k.split('->>')[0]]?.[k.split('->>')[1]] : r[k])
    const self = {
      select() { return self }, insert(v) { op = 'insert'; payload = v; return self }, update(v) { op = 'update'; payload = v; return self }, delete() { op = 'delete'; return self },
      eq(k, v) { f.push((r) => get(r, k) === v); return self }, is(k, v) { f.push((r) => (v === null ? get(r, k) == null : get(r, k) === v)); return self }, limit() { return self },
      or(expr) { f.push((r) => expr.split(',').some((p) => { const [k, o, v] = p.split('.'); const x = get(r, k); return o === 'is' ? x == null : o === 'lt' ? x < v : false })); return self },
      maybeSingle() { single = 'maybe'; return self }, single() { single = 'one'; return self },
      then(res, rej) { return Promise.resolve().then(() => { let data; if (op === 'select') data = rows.filter((r) => f.every((x) => x(r))); else if (op === 'insert') { const row = { id: table.slice(0, 1) + (rows.length + 1), created_at: new Date().toISOString(), ...payload }; rows.push(row); data = [row] } else if (op === 'update') { data = rows.filter((r) => f.every((x) => x(r))); data.forEach((r) => Object.assign(r, payload)) } else { data = []; for (let i = rows.length - 1; i >= 0; i--) if (f.every((x) => x(rows[i]))) data.push(rows.splice(i, 1)[0]) } return single === 'one' ? { data: data[0] || null, error: data[0] ? null : { code: 'PGRST116' } } : single === 'maybe' ? { data: data[0] || null, error: null } : { data, error: null } }).then(res, rej) },
    }
    return self
  }
  return { t, from: q }
}

test('convert creates customer + job once, acks the lead, and dedupes against a job a tab already made', async () => {
  const db = fakeDb()
  db.t.leads.push({ id: 7, business_id: 'biz', payload: meta, acked_at: null, claimed_at: null, created_at: new Date().toISOString() })
  const conv = createLeadConverter({ db, now: () => Date.parse('2026-12-15T20:00:00Z') })
  const r = await conv.convert({ businessId: 'biz', leadRow: db.t.leads[0] })
  assert.equal(r.created, true); assert.equal(db.t.jobs.length, 1); assert.equal(db.t.customers.length, 1)
  assert.equal(db.t.jobs[0].status, 'new'); assert.equal(db.t.jobs[0].details.externalId, 'lg_123'); assert.equal(db.t.jobs[0].details.name, undefined, 'contact fields live on the customer row')
  assert.equal(db.t.customers[0].name, 'Murti Shah')
  assert.ok(db.t.leads[0].acked_at, 'acked so a CRM tab never converts it again')
  assert.deepEqual(r.requested, ['house_wash', 'gutter'])
  // second call: already a job for this identity
  const again = await conv.convert({ businessId: 'biz', leadRow: db.t.leads[0] })
  assert.equal(again.deduped, true); assert.equal(again.jobId, db.t.jobs[0].id); assert.equal(db.t.jobs.length, 1)
})

test('a lead a CRM tab claimed in the last minute is deferred, not converted twice', async () => {
  const db = fakeDb()
  const now = Date.parse('2026-12-15T20:00:00Z')
  db.t.leads.push({ id: 8, business_id: 'biz', payload: wix, acked_at: null, claimed_at: new Date(now - 10000).toISOString(), created_at: new Date(now).toISOString() })
  const conv = createLeadConverter({ db, now: () => now })
  await assert.rejects(conv.convert({ businessId: 'biz', leadRow: db.t.leads[0] }), (e) => e.code === 'LEAD_CLAIMED_ELSEWHERE' && e.retryInMs === 90000)
  assert.equal(db.t.jobs.length, 0)
})
