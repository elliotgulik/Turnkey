import test from 'node:test'
import assert from 'node:assert/strict'
import { createDuetWorker, backoffMs, isAuthFailure, MAX_ATTEMPTS } from './duetWorker.js'

// ---------- a small fake of the Supabase client, including the claim RPCs ----------
function fakeDb(seed = {}) {
  const tables = { ai_lead_events: [], leads: [], jobs: [], customers: [], ai_journeys: [], ai_automation_settings: [], ai_worker_heartbeats: [], ai_activity_log: [], activity_log: [], ...seed }
  let clock = Date.parse('2026-12-15T20:00:00Z')
  const now = () => clock
  const iso = () => new Date(clock).toISOString()
  const rpcs = {
    claim_ai_lead_events({ p_limit }) {
      const due = tables.ai_lead_events.filter((e) => ((['pending', 'failed'].includes(e.state) && Date.parse(e.next_attempt_at) <= clock) || (e.state === 'running' && Date.parse(e.lease_until) < clock)) && e.attempts < MAX_ATTEMPTS)
        .sort((a, b) => (a.origin === 'live' ? 0 : 1) - (b.origin === 'live' ? 0 : 1) || Date.parse(a.created_at) - Date.parse(b.created_at)).slice(0, p_limit)
      for (const e of due) Object.assign(e, { state: 'running', attempts: e.attempts + 1, lease_until: new Date(clock + 300000).toISOString(), lease_token: 'tok' + Math.random(), started_at: e.started_at || iso() })
      return due.map((e) => ({ ...e }))
    },
    claim_due_journeys({ p_business, p_limit }) {
      const due = tables.ai_journeys.filter((j) => j.business_id === p_business && j.next_action_at && Date.parse(j.next_action_at) <= clock && j.waiting_on !== 'approval' && (!j.lease_until || Date.parse(j.lease_until) < clock)).slice(0, p_limit)
      for (const j of due) Object.assign(j, { lease_until: new Date(clock + 300000).toISOString(), lease_token: 'jt' + Math.random() })
      return due.map((j) => ({ ...j }))
    },
  }
  function query(table) {
    const rows = tables[table] || (tables[table] = [])
    const filters = []
    let op = 'select', payload = null, single = false, limitN = null, selectAfter = false
    const match = (r) => filters.every((f) => f(r))
    const q = {
      select(cols) { if (op !== 'select') selectAfter = true; return q }, insert(v) { op = 'insert'; payload = v; return q }, update(v) { op = 'update'; payload = v; return q }, upsert(v, o) { op = 'upsert'; payload = v; q._onConflict = o; return q }, delete() { op = 'delete'; return q },
      eq(k, v) { filters.push((r) => get(r, k) === v); return q }, neq(k, v) { filters.push((r) => get(r, k) !== v); return q }, in(k, vs) { filters.push((r) => vs.includes(get(r, k))); return q }, is(k, v) { filters.push((r) => (v === null ? get(r, k) == null : get(r, k) === v)); return q },
      gte(k, v) { filters.push((r) => get(r, k) >= v); return q }, lte(k, v) { filters.push((r) => get(r, k) <= v); return q }, lt(k, v) { filters.push((r) => get(r, k) < v); return q }, gt(k, v) { filters.push((r) => get(r, k) > v); return q },
      or(expr) { const parts = expr.split(','); filters.push((r) => parts.some((p) => { const [k, o, v] = p.split('.'); const x = get(r, k); if (o === 'is') return x == null; if (o === 'lt') return x < v; if (o === 'gt') return x > v; if (o === 'eq') return String(x) === v; return false })); return q },
      like(k, v) { const re = new RegExp('^' + v.replace(/%/g, '.*') + '$'); filters.push((r) => re.test(String(get(r, k)))); return q }, ilike(k, v) { const re = new RegExp('^' + v.replace(/%/g, '.*') + '$', 'i'); filters.push((r) => re.test(String(get(r, k)))); return q },
      order() { return q }, limit(n) { limitN = n; return q }, maybeSingle() { single = 'maybe'; return q }, single() { single = 'one'; return q },
      then(res, rej) { return Promise.resolve().then(() => run()).then(res, rej) },
    }
    function get(r, k) { if (k.includes('->>')) { const [a, b] = k.split('->>'); return r[a]?.[b] } return r[k] }
    function run() {
      let data
      if (op === 'select') data = rows.filter(match).map((r) => ({ ...r }))
      else if (op === 'insert') { const list = Array.isArray(payload) ? payload : [payload]; data = []; for (const v of list) { const row = { id: v.id || table.slice(0, 2) + (rows.length + 1), created_at: iso(), ...v }; const uq = uniqueKey(table, row); if (uq && rows.some((r) => uniqueKey(table, r) === uq)) return { data: null, error: { code: '23505', message: 'duplicate' } }; rows.push(row); data.push({ ...row }) } }
      else if (op === 'update') { data = []; for (const r of rows) if (match(r)) { Object.assign(r, payload); data.push({ ...r }) } }
      else if (op === 'upsert') { const list = Array.isArray(payload) ? payload : [payload]; data = []; for (const v of list) { const uq = uniqueKey(table, v); const ex = rows.find((r) => (v.id && r.id === v.id) || (uq && uniqueKey(table, r) === uq)); if (ex) { if (!q._onConflict?.ignoreDuplicates) Object.assign(ex, v); data.push({ ...ex }) } else { const row = { id: v.id || table.slice(0, 2) + (rows.length + 1), created_at: iso(), ...v }; rows.push(row); data.push({ ...row }) } } }
      else if (op === 'delete') { data = []; for (let i = rows.length - 1; i >= 0; i--) if (match(rows[i])) data.push(rows.splice(i, 1)[0]) }
      if (limitN != null) data = data.slice(0, limitN)
      if (single === 'one') return data.length ? { data: data[0], error: null } : { data: null, error: { code: 'PGRST116', message: 'no rows' } }
      if (single === 'maybe') return { data: data[0] || null, error: null }
      return { data, error: null }
    }
    return q
  }
  function uniqueKey(table, r) {
    if (table === 'ai_lead_events') return [r.business_id, r.source_table, r.source_id].join('|')
    if (table === 'ai_worker_heartbeats') return r.worker_id
    return null
  }
  return { tables, now, tick: (ms) => { clock += ms }, from: query, rpc: async (name, args) => ({ data: rpcs[name](args), error: null }) }
}

