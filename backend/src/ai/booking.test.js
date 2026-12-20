import test from 'node:test'
import assert from 'node:assert/strict'
import { createBookingWriter, wallClock, overlaps } from './sm8Booking.js'
import { gateAction, readiness, DEFAULT_RULES } from './automationPolicy.js'

// Minimal query-builder fake for the tables the writer touches.
function fakeDb(state) {
  const tables = state.tables
  function q(table) {
    const f = { filters: [], op: null }
    const api = {
      select() { return api }, maybeSingle() { f.single = true; return api }, single() { f.single = true; return api },
      eq(k, v) { f.filters.push((r) => String(r[k]) === String(v)); return api }, in(k, vs) { f.filters.push((r) => vs.includes(r[k])); return api }, like(k, pat) { const p = pat.replace('%', ''); f.filters.push((r) => String(r[k]).startsWith(p)); return api },
      insert(row) { f.op = ['insert', row]; return api }, update(patch) { f.op = ['update', patch]; return api },
      then(res, rej) { return Promise.resolve().then(() => run()).then(res, rej) },
    }
    function run() {
      const rows = tables[table] ||= []
      if (f.op?.[0] === 'insert') {
        const row = { id: `${table}-${rows.length + 1}`, ...f.op[1] }
        if (table === 'ai_bookings') {
          if (rows.some((r) => r.idempotency_key === row.idempotency_key)) return { data: null, error: { code: '23505', message: 'dup key' } }
          if (rows.some((r) => r.staff_key === row.staff_key && r.start_utc === row.start_utc && ['reserved', 'written', 'confirmed'].includes(r.status))) return { data: null, error: { code: '23505', message: 'double booking' } }
        }
        rows.push(row); return { data: f.single ? row : [row], error: null }
      }
      const matched = rows.filter((r) => f.filters.every((fn) => fn(r)))
      if (f.op?.[0] === 'update') { matched.forEach((r) => Object.assign(r, f.op[1])); return { data: matched, error: null } }
      return { data: f.single ? matched[0] || null : matched, error: null }
    }
    return api
  }
  return { from: q }
}

function setup({ existingActivities = [], failWrite = false, sm8Down = false } = {}) {
  const state = { tables: { external_object_mappings: [{ business_id: 'biz', connection_generation: 1, object_type: 'job', local_id: 'job1', external_uuid: 'sm8-job-1', synced_at: '2026-12-01T00:00:00Z' }], jobs: [{ id: 'job1', business_id: 'biz', status: 'quoted', details: {} }], ai_bookings: [] } }
  const posts = []
  const sm8 = {
    async connection() { return { generation: 1 } },
    async request(biz, path, opts = {}) {
      if (sm8Down) throw new Error('503')
      if (path.startsWith('/vendor.json')) return { data: [{ timezone_name: 'Pacific/Auckland' }] }
      if (path.startsWith('/jobactivity.json?')) return { data: existingActivities }
      if (path.startsWith('/jobactivity') && opts.method === 'POST') { if (failWrite) throw new Error('500'); posts.push({ path, body: opts.body }); return { data: {}, recordUuid: 'act-' + posts.length } }
      throw new Error('unexpected ' + path)
    },
  }
  const writer = createBookingWriter({ db: fakeDb(state), sm8 })
  const slot = { startUtc: '2026-12-16T20:00:00.000Z', endUtc: '2026-12-16T23:00:00.000Z', staffIds: ['servicem8:11111111-1111-4111-8111-111111111111', 'servicem8:22222222-2222-4222-8222-222222222222'] }
  return { writer, state, posts, slot }
}

test('wall clock conversion is Auckland local time (NZDT in December)', () => {
  assert.equal(wallClock('2026-12-16T20:00:00.000Z'), '2026-12-17 09:00:00')
  assert.equal(wallClock('2026-07-01T21:00:00.000Z'), '2026-07-02 09:00:00')
  assert.equal(overlaps(0, 10, 10, 20), false)
  assert.equal(overlaps(0, 10, 9, 20), true)
})

test('writes one scheduled activity per crew member and mirrors the booking on the TurnKey job', async () => {
  const { writer, state, posts, slot } = setup()
  const r = await writer.create({ businessId: 'biz', journeyId: 'j1', jobId: 'job1', customerId: 'c1', slot, job: {} })
  assert.equal(r.ok, true)
  assert.equal(posts.length, 2)
  assert.equal(posts[0].body.start_date, '2026-12-17 09:00:00')
  assert.equal(posts[0].body.activity_was_scheduled, 1)
  assert.equal(posts[0].body.job_uuid, 'sm8-job-1')
  assert.ok(state.tables.ai_bookings.every((b) => b.status === 'written'))
  assert.equal(state.tables.jobs[0].status, 'scheduled')
  assert.equal(state.tables.jobs[0].scheduled_date, '2026-12-17')
  // Retry after a crash is a no-op.
  const again = await writer.create({ businessId: 'biz', journeyId: 'j1', jobId: 'job1', customerId: 'c1', slot, job: {} })
  assert.equal(again.duplicate, true)
  assert.equal(posts.length, 2)
})

test('a live ServiceM8 clash rejects the slot and releases the reservation', async () => {
  const { writer, state, posts, slot } = setup({ existingActivities: [{ uuid: 'other', start_date: '2026-12-17 10:00:00', end_date: '2026-12-17 12:00:00' }] })
  const r = await writer.create({ businessId: 'biz', journeyId: 'j1', jobId: 'job1', slot, job: {} })
  assert.equal(r.ok, false); assert.equal(r.reason, 'slot_taken'); assert.equal(r.clashWith, 'other')
  assert.equal(posts.length, 0)
  assert.ok(state.tables.ai_bookings.every((b) => b.status === 'cancelled'))
})

