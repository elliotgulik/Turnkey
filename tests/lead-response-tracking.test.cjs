const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const L = require('../lead-response-tracking.js');
const at = Date.parse('2026-11-01T00:00:00Z');
const event = (type, minutes) => ({ type, at: at + minutes * 60000 });

test('reading, copying, opening composers, manual stages and unverified stamps are not responses', () => {
  for (const stage of ['new', 'contacted', 'qualified', 'quoted', 'won']) {
    const r = { createdAt: at, stage, firstResponseAt: at + 60000, contactedAt: at + 60000,
      salesHistory: [{ at: at + 60000, to: stage }],
      responseEvents: ['opened', 'read', 'copied', 'compose', 'sms_opened', 'call_clicked'].map(t => event(t, 1)),
      activityLog: [{ type: 'quote_sent', created_at: at + 60000 }, { type: 'email_sent', created_at: at + 60000 }] };
    assert.equal(L.derive(r).firstResponseAt, null);
  }
});

test('confirmed contact evidence uses the earliest actual event after original receipt', () => {
  const r = { requestSubmittedAt: new Date(at).toISOString(), createdAt: at + 86400000,
    firstResponseAt: at + 60000, responseEvents: [event('email_sent', 10), event('sms_sent', 4), event('call_completed', 7)] };
  assert.deepEqual(L.derive(r), { receivedAt: at, firstResponseAt: at + 240000, responseMinutes: 4, quoted: false, won: false });
});

test('saved email direction and sent_at provide response time, not received/read/import time', () => {
  const r = { createdAt: at, emails: [
    { direction: 'received', sent_at: at + 60000 },
    { direction: 'sent', sent_at: at + 180000, created_at: at + 86400000 },
    { direction: 'sent', created_at: at + 60000 },
  ] };
  assert.equal(L.derive(r).responseMinutes, 3);
});

test('failed, rejected, unknown or draft outbound attempts do not count', () => {
  for (const status of ['failed', 'rejected', 'unknown', 'pending', 'draft', 'unsent']) {
    assert.equal(L.derive({ createdAt: at, responseEvents: [{ ...event('email_sent', 1), status }],
      emails: [{ direction: 'sent', sent_at: at + 60000, status }] }).firstResponseAt, null);
  }
  assert.equal(L.derive({ createdAt: at, responseEvents: [{ ...event('sms_sent', 1), success: false }] }).firstResponseAt, null);
});

test('rejects explicitly foreign business/job/customer/opportunity evidence', () => {
  const r = { id: 'lead', business_id: 'b', jobId: 'j', customerId: 'c', createdAt: at,
    responseEvents: [ { ...event('contact_confirmed', 1), business_id: 'other' },
      { ...event('email_sent', 2), job_id: 'other' }, { ...event('sms_sent', 3), customer_id: 'other' },
      { ...event('call_completed', 4), opportunityId: 'other' } ],
    emails: [{ direction: 'sent', sent_at: at, business_id: 'other' }] };
  assert.equal(L.derive(r).firstResponseAt, null);
});

test('pipeline automatic confirmed-contact history counts; manual history does not', () => {
  const r = { createdAt: at, salesHistory: [
    { at: at + 60000, to: 'contacted' }, { at: at + 120000, automatic: true, to: 'qualified' },
    { at: at + 180000, automatic: true, to: 'quoted' } ] };
  assert.equal(L.derive(r).responseMinutes, 3);
});

test('activity requires explicit confirmation and actual contact time', () => {
  const r = { createdAt: at, activityLog: [
    { type: 'email_sent', created_at: at + 60000, detail: { confirmed: true } },
    { type: 'note', detail: { confirmed: true, contactedAt: at + 60000 } },
    { type: 'email_sent', created_at: at + 86400000, detail: { confirmed: true, sentAt: at + 300000 } } ] };
  assert.equal(L.derive(r).responseMinutes, 5);
});