function harness(opts = {}) {
  const db = fakeDb()
  const notifications = [], logs = [], converted = [], leads = []
  const engine = {
    async onInboundLead(businessId, lead) {
      leads.push(lead)
      if (opts.engineFails && opts.engineFails-- > 0) throw Object.assign(new Error('Nominatim 503'), { code: 'PROVIDER_DOWN' })
      if (opts.authFails) throw Object.assign(new Error('Gmail token expired; reconnect the account'), { code: 'EMAIL_NOT_CONNECTED' })
      const j = { id: 'j-' + lead.id, business_id: businessId, state: 'quote_sent', waiting_on: 'customer' }
      db.tables.ai_journeys.push({ ...j, next_action_at: null })
      return { journey: j }
    },
    async tickOne(j) { j.ticked = true; const row = db.tables.ai_journeys.find((x) => x.id === j.id); row.next_action_at = null; row.ticks = (row.ticks || 0) + 1; return true },
  }
  const converter = { async convert({ businessId, leadRow }) { converted.push(leadRow.id); const job = { id: 'job-' + leadRow.id, business_id: businessId, customer_id: 'c1', status: 'new', details: { externalId: `intake:${leadRow.id}`, name: leadRow.payload.customer?.name }, created_at: leadRow.created_at }; db.tables.jobs.push(job); return { jobId: job.id, customerId: 'c1', created: true } } }
  db.tables.ai_automation_settings.push({ business_id: 'biz', automation: 'quote_generation', enabled: true, mode: 'autonomous' })
  const worker = createDuetWorker({
    db, engine, converter, now: db.now, random: () => 0.5, workerId: 'test-worker', pollMs: 1e9, heartbeatMs: 1e9,
    globalControls: async () => ({ emergency_stop: !!opts.stopped }),
    settingsMap: async () => ({ quote_generation: { enabled: opts.quoteDisabled ? false : true } }),
    log: async (biz, e) => { logs.push(e) },
    sendNotification: async (_db, n) => { notifications.push(n) },
  })
  function lead(id, payload = {}, origin = 'live') {
    const created = new Date(db.now() - 1500).toISOString()
    db.tables.leads.push({ id, business_id: 'biz', payload: { business_id: 'biz', customer: { name: 'Sam Lee', email: 'sam@example.com', address: '12 Example Street, Howick' }, source: 'wix', ...payload }, created_at: created, acked_at: null })
    db.tables.ai_lead_events.push({ id: 'ev-' + id, business_id: 'biz', type: 'lead.created', source_table: 'leads', source_id: String(id), lead_id: id, origin, source: 'wix', payload: {}, state: 'pending', attempts: 0, next_attempt_at: created, source_created_at: created, created_at: created })
    return db.tables.ai_lead_events.at(-1)
  }
  return { db, worker, engine, converter, notifications, logs, converted, leads, lead }
}