test('two journeys cannot reserve the same crew at the same start', async () => {
  const { writer, slot } = setup()
  const a = await writer.create({ businessId: 'biz', journeyId: 'j1', jobId: 'job1', slot, job: {} })
  const b = await writer.create({ businessId: 'biz', journeyId: 'j2', jobId: 'job1', slot, job: {} })
  assert.equal(a.ok, true); assert.equal(b.ok, false); assert.equal(b.reason, 'slot_taken')
})

test('ServiceM8 write failure leaves a failed reservation and throws a retryable error', async () => {
  const { writer, state, slot } = setup({ failWrite: true })
  await assert.rejects(() => writer.create({ businessId: 'biz', journeyId: 'j1', jobId: 'job1', slot, job: {} }), /will be retried/)
  assert.ok(state.tables.ai_bookings.some((b) => b.status === 'failed'))
  assert.equal(state.tables.jobs[0].status, 'quoted', 'job never marked scheduled')
})

test('missing ServiceM8 job (handoff pending) is a retryable non-booking', async () => {
  const { writer, state, slot } = setup()
  state.tables.external_object_mappings[0].synced_at = null
  const r = await writer.create({ businessId: 'biz', journeyId: 'j1', jobId: 'job1', slot, job: {} })
  assert.equal(r.ok, false); assert.equal(r.reason, 'servicem8_job_pending'); assert.equal(r.retry, true)
})

test('cancel deactivates only this journey’s activities', async () => {
  const { writer, state, posts, slot } = setup()
  await writer.create({ businessId: 'biz', journeyId: 'j1', jobId: 'job1', slot, job: {} })
  const r = await writer.cancel({ businessId: 'biz', journeyId: 'j1', booking: { jobId: 'job1' }, reason: 'test' })
  assert.equal(r.cancelled, 2)
  assert.ok(posts.slice(2).every((p) => p.body.active === 0 && /act-\d\.json$/.test(p.path)))
  assert.equal(state.tables.jobs[0].scheduled_date, null)
})

test('gateAction adds live-activation, uncertainty, validation and spend checks on top of decide()', () => {
  const setting = { enabled: true, mode: 'autonomous', autonomous_unlocked: true, rules: {} }
  const base = { setting, confidence: 0.95, category: 'quote_request', step: 'send_quote', valueInclGst: 800 }
  const notLive = gateAction({ ...base, global: { shadow_mode: false, live_actions_enabled: false } })
  assert.equal(notLive.action, 'approve'); assert.match(notLive.reasons.join(), /not been activated/)
  const live = { shadow_mode: false, live_actions_enabled: true, monthly_spend_limit_nzd: 60 }
  assert.equal(gateAction({ ...base, global: live, measurement: { validationBacked: true } }).action, 'execute')
  assert.match(gateAction({ ...base, global: live, measurement: { validationBacked: false } }).reasons.join(), /not been demonstrated/)
  assert.match(gateAction({ ...base, global: live, uncertaintyPct: 22, measurement: { validationBacked: true } }).reasons.join(), /uncertainty/)
  assert.match(gateAction({ ...base, global: live, spend: { monthNzd: 61 }, measurement: { validationBacked: true } }).reasons.join(), /spend limit/)
  assert.match(gateAction({ ...base, global: live, env: { liveLock: true }, measurement: { validationBacked: true } }).reasons.join(), /locked/)
  assert.equal(DEFAULT_RULES.maxAutoUncertaintyPct, 15)
})

test('an autonomous quote follow-up sends without the wider live-actions activation, but still honours stop, shadow and lock', () => {
  const setting = { enabled: true, mode: 'autonomous', autonomous_unlocked: true, rules: {} }
  const base = { setting, confidence: 0.95, step: 'quote_followup', kind: 'email' }
  assert.equal(gateAction({ ...base, global: { shadow_mode: false, live_actions_enabled: false } }).action, 'execute')
  assert.equal(gateAction({ ...base, global: { shadow_mode: false, live_actions_enabled: false }, setting: { ...setting, mode: 'draft' } }).action, 'approve')
  assert.equal(gateAction({ ...base, global: { emergency_stop: true } }).action, 'blocked')
  assert.notEqual(gateAction({ ...base, global: { shadow_mode: true } }).action, 'execute')
  assert.match(gateAction({ ...base, global: {}, env: { liveLock: true } }).reasons.join(), /locked/)
  // Other steps still need the owner's activation.
  assert.match(gateAction({ ...base, step: 'answer_question', global: {} }).reasons.join(), /not been activated/)
})

test('readiness lists every blocker between now and autonomous operation', () => {
  const r = readiness({ global: { emergency_stop: false, shadow_mode: true, live_actions_enabled: false }, settings: { email_assistant: { enabled: true, mode: 'assisted' } }, env: { anthropicKey: true, linzKey: false }, senderConnected: true, servicem8Connected: true, staffProfiles: 0, validation: { evaluated: false } })
  assert.equal(r.ready, false)
  const keys = r.blockers.map((b) => b.key)
  assert.ok(keys.includes('linz') && keys.includes('staff') && keys.includes('validation') && keys.includes('shadow') && keys.includes('mode:email_assistant'))
  assert.ok(!keys.includes('basemaps'), 'imagery key is advisory, not blocking')
})