test('invalid, negative-duration and missing dates stay unknown; zero time and duration are valid', () => {
  assert.equal(L.derive({ createdAt: at, responseEvents: [event('email_sent', -1), { type: 'email_sent', at: Infinity }] }).responseMinutes, null);
  assert.equal(L.derive({ requestSubmittedAt: 'bad', receivedAt: 0, createdAt: 5, responseEvents: [{ type: 'contact_confirmed', at: 0 }] }).responseMinutes, 0);
  assert.equal(L.derive({ responseEvents: [event('email_sent', 2)] }).responseMinutes, null);
  assert.equal(L.derive({ createdAt: true }).receivedAt, null);
  assert.equal(L.derive({ createdAt: 1e20 }).receivedAt, null);
  assert.equal(L.derive(null).receivedAt, null);
});

test('raw jobs details normalize without inventing original import dates', () => {
  const r = { status: 'scheduled', created_at: new Date(at).toISOString(),
    details: { importedFrom: 'servicem8', responseEvents: [event('email_sent', 4)] } };
  assert.equal(L.derive(r).receivedAt, null);
  assert.equal(L.derive(r).won, true);
  r.details.requestSubmittedAt = at;
  assert.equal(L.derive(r).responseMinutes, 4);
});

test('real cohort rates retain every lead and expose exact denominators', () => {
  const rows = [{ stage: 'new', createdAt: at }, { stage: 'quoted', quoteSentAt: at },
    { stage: 'paid', quoteSentAt: at, createdAt: at, responseEvents: [event('email_sent', 6)] },
    { stage: 'scheduled' }, { stage: 'cancelled', quoteSentAt: at, wonAt: at }];
  const before = JSON.stringify(rows), s = L.summarize(rows);
  assert.equal(s.leads, 5); assert.equal(s.quoted, 3); assert.equal(s.won, 2);
  assert.equal(s.quoteRate, 3 / 5); assert.equal(s.winRate, 2 / 5); assert.equal(s.quoteWinRate, 1 / 3);
  assert.deepEqual(s.denominators, { quoteRate: 5, winRate: 5, quoteWinRate: 3, averageResponseMinutes: 1 });
  assert.equal(s.averageResponseMinutes, 6);
  assert.equal(JSON.stringify(rows), before);
});

test('identity helper prevents duplicate saved leads inflating denominators', () => {
  const rows = [{ business_id: 'b', jobId: 'same', stage: 'new' },
    { business_id: 'b', jobId: 'same', stage: 'quoted', quoteSentAt: at }];
  assert.equal(L.summarize(rows).leads, 1);
  assert.equal(L.summarize(rows).quoteRate, 1);
});

test('empty cohort rates and unobserved timing are null, never a fabricated zero', () => {
  for (const input of [[], null, undefined]) {
    const s = L.summarize(input);
    assert.equal(s.leads, 0); assert.equal(s.quoteRate, null); assert.equal(s.winRate, null);
    assert.equal(s.quoteWinRate, null); assert.equal(s.averageResponseMinutes, null);
  }
});

test('standalone browser and AMD exports expose pure API', () => {
  const source = fs.readFileSync(require.resolve('../lead-response-tracking.js'), 'utf8');
  const browser = { window: {} }; vm.runInNewContext(source, browser);
  assert.equal(browser.window.TK_LEAD_RESPONSE.derive({ stage: 'paid' }).won, true);
  let api; const define = (_deps, factory) => { api = factory(require('../sales-metrics.js'), require('../lead-identity.js')); }; define.amd = true;
  vm.runInNewContext(source, { define });
  assert.equal(api.summarize([]).leads, 0);
});

