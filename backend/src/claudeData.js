import { createHash } from 'node:crypto';

// Column evidence: schema-app/team/storage/calendar-and-checklists.sql; baseline
// jobs/quotes/invoices; sales_platform, marketing_analytics, job_work_records and
// employee_post_job_checklist and native_calendar_events_blocks_hours migrations. No auth or integration tables belong here.
const resource = (table, columns, dateColumn, statusColumn, keys = ['id']) =>
  Object.freeze({ table, columns: Object.freeze(columns.split(',')), dateColumn, statusColumn, keys: Object.freeze(keys) });
export const RESOURCE_CATALOG = Object.freeze({
  customers: resource('customers', 'id,name,email,phone,address,suburb,notes,source,created_at', 'created_at'),
  jobs: resource('jobs', 'id,customer_id,quote_id,assigned_to,status,scheduled_date,details,created_at,updated_at', 'scheduled_date', 'status'),
  quotes: resource('quotes', 'id,lead_id,amount,status,created_at,viewed_at', 'created_at', 'status'),
  // invoices.created_at is explicitly UNCONFIRMED in the reconstruction: omitted.
  invoices: resource('invoices', 'id,job_id,amount,paid,payment_status,payment_date,payment_method,due_date', 'due_date', 'payment_status'),
  leads: resource('leads', 'id,payload,created_at,acked_at,source', 'created_at'),
  calendar_events: resource('calendar_events', 'id,user_id,title,start_time,end_time,busy_status,source,notes,external_id,details,created_at', 'start_time', 'busy_status'),
  business_hours: resource('business_hours', 'id,weekday,start_min,end_min,is_available'),
  employee_working_hours: resource('employee_working_hours', 'id,user_id,weekday,start_min,end_min,is_available'),
  availability_blocks: resource('availability_blocks', 'id,user_id,block_type,start_at,end_at,all_day,reason,created_by,created_at', 'start_at', 'block_type'),
  users: resource('users', 'id,name,email,role', undefined, 'role'),
  worklogs: resource('job_work_logs', 'id,job_id,user_id,start_at,end_at,minutes,notes,created_at', 'start_at'),
  equipment: resource('equipment_assets', 'id,name,service_interval_hours,baseline_hours,created_at,updated_at', 'created_at'),
  equipment_service_events: resource('equipment_service_events', 'id,asset_id,meter_hours,notes,serviced_at,author', 'serviced_at'),
  sales_goals: resource('sales_goals', 'id,label,metric,target,starts_at,ends_at,salesperson_id,reward,created_at', 'starts_at'),
  sales_spend: resource('sales_spend', 'id,source,campaign,amount,spent_at,created_at', 'spent_at'),
  marketing_daily_snapshots: resource('marketing_daily_snapshots', 'id,account_id,level,date,rows,source,updated_at', 'date'),
  sales_events: resource('sales_events', 'id,job_id,kind,detail,created_at', 'created_at'),
  quote_versions: resource('quote_versions', 'id,quote_id,fingerprint,snapshot,created_at', 'created_at'),
  post_job_checklists: resource('post_job_checklists', 'job_id,employee_id,employee_name,responses,updated_at,completed_at', 'updated_at', undefined, ['job_id', 'employee_id']),
  emails: resource('emails', 'id,customer_id,direction,from_address,to_addresses,subject,snippet,body_text,sent_at', 'sent_at', 'direction'),
  notifications: resource('notifications', 'id,type,title,message,read,created_at,user_id', 'created_at', 'type'),
  attachments: resource('attachments', 'id,customer_id,job_id,kind,path,filename,created_at', 'created_at', 'kind'),
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (code, message, status = 400) => Object.assign(new Error(message), { code, status, publicMessage: message });
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const scalar = v => v === null || ['string', 'boolean'].includes(typeof v) || (typeof v === 'number' && Number.isFinite(v));
const pick = (v, keys) => Object.fromEntries(keys.filter(k => object(v) && Object.hasOwn(v, k) && scalar(v[k])).map(k => [k, v[k]]));
const contactKeys = ['name','firstName','lastName','email','phone','address','suburb','notes','source','timing'];
const detailKeys = ['id','jobId','customerId','stage','status','name','address','suburb','notes','jobNotes','salesNotes','nextFollowUpAt','lostAt','lostReason','approvedAt','accepted','gstRegistered','publicTerms','scheduledDate','scheduledTime','tech','recurrence','source','urgency','propertyType','createdAt','requestSubmittedAt','quoteSentAt','quoteStatus','wonAt','completedAt','total','travelKm','travelMins','durationMins','assignedSalespersonId','salespersonName','estimatedCost','estimatedProfit','estimatedMarginPct','calendarStartAt','calendarEndAt','calendarTeamLabel','calendarNotes','serviceM8Status','serviceM8JobUuid'];
const serviceKeys = ['svc','label','qty','priceSnapshot','roofType','storeys','sides','customRate','fixedPrice','pricingMode','unit','unitPrice'];
const secretKey=k=>/^(?:.*(?:token|secret|password|credential|authorization|cookie|apikey|api_key|service_role).*)$/i.test(k);
function businessJson(v,depth=0){if(depth>12)return null;if(Array.isArray(v))return v.map(x=>businessJson(x,depth+1));if(object(v))return Object.fromEntries(Object.entries(v).filter(([k])=>!secretKey(k)&&!['__proto__','constructor','prototype'].includes(k)).map(([k,x])=>[k,businessJson(x,depth+1)]));return scalar(v)?v:null;}
function details(v) {
  const out = pick(v, detailKeys);
  if (Array.isArray(v?.services)) out.services = v.services.map(s => pick(s, serviceKeys));
  if (Array.isArray(v?.assignedStaffIds)) out.assignedStaffIds = v.assignedStaffIds.filter(x => typeof x === 'string');
  for(const k of ['formAnswers','requestedServices','assumptions','costBreakdown','estimateBreakdown','quoteIntake','serviceM8Booking','serviceM8Pricing','responseEvents','payments','requestedFrequency','areaPolys','mapSnapshot'])if(v?.[k]!=null)out[k]=businessJson(v[k]);
  return out;
}
function snapshot(v) {
  return { ...pick(v, ['accepted','approvedAt','amount','quoteId','provenance']),
    ...(object(v?.customer) ? { customer: pick(v.customer, contactKeys) } : {}),
    ...(object(v?.details) ? { details: details(v.details) } : {}) };
}
const customerFields = ['name','email','phone','address','suburb','notes'];
const fingerprint = row => createHash('sha256').update(JSON.stringify(customerFields.map(k => row[k] ?? null))).digest('hex');
const jobRevision = row => createHash('sha256').update(JSON.stringify([row.updated_at, row.details])).digest('hex');
const revision = (name, row) => name === 'customers' ? fingerprint(row) : name === 'jobs' ? jobRevision(row) : undefined;
function project(name, row) {
  const def = RESOURCE_CATALOG[name];
  const out = pick(row, def.columns);
  if (revision(name, row)) out.revision = revision(name, row);
  if (name === 'jobs') out.details = details(row.details);
  if (name === 'calendar_events')out.details=businessJson(Object.fromEntries(['jobUuid','personName','companyName','email','phone','address','services','lineItems','assignedStaff','assignedStaffIds','staffAssigned','status','pricing'].filter(k=>row.details&&Object.hasOwn(row.details,k)).map(k=>[k,row.details[k]]))); 
  if (name === 'leads') {
    out.payload = pick(row.payload, ['source','requestType','windowsRequested','preferredDate','preferredWindow','name','phone','email','address','urgency','propertyType','notes','message']);
    if(row.payload?.formAnswers)out.payload.formAnswers=businessJson(row.payload.formAnswers);
    out.payload.customer = pick(row.payload?.customer, contactKeys);
    if (Array.isArray(row.payload?.requestedServices)) out.payload.requestedServices = row.payload.requestedServices.map(x => typeof x === 'string'?x:pick(x,['name','label','service_id','notes','answer'])).filter(x=>typeof x==='string'||Object.keys(x).length);
  }
  if (name === 'quote_versions') out.snapshot = snapshot(row.snapshot);
  if (name === 'sales_events') out.detail = pick(row.detail, ['reason','from','to','stage','status','source','amount','notes']);
  if (name === 'marketing_daily_snapshots') out.rows = (Array.isArray(row.rows) ? row.rows : []).map(r => pick(r,
    ['date','level','account_id','currency','timezone','campaign_id','campaign_name','adset_id','adset_name','ad_id','ad_name','spend','impressions','reach','clicks','link_clicks','leads']));
  if (name === 'post_job_checklists') out.responses = pick(row.responses,
    ['customerHome','qualityCheck','reviewScanned','askedUpcomingWork','askedFrequency','injectorFlushed','fuelSwitchOff','objectsReturned','propertyLap','upcomingWorkNotes','frequencyAnswer']);
  return out;
}
function authorize(context) {
  // Caller authenticates and resolves membership; never accept context from model arguments.
  if (!context || typeof context.businessId !== 'string' || !context.businessId.trim() || !UUID.test(context.userId || '') || !context.connectionId)
    throw fail('unauthorized', 'Authenticated company context required.', 401);
  if (!['owner','manager'].includes(context.role)) throw fail('forbidden', 'Owner or manager access required.', 403);
}
function strict(args, keys) {
  if (!object(args) || Object.keys(args).some(k => !keys.includes(k))) throw fail('invalid_arguments', 'Unsupported argument or field.');
}
function definition(name) {
  if (!Object.hasOwn(RESOURCE_CATALOG, name || '')) throw fail('invalid_resource', 'Unsupported resource.');
  return RESOURCE_CATALOG[name];
}
function validId(value, lead = false) {
  if (typeof value === 'number' && lead && Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== 'string' || !(UUID.test(value) || (lead && /^\d{1,19}$/.test(value) && BigInt(value) <= 9223372036854775807n)))
    throw fail('invalid_id', 'Use a UUID, or a decimal bigint string for a lead.');
  return value;
}
function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value) || !Number.isFinite(Date.parse(value)))
    throw fail('invalid_date', 'Use an ISO date or timestamp.');
  return value;
}
async function rows(query) {
  let result;
  try { result = await query; } catch { throw fail('unavailable', 'Resource query unavailable.', 503); }
  if (result.error) {
    // Never relay database messages: they can contain row contents or credentials.
    const code = ['42P01','42703','PGRST204','PGRST205'].includes(result.error.code) ? 'resource_unavailable' : 'unavailable';
    throw fail(code, 'Resource query unavailable.', 503);
  }
  return result.data || [];
}