test('backoff grows with attempts, is jittered and capped at an hour', () => {
  assert.equal(backoffMs(1, () => 1), 15000)
  assert.equal(backoffMs(1, () => 0), 7500)
  assert.equal(backoffMs(3, () => 1), 60000)
  assert.equal(backoffMs(12, () => 1), 3600000)
})

test('credential failures are recognised so they are not retried blindly', () => {
  assert.ok(isAuthFailure({ status: 401 }))
  assert.ok(isAuthFailure({ code: 'EMAIL_NOT_CONNECTED', message: 'x' }))
  assert.ok(!isAuthFailure({ code: 'PROVIDER_DOWN', message: 'Nominatim 503' }))
})

test('a live lead is claimed from the outbox, converted to a job and handed to the journey, with latency recorded', async () => {
  const h = harness()
  const ev = h.lead(101)
  await h.worker.cycle()
  assert.deepEqual(h.converted, [101])
  assert.equal(h.leads[0].id, 'job-101')
  assert.equal(h.leads[0].leadEventId, 'ev-101')
  assert.ok(h.leads[0].leadSavedAt && h.leads[0].processingStartedAt)
  assert.equal(ev.state, 'succeeded')
  assert.equal(ev.journey_id, 'j-job-101')
  assert.equal(ev.job_id, 'job-101')
  assert.equal(ev.lease_until, null)
  assert.equal(h.worker.stats.succeeded, 1)
})

test('duplicate events for the same lead cannot exist, and a redelivered event is a no-op', async () => {
  const h = harness()
  h.lead(5)
  const { error } = await h.db.from('ai_lead_events').insert({ business_id: 'biz', source_table: 'leads', source_id: '5', lead_id: 5, origin: 'live', state: 'pending', attempts: 0, next_attempt_at: new Date().toISOString(), source_created_at: new Date().toISOString() })
  assert.equal(error.code, '23505')
  await h.worker.cycle()
  await h.worker.cycle()
  assert.equal(h.converted.length, 1)
  assert.equal(h.leads.length, 1)
})

test('historical imports and sync mirrors are skipped: no conversion, no journey, no outreach', async () => {
  const h = harness()
  const imp = h.lead(7, { historicalImport: true }, 'import')
  const sync = h.lead(8, {}, 'sync')
  await h.worker.cycle()
  assert.equal(imp.state, 'skipped'); assert.equal(imp.skip_reason, 'historical_import')
  assert.equal(sync.state, 'skipped')
  assert.equal(h.converted.length, 0); assert.equal(h.leads.length, 0)
})

test('emergency stop and a disabled quote automation park the event as skipped with the reason visible', async () => {
  const stopped = harness({ stopped: true })
  const ev = stopped.lead(1)
  await stopped.worker.cycle()
  assert.equal(ev.skip_reason, 'emergency_stop')
  const off = harness({ quoteDisabled: true })
  const ev2 = off.lead(2)
  await off.worker.cycle()
  assert.equal(ev2.skip_reason, 'quote_generation_disabled')
})