test('recent activity response labels use confirmed minutes/hours and distinguish unanswered calls',()=>{
 assert.equal(L.responseLabel({createdAt:at}),'Not responded to');
 assert.equal(L.responseLabel({createdAt:at,responseEvents:[event('call_attempted',5)]}),'Not responded to');
 assert.equal(L.responseLabel({createdAt:at,responseEvents:[event('contact_confirmed',30)]}),'Responded in 30 minutes');
 assert.equal(L.responseLabel({createdAt:at,responseEvents:[event('email_sent',90)]}),'Responded in 1.5 hours');
});
test('response attribution uses the first confirmed responder, not assigned owner or later responder',()=>{
 const r={createdAt:1000,assignedSalespersonId:'luca',salespersonName:'Luca',responseEvents:[{type:'contact_confirmed',at:61000,by:'elliot'},{type:'contact_confirmed',at:121000,by:'luca',byName:'Luca'}]};
 assert.equal(L.responseSummary(r,[{id:'elliot',name:'Elliot'}]),'Responded in 1 minute · Elliot');
 assert.equal(L.responder(r), 'Staff member not recorded');
 assert.equal(L.responder({...r,responseEvents:[{type:'contact_confirmed',at:61000,by:'elliot',byName:'Elliot'}]}),'Elliot');
 assert.equal(L.responder({...r,responseEvents:[{type:'call_attempted',at:61000,byName:'Elliot'}]}),null);
});
test('team analytics merge verified Elliot accounts only inside Nova and keep response vs sales credit separate',()=>{
 const biz='041e386f-beeb-4dd8-a515-e4293629a921',second='62d693be-7de7-45e4-a17c-d04057cd96f7';
 const rows=[
 {id:'one',businessId:biz,createdAt:1000,assignedSalespersonId:biz,stage:'won',quoteSentAt:2000,responseEvents:[{type:'contact_confirmed',at:61000,by:second}]},
 {id:'two',businessId:biz,createdAt:1000,assignedSalespersonId:second,stage:'quoted',quoteSentAt:2000,responseEvents:[{type:'contact_confirmed',at:181000,by:biz}]},
 {id:'three',businessId:biz,createdAt:1000,assignedSalespersonId:'luca',stage:'new',responseEvents:[]},
 {id:'old',businessId:biz,createdAt:10,assignedSalespersonId:biz},
 {id:'foreign',businessId:'elsewhere',createdAt:1000,assignedSalespersonId:biz},
 ];
 const report=L.teamReport(rows,{businessId:biz,range:{start:100,end:2000},people:[{id:'luca',name:'Luca'}]});
 assert.equal(report.leads,3);assert.equal(report.responded,2);assert.equal(report.unresponded,1);
 assert.deepEqual(report.timing,{count:2,average:2,median:2,fastest:1,slowest:3,p90:2.8,within15:1});
 const elliot=report.members.find(r=>r.key==='nova-elliot');assert.equal(elliot.leads,2);assert.equal(elliot.quotes,2);assert.equal(elliot.wins,1);assert.equal(elliot.conversion,.5);assert.equal(elliot.responses,2);
 assert.equal(L.teamReport(rows.map(r=>({...r,businessId:'elsewhere'})),{businessId:'elsewhere'}).members.some(r=>r.key==='nova-elliot'),false);
 const reassigned=L.teamReport([{...rows[0],assignedSalespersonId:'luca'}],{businessId:biz,people:[{id:'luca',name:'Luca'}]});
 assert.equal(reassigned.members.find(r=>r.key==='luca').wins,1);assert.equal(reassigned.members.find(r=>r.key==='nova-elliot').responses,1);
});
test('team reporting includes zero response times and unknown attribution without fabricating history',()=>{
 assert.equal(L.timingStats([]).average,null);assert.equal(L.timingStats([0,5,10]).median,5);
 const data=L.teamReport([{id:'a',createdAt:1000,responseEvents:[{type:'contact_confirmed',at:1000}]},{id:'b',responseEvents:[]}]);
 assert.equal(data.missingDates,1);assert.equal(data.timing.fastest,0);assert.equal(data.members[0].name,'Unassigned / not recorded');
});
test('a shared or historic staff alias never merges Luca into Elliot',()=>{
 const biz='041e386f-beeb-4dd8-a515-e4293629a921',second='62d693be-7de7-45e4-a17c-d04057cd96f7';
 const report=L.teamReport([{id:'a',createdAt:1000,assignedSalespersonId:'luca'}],{businessId:biz,people:[{id:'luca',name:'Luca Anderson',aliases:[second]}]});
 assert.equal(report.members[0].name,'Luca Anderson');assert.notEqual(report.members[0].key,'nova-elliot');
});