/** Errors carry code/status/publicMessage. Reads return {data,nextCursor?};
 * get and mutations also expose top-level revision for customers/jobs. Pass it
 * as {id,changes,revision}; parent strips request_id/confirm and audits writes.
 * Composite checklist IDs are {job_id,employee_id}. Order is ascending PK.
 * getMetrics({start,end,bucket}, context) is the authoritative parent backend.
 */
export function createClaudeData({ db, getMetrics }) {
  const select = (name, context) => db.from(RESOURCE_CATALOG[name].table).select(RESOURCE_CATALOG[name].columns.join(',')).eq('business_id', context.businessId);
  async function list(args, context) {
    authorize(context);
    strict(args, ['resource','limit','offset','cursor','status','from','to','search']);
    const def = definition(args.resource), limit = args.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fail('invalid_limit', 'Limit must be between 1 and 100.');
    const offset = args.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000 || (args.cursor && offset)) throw fail('invalid_offset', 'Use a bounded offset or a cursor.');
    let q = select(args.resource, context);
    if (args.search !== undefined) {
      const column = { customers: 'name', emails: 'subject', notifications: 'title', equipment: 'name', users: 'name', calendar_events: 'title', attachments: 'filename', sales_goals: 'label' }[args.resource];
      if (!column || typeof args.search !== 'string' || !args.search.trim() || args.search.length > 200 || /[%_\\]/.test(args.search)) throw fail('invalid_filter', 'Search unsupported or invalid.');
      q = q.ilike(column, `%${args.search}%`);
    }
    if (args.status !== undefined) {
      if (!def.statusColumn || typeof args.status !== 'string' || args.status.length > 100) throw fail('invalid_filter', 'Status filter unsupported.');
      q = q.eq(def.statusColumn, args.status);
    }
    for (const [key, op] of [['from','gte'], ['to','lte']]) if (args[key] !== undefined) {
      if (!def.dateColumn) throw fail('invalid_filter', 'Date filter unsupported.');
      q = q[op](def.dateColumn, date(args[key]));
    }
    if (args.from && args.to && Date.parse(args.from) > Date.parse(args.to)) throw fail('invalid_filter', 'Date range is reversed.');
    const scope = JSON.stringify([context.businessId, args.resource, args.status ?? null, args.from ?? null, args.to ?? null, args.search ?? null]);
    if (args.cursor !== undefined) {
      let cursor;
      try {
        if (typeof args.cursor !== 'string' || args.cursor.length > 4000 || !/^[\w-]+$/.test(args.cursor)) throw Error();
        cursor = JSON.parse(Buffer.from(args.cursor, 'base64url').toString());
      } catch { throw fail('invalid_cursor', 'Invalid cursor.'); }
      if (cursor.scope !== scope || !Array.isArray(cursor.last) || cursor.last.length !== def.keys.length) throw fail('invalid_cursor', 'Cursor does not match this query.');
      const ids = cursor.last.map(id => validId(id, args.resource === 'leads'));
      q = ids.length === 1 ? q.gt(def.keys[0], ids[0]) : q.or(`${def.keys[0]}.gt.${ids[0]},and(${def.keys[0]}.eq.${ids[0]},${def.keys[1]}.gt.${ids[1]})`);
    }
    for (const key of def.keys) q = q.order(key, { ascending: true });
    const data = await rows(offset ? q.range(offset, offset + limit - 1).limit(limit) : q.limit(limit));
    // A full final page may yield one empty next page; fetching is always bounded.
    const nextCursor = data.length === limit ? Buffer.from(JSON.stringify({ scope, last: def.keys.map(k => data.at(-1)[k]) })).toString('base64url') : null;
    return { data: data.map(row => project(args.resource, row)), nextCursor };
  }
  async function get(args, context) {
    authorize(context); strict(args, ['resource','id']);
    const def = definition(args.resource);
    let q = select(args.resource, context);
    if (def.keys.length === 1) q = q.eq('id', validId(args.id, args.resource === 'leads'));
    else {
      strict(args.id, def.keys);
      for (const key of def.keys) q = q.eq(key, validId(args.id[key]));
    }
    const data = await rows(q.limit(1));
    if (!data.length) throw fail('not_found', 'Record not found.', 404);
    return { data: project(args.resource, data[0]), ...(revision(args.resource, data[0]) ? { revision: revision(args.resource, data[0]) } : {}) };
  }
  async function metrics(args, context) {
    authorize(context); strict(args, ['start','end','bucket']);
    for (const key of ['start','end']) if (args[key] !== undefined) date(args[key]);
    if (args.start && args.end && Date.parse(args.start) > Date.parse(args.end)) throw fail('invalid_filter', 'Date range is reversed.');
    if (args.bucket !== undefined && !['day','week','month'].includes(args.bucket)) throw fail('invalid_filter', 'Invalid metrics bucket.');
    if (typeof getMetrics !== 'function') throw fail('resource_unavailable', 'Authoritative metrics unavailable.', 503);
    return getMetrics({ ...args }, { ...context });
  }
  async function updateCustomer(args, context) {
    authorize(context); strict(args, ['id','changes','revision']);
    const id = validId(args.id);
    strict(args.changes, customerFields);
    if (!Object.keys(args.changes).length) throw fail('invalid_patch', 'Supply at least one customer field.');
    for (const [key, value] of Object.entries(args.changes)) {
      if (!(value === null && key !== 'name') && (typeof value !== 'string' || value.length > (key === 'notes' ? 10000 : 1000))) throw fail('invalid_patch', 'Invalid customer field.');
      if (key === 'name' && !value?.trim()) throw fail('invalid_patch', 'Name cannot be blank.');
      if (key === 'email' && value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw fail('invalid_patch', 'Invalid email.');
    }
    if (!/^[a-f0-9]{64}$/.test(args.revision || '')) throw fail('precondition_required', 'Read the customer and supply revision.', 428);
    const current = (await rows(select('customers', context).eq('id', id).limit(1)))[0];
    if (!current) throw fail('not_found', 'Record not found.', 404);
    if (fingerprint(current) !== args.revision) throw fail('conflict', 'Customer changed; read it again.', 409);
    let q = db.from('customers').update({ ...args.changes }).eq('business_id', context.businessId).eq('id', id);
    // No confirmed customer updated_at exists. Every editable column is guarded
    // in the UPDATE itself, including NULL, so read/modify races fail closed.
    for (const key of customerFields) {
      if (!Object.hasOwn(current, key)) throw fail('proposed_operation', 'Safe customer comparison unavailable.', 409);
      q = current[key] === null ? q.is(key, null) : q.eq(key, current[key]);
    }
    const result = await rows(q.select(RESOURCE_CATALOG.customers.columns.join(',')));
    if (!result.length) throw fail('conflict', 'Customer changed; read it again.', 409);
    return { data: project('customers', result[0]), revision: fingerprint(result[0]) };
  }
  async function updateFollowup(args, context) {
    authorize(context); strict(args, ['id','changes','revision']);
    const id = validId(args.id);
    strict(args.changes, ['nextFollowUpAt','salesNotes']);
    if (!Object.keys(args.changes).length) throw fail('invalid_patch', 'Supply a follow-up field.');
    if (args.changes.nextFollowUpAt !== undefined && args.changes.nextFollowUpAt !== null) date(args.changes.nextFollowUpAt);
    if (Object.hasOwn(args.changes, 'salesNotes') && args.changes.salesNotes !== null && (typeof args.changes.salesNotes !== 'string' || args.changes.salesNotes.length > 10000)) throw fail('invalid_patch', 'Invalid sales notes.');
    if (!/^[a-f0-9]{64}$/.test(args.revision || '')) throw fail('precondition_required', 'Read the job and supply revision.', 428);
    const current = (await rows(select('jobs', context).eq('id', id).limit(1)))[0];
    if (!current) throw fail('not_found', 'Record not found.', 404);
    if (!current.updated_at || !Object.hasOwn(current, 'details') || !(current.details === null || object(current.details))) throw fail('proposed_operation', 'Safe follow-up comparison unavailable.', 409);
    if (jobRevision(current) !== args.revision) throw fail('conflict', 'Job changed; read it again.', 409);
    let q = db.from('jobs').update({ details: { ...(current.details || {}), ...args.changes } })
      .eq('business_id', context.businessId).eq('id', id).eq('updated_at', current.updated_at);
    // Compare full original JSON too: preserve accepted/pricing/auth data even
    // when another writer did not advance updated_at. Never return raw JSON.
    q = current.details === null ? q.is('details', null) : q.eq('details', JSON.stringify(current.details));
    const result = await rows(q.select(RESOURCE_CATALOG.jobs.columns.join(',')));
    if (!result.length) throw fail('conflict', 'Job changed; read it again.', 409);
    return { data: project('jobs', result[0]), revision: jobRevision(result[0]) };
  }
  return { list, get, metrics, updateCustomer, updateFollowup };
}