test('a worker that died mid-task: the expired lease is reclaimed and the job is not converted twice', async () => {
  const h = harness()
  const ev = h.lead(42)
  // simulate a crash: claimed, converted, then the process died before marking success
  Object.assign(ev, { state: 'running', attempts: 1, lease_until: new Date(h.db.now() + 300000).toISOString(), lease_token: 'dead', started_at: new Date(h.db.now()).toISOString(), job_id: 'job-42' })
  h.db.tables.jobs.push({ id: 'job-42', business_id: 'biz', customer_id: 'c1', status: 'new', details: { externalId: 'intake:42' }, created_at: ev.created_at })
  await h.worker.cycle()
  assert.equal(ev.state, 'running', 'a live lease is respected')
  h.db.tick(301000)
  await h.worker.cycle()
  assert.equal(ev.state, 'succeeded')
  assert.equal(ev.attempts, 2)
  assert.equal(h.converted.length, 0, 'resumed from the job already created; no second conversion')
  assert.equal(h.leads.length, 1)
})

test('provider outage: failed with backoff and jitter, retried when due, succeeds later', async () => {
  const h = harness({ engineFails: 2 })
  const ev = h.lead(9)
  await h.worker.cycle()
  assert.equal(ev.state, 'failed'); assert.equal(ev.attempts, 1); assert.match(ev.last_error, /PROVIDER_DOWN/)
  const wait = Date.parse(ev.next_attempt_at) - h.db.now()
  assert.ok(wait >= 7500 && wait <= 15000, `backoff ${wait}`)
  await h.worker.cycle()
  assert.equal(ev.attempts, 1, 'not due yet')
  h.db.tick(wait + 1)
  await h.worker.cycle()
  assert.equal(ev.state, 'failed'); assert.equal(ev.attempts, 2)
  h.db.tick(60000)
  await h.worker.cycle()
  assert.equal(ev.state, 'succeeded'); assert.equal(ev.attempts, 3)
  assert.equal(h.converted.length, 1, 'conversion happened once; the job was reused on retries')
  assert.ok(h.logs.some((l) => l.stage === 'lead_event_retry'))
})

test('an expired credential stops retrying at once and notifies the owner', async () => {
  const h = harness({ authFails: true })
  const ev = h.lead(3)
  await h.worker.cycle()
  assert.equal(ev.state, 'failed'); assert.equal(ev.attempts, MAX_ATTEMPTS)
  assert.equal(h.notifications.length, 1)
  assert.match(h.notifications[0].title, /reconnected account/)
  h.db.tick(3600000 * 2)
  await h.worker.cycle()
  assert.equal(h.leads.length, 1, 'dead events are not claimed again')
})

test('due journeys are claimed with a lease, ticked once and released', async () => {
  const h = harness()
  h.db.tables.ai_journeys.push({ id: 'jA', business_id: 'biz', state: 'quote_sent', waiting_on: 'customer', next_action_at: new Date(h.db.now() - 1000).toISOString() })
  h.db.tables.ai_journeys.push({ id: 'jB', business_id: 'biz', state: 'quoting', waiting_on: 'approval', next_action_at: new Date(h.db.now() - 1000).toISOString() })
  await h.worker.cycle()
  const a = h.db.tables.ai_journeys.find((j) => j.id === 'jA'), b = h.db.tables.ai_journeys.find((j) => j.id === 'jB')
  assert.equal(a.ticks, 1); assert.equal(a.lease_until, null)
  assert.equal(b.ticks, undefined, 'journeys waiting on approval are never ticked')
  await h.worker.cycle()
  assert.equal(a.ticks, 1, 'next_action_at cleared; not ticked again')
})

test('wake() runs a cycle immediately and heartbeats are written', async () => {
  const h = harness()
  const ev = h.lead(55)
  assert.equal(h.worker.wake(), true)
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setTimeout(r, 5))
  assert.equal(ev.state, 'succeeded')
  await h.worker.heartbeat()
  assert.equal(h.db.tables.ai_worker_heartbeats.length, 1)
  assert.equal(h.db.tables.ai_worker_heartbeats[0].worker_id, 'test-worker')
  assert.equal(h.db.tables.ai_worker_heartbeats[0].stats.succeeded, 1)
})
