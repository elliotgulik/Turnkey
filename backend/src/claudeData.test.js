import test from 'node:test';
import assert from 'node:assert/strict';
import { createClaudeData, RESOURCE_CATALOG } from './claudeData.js';
const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const context = { businessId: 'company-a', userId: id(10), role: 'owner', connectionId: id(11) };
const customer = (n = 1, business_id = 'company-a') => ({ id: id(n), business_id, name: 'Jane', email: 'jane@example.com', phone: '021123', address: '1 Home Street', suburb: 'Auckland', notes: null, source: 'Referral', created_at: '2026-01-01T00:00:00Z' });
const job = () => ({ id: id(1), business_id: context.businessId, customer_id: id(2), quote_id: id(3), assigned_to: null, status: 'accepted', scheduled_date: '2026-12-01', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-11-30T01:00:00Z', details: { accepted: true, price: 400, salesNotes: 'old', access_token: 'secret', services: [{ svc: 'wash', qty: 1, priceSnapshot: 400, token: 'secret' }] } });
// Stateful Supabase mock evaluates tenant and CAS predicates against the current
// database at execution, including a concurrent writer between SELECT/UPDATE.
function mock(tables = {}, options = {}) {
  const calls = [];
  const db = { calls, tables, from(table) {
    const c = { table, filters: [], orders: [], operation: 'select' }; calls.push(c);
    const q = {
      select(columns) { c.columns = columns; return q; },
      update(changes) { c.operation = 'update'; c.changes = changes; return q; },
      eq(k,v) { c.filters.push(['eq',k,v]); return q; },
      is(k,v) { c.filters.push(['is',k,v]); return q; },
      gt(k,v) { c.filters.push(['gt',k,v]); return q; },
      gte(k,v) { c.filters.push(['gte',k,v]); return q; },
      lte(k,v) { c.filters.push(['lte',k,v]); return q; },
      ilike(k,v) { c.filters.push(['ilike',k,v]); return q; },
      or(expression) { c.or = expression; return q; },
      order(k,opts) { c.orders.push([k,opts]); return q; },
      limit(n) { c.limit = n; return q; },
      range(a,b) { c.range = [a,b]; return q; },
      then(resolve, reject) { return Promise.resolve().then(() => {
        if (options.error) return { data: null, error: options.error };
        if (!Object.hasOwn(tables, table)) return { data: null, error: { code: '42P01', message: 'secret schema text' } };
        if (c.operation === 'update') options.beforeUpdate?.(tables);
        let data = tables[table].filter(r => c.filters.every(([op,k,v]) => {
          const actual = r[k];
          if (op === 'eq' || op === 'is') return typeof actual === 'object' && actual !== null ? JSON.stringify(actual) === v : actual === v;
          if (op === 'gt') return /^\d+$/.test(String(actual)) && /^\d+$/.test(String(v)) ? BigInt(actual) > BigInt(v) : actual > v;
          if (op === 'gte') return actual >= v;
          if (op === 'lte') return actual <= v;
          return String(actual).toLowerCase().includes(v.slice(1,-1).toLowerCase());
        }));
        data.sort((a,b) => { for (const [key] of c.orders) { if (a[key] < b[key]) return -1; if (a[key] > b[key]) return 1; } return 0; });
        if (c.range) data = data.slice(c.range[0], c.range[1] + 1);
        if (c.limit) data = data.slice(0,c.limit);
        if (c.operation === 'update') for (const row of data) Object.assign(row, c.changes);
        // Deliberately return extra columns: output projection is a second boundary.
        return { data: structuredClone(data), error: null };
      }).then(resolve,reject); },
    };
    return q;
  } };
  return db;
}
const rejects = (promise, code) => assert.rejects(promise, e => e.code === code && !e.message.includes('secret'));

test('catalog has actual table aliases, safe explicit columns, and all requested resources', () => {
  assert.equal(RESOURCE_CATALOG.worklogs.table, 'job_work_logs');
  assert.equal(RESOURCE_CATALOG.equipment.table, 'equipment_assets');
  assert.deepEqual(RESOURCE_CATALOG.post_job_checklists.keys, ['job_id','employee_id']);
  assert.equal(Object.keys(RESOURCE_CATALOG).length, 22);
  const schema = JSON.stringify(RESOURCE_CATALOG);
  for (const forbidden of ['access_token','refresh_token','public_token','email_accounts','payment_link_url','connection_id','*']) assert.ok(!schema.includes(forbidden));
  assert.ok(!RESOURCE_CATALOG.invoices.columns.includes('created_at'));
});

test('all resources use context tenant and explicit projection; no secret object leakage', async () => {
  const db = mock(Object.fromEntries(Object.values(RESOURCE_CATALOG).map(r => [r.table, [{ id: id(1), job_id: id(1), employee_id: id(2), business_id: context.businessId, access_token: 'secret', details: { access_token: 'secret' }, payload: { customer: { name: 'Jane', token: 'secret' }, token: 'secret' }, snapshot: { business: { access_token: 'secret' }, details: { services: [{ label: 'Wash', token: 'secret' }] } }, rows: [{ spend: 1, token: 'secret' }], detail: { notes: 'ok', token: 'secret' }, responses: { qualityCheck: true, token: 'secret' } }]])));
  const api = createClaudeData({ db });
  for (const resource of Object.keys(RESOURCE_CATALOG)) {
    const result = await api.list({ resource }, context);
    assert.ok(!JSON.stringify(result).includes('secret'), resource);
    const call = db.calls.at(-1);
    assert.ok(call.filters.some(([op,k,v]) => op === 'eq' && k === 'business_id' && v === context.businessId));
    assert.equal(call.columns, RESOURCE_CATALOG[resource].columns.join(','));
  }
});

test('authorization and argument validation fail before database access', async () => {
  const db = mock(), api = createClaudeData({ db });
  for (const method of ['list','get','metrics','updateCustomer','updateFollowup']) {
    await rejects(api[method]({}, null), 'unauthorized');
    await rejects(api[method]({}, { ...context, role: 'technician' }), 'forbidden');
  }
  await rejects(api.list({ resource: 'customers', businessId: 'other' }, context), 'invalid_arguments');
  await rejects(api.get({ resource: 'email_accounts', id: id(1) }, context), 'invalid_resource');
  assert.equal(db.calls.length, 0);
});

test('customer contacts fully visible and tenant cannot be overridden', async () => {
  const db = mock({ customers: [customer(), customer(2,'company-b')] }), api = createClaudeData({ db });
  const { data, revision } = await api.get({ resource: 'customers', id: id(1) }, context);
  for (const key of ['name','email','phone','address','suburb','notes']) assert.equal(data[key], customer()[key]);
  assert.match(revision, /^[a-f0-9]{64}$/);
  await rejects(api.get({ resource: 'customers', id: id(2) }, context), 'not_found');
});

test('pagination is bounded, ascending, scoped and cursor filters cannot be injected', async () => {
  const db = mock({ customers: [customer(3),customer(1),customer(2)] }), api = createClaudeData({ db });
  const first = await api.list({ resource: 'customers', limit: 2 }, context);
  assert.deepEqual(first.data.map(r => r.id), [id(1),id(2)]);
  const second = await api.list({ resource: 'customers', limit: 2, cursor: first.nextCursor }, context);
  assert.deepEqual(second.data.map(r => r.id), [id(3)]);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(db.calls[0].orders, [['id',{ ascending: true }]]);
  for (const limit of [0,101,1.5]) await rejects(api.list({ resource: 'customers', limit }, context), 'invalid_limit');
  await rejects(api.list({ resource: 'customers', cursor: first.nextCursor }, { ...context, businessId: 'other' }), 'invalid_cursor');
  await rejects(api.list({ resource: 'customers', cursor: 'malformed' }, context), 'invalid_cursor');
  const bad = Buffer.from(JSON.stringify({ scope: JSON.stringify([context.businessId,'customers',null,null,null,null]), last: ['x),business_id.eq.other'] })).toString('base64url');
  await rejects(api.list({ resource: 'customers', cursor: bad }, context), 'invalid_id');
  const offset = await api.list({ resource: 'customers', offset: 1, limit: 1, search: 'Jane', from: '2026-01-01', to: '2026-12-01' }, context);
  assert.equal(offset.data[0].id, id(2));
  await rejects(api.list({ resource: 'customers', status: 'sent' }, context), 'invalid_filter');
  await rejects(api.list({ resource: 'users', from: '2026-01-01' }, context), 'invalid_filter');
});

test('lead bigint IDs retain precision, support UUIDs and paginate without conversion', async () => {
  const db = mock({ leads: [{ id: '9223372036854775806', business_id: context.businessId }, { id: '9223372036854775807', business_id: context.businessId }, { id: id(1), business_id: 'other' }] }), api = createClaudeData({ db });
  assert.equal((await api.get({ resource: 'leads', id: '9223372036854775807' }, context)).data.id, '9223372036854775807');
  await rejects(api.get({ resource: 'leads', id: 9223372036854775807 }, context), 'invalid_id');
  await rejects(api.get({ resource: 'leads', id: '9223372036854775808' }, context), 'invalid_id');
  await rejects(api.get({ resource: 'leads', id: id(1) }, context), 'not_found');
  const first = await api.list({ resource: 'leads', limit: 1 }, context);
  assert.equal((await api.list({ resource: 'leads', limit: 1, cursor: first.nextCursor }, context)).data[0].id, '9223372036854775807');
});

test('missing table or column is typed unavailable, never fake empty success or leaked error', async () => {
  await rejects(createClaudeData({ db: mock() }).list({ resource: 'emails' }, context), 'resource_unavailable');
  await rejects(createClaudeData({ db: mock({}, { error: { code: '42703', message: 'secret column' } }) }).get({ resource: 'customers', id: id(1) }, context), 'resource_unavailable');
});

test('metrics delegates authoritative args/context and rejects tenant input', async () => {
  const args = { start: '2026-01-01', end: '2026-12-01', bucket: 'month' };
  const api = createClaudeData({ db: mock(), getMetrics: (a,c) => { assert.deepEqual(a,args); assert.deepEqual(c,context); return { authoritative: true }; } });
  assert.deepEqual(await api.metrics(args, context), { authoritative: true });
  await rejects(api.metrics({ ...args, businessId: 'other' }, context), 'invalid_arguments');
});

test('customer mutation uses revision and database guards for ALL mutable fields', async () => {
  const db = mock({ customers: [customer(),customer(2,'other')] }), api = createClaudeData({ db });
  const { revision } = await api.get({ resource: 'customers', id: id(1) }, context);
  const result = await api.updateCustomer({ id: id(1), changes: { notes: 'Called', email: 'new@example.com' }, revision }, context);
  assert.equal(result.data.notes, 'Called'); assert.notEqual(result.revision, revision);
  const write = db.calls.find(c => c.operation === 'update');
  for (const key of ['name','email','phone','address','suburb','notes','business_id','id']) assert.ok(write.filters.some(f => f[1] === key));
  assert.ok(write.filters.some(f => f[0] === 'is' && f[1] === 'notes'));
  await rejects(api.updateCustomer({ id: id(1), changes: { name: 'New' }, revision }, context), 'conflict');
  await rejects(api.updateCustomer({ id: id(2), changes: { name: 'New' }, revision }, context), 'not_found');
});

test('customer concurrent changes between read and write cannot be overwritten', async () => {
  const db = mock({ customers: [customer()] }, { beforeUpdate: t => { t.customers[0].notes = 'Concurrent'; } }), api = createClaudeData({ db });
  const { revision } = await api.get({ resource: 'customers', id: id(1) }, context);
  await rejects(api.updateCustomer({ id: id(1), changes: { notes: 'Overwrite' }, revision }, context), 'conflict');
  assert.equal(db.tables.customers[0].notes, 'Concurrent');
});

test('writes reject foreign IDs, unknown fields, bad types, missing revision and empty changes', async () => {
  const db = mock(), api = createClaudeData({ db });
  for (const key of ['business_id','customer_id','assigned_to','role','access_token','details','__proto__']) {
    const changes = JSON.parse(`{"${key}":"evil"}`);
    await rejects(api.updateCustomer({ id: id(1), changes, revision: 'a'.repeat(64) }, context), 'invalid_arguments');
    await rejects(api.updateFollowup({ id: id(1), changes, revision: 'a'.repeat(64) }, context), 'invalid_arguments');
  }
  await rejects(api.updateCustomer({ id: id(1), changes: {} }, context), 'invalid_patch');
  await rejects(api.updateCustomer({ id: id(1), changes: { name: null } }, context), 'invalid_patch');
  await rejects(api.updateCustomer({ id: id(1), changes: { email: 'bad' } }, context), 'invalid_patch');
  await rejects(api.updateCustomer({ id: id(1), changes: { name: 'Jane' } }, context), 'precondition_required');
  await rejects(api.updateFollowup({ id: id(1), changes: { salesNotes: {} } }, context), 'invalid_patch');
  await rejects(api.updateFollowup({ id: id(1), changes: { nextFollowUpAt: 'tomorrow' } }, context), 'invalid_date');
  assert.equal(db.calls.length, 0);
});

test('follow-up CAS preserves accepted/pricing/hidden details and never returns credentials', async () => {
  const db = mock({ jobs: [job()] }), api = createClaudeData({ db });
  const { revision } = await api.get({ resource: 'jobs', id: id(1) }, context);
  const result = await api.updateFollowup({ id: id(1), changes: { nextFollowUpAt: '2026-12-01T01:00:00Z', salesNotes: 'Call' }, revision }, context);
  assert.equal(db.tables.jobs[0].details.accepted, true); assert.equal(db.tables.jobs[0].details.price, 400);
  assert.equal(db.tables.jobs[0].details.access_token, 'secret');
  assert.ok(!JSON.stringify(result).includes('secret')); assert.notEqual(result.revision, revision);
  const write = db.calls.find(c => c.operation === 'update');
  for (const key of ['business_id','id','updated_at','details']) assert.ok(write.filters.some(f => f[1] === key));
  assert.deepEqual(Object.keys(write.changes), ['details']);
  await rejects(api.updateFollowup({ id: id(1), changes: { salesNotes: 'stale' }, revision }, context), 'conflict');
});

test('follow-up detects racing JSON change even if timestamp did not advance', async () => {
  const db = mock({ jobs: [job()] }, { beforeUpdate: t => { t.jobs[0].details.price = 999; } }), api = createClaudeData({ db });
  const { revision } = await api.get({ resource: 'jobs', id: id(1) }, context);
  await rejects(api.updateFollowup({ id: id(1), changes: { salesNotes: 'stale' }, revision }, context), 'conflict');
  assert.equal(db.tables.jobs[0].details.price, 999); assert.equal(db.tables.jobs[0].details.salesNotes, 'old');
});

test('follow-up refuses to advertise successful writes without usable lock columns', async () => {
  const row = job(); delete row.updated_at;
  const db = mock({ jobs: [row] }), api = createClaudeData({ db });
  await rejects(api.updateFollowup({ id: id(1), changes: { salesNotes: 'new' }, revision: 'a'.repeat(64) }, context), 'proposed_operation');
  assert.ok(!db.calls.some(c => c.operation === 'update'));
});

test('composite checklist gets require both UUID keys and preserve tenant scope', async () => {
  const db = mock({ post_job_checklists: [{ business_id: context.businessId, job_id: id(1), employee_id: id(2), responses: { qualityCheck: true } }] }), api = createClaudeData({ db });
  const result = await api.get({ resource: 'post_job_checklists', id: { job_id: id(1), employee_id: id(2) } }, context);
  assert.equal(result.data.responses.qualityCheck, true);
  await rejects(api.get({ resource: 'post_job_checklists', id: { job_id: id(1) } }, context), 'invalid_id');
});


test('staff availability reads expose real columns with tenant scoping and supported filters only', async () => {
  const businessHours = { id: id(1), business_id: context.businessId, weekday: 1, start_min: 480, end_min: 1020, is_available: true };
  const staffHours = { ...businessHours, user_id: id(20) };
  const block = { id: id(2), business_id: context.businessId, user_id: id(20), block_type: 'holiday', start_at: '2026-12-01T00:00:00Z', end_at: '2026-12-02T00:00:00Z', all_day: true, reason: 'Leave', created_by: id(10), created_at: '2026-11-30T00:00:00Z' };
  const db = mock({ business_hours: [businessHours, { ...businessHours, id: id(3), business_id: 'other' }], employee_working_hours: [staffHours], availability_blocks: [block, { ...block, id: id(4), business_id: 'other' }] });
  const api = createClaudeData({ db });
  assert.equal((await api.list({ resource: 'business_hours' }, context)).data.length, 1);
  assert.equal((await api.get({ resource: 'employee_working_hours', id: id(1) }, context)).data.user_id, id(20));
  const result = await api.list({ resource: 'availability_blocks', status: 'holiday', from: '2026-12-01', to: '2026-12-03' }, context);
  assert.equal(result.data.length, 1);
  assert.equal(result.data[0].reason, 'Leave');
  await rejects(api.get({ resource: 'availability_blocks', id: id(4) }, context), 'not_found');
  for (const resource of ['business_hours','employee_working_hours']) {
    await rejects(api.list({ resource, from: '2026-12-01' }, context), 'invalid_filter');
    await rejects(api.list({ resource, status: 'available' }, context), 'invalid_filter');
    await rejects(createClaudeData({ db: mock() }).list({ resource }, context), 'resource_unavailable');
  }
});
