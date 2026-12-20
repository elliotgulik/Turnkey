const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const html=fs.readFileSync(require('node:path').join(__dirname,'../index.html'),'utf8');
function section(from,to){const start=html.indexOf(from);assert.ok(start>=0);return html.slice(start,html.indexOf(to,start));}
function context(extra={}){
 const storage=new Map();
 const ctx=vm.createContext({currentBusinessId:'A',businessSessionVersion:1,businessStateReady:true,records:[],goals:[],seq:1,goalSeq:1,followSeq:1,docTemplate:{},TK_COST:{chemicalConfig:()=>({}),applyChemicalConfig(){}},CHEMICALS:{},SERVICES:{},COST_INPUTS:{},recordBusinesses:new WeakMap(),localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v)},scheduleSupabaseSync(){},render(){},renderAll(){},toast(){},console,...extra});if(!ctx.window)ctx.window=ctx;vm.runInContext(section('const recordSyncedPrint = new WeakMap();','async function syncAllToSupabase(){'),ctx);return ctx;
}
test('legacy state is preserved but never assigned; business caches stay isolated',()=>{
 const ctx=context();
 vm.runInContext(section("const STORE_KEY='turnkey-app-v1';",'/* ===== Supabase: auth'),ctx);
 vm.runInContext(section('function loadState(){','function exportData(){'),ctx);
 const legacy=JSON.stringify({records:[{name:'Legacy customer'}],goals:[{label:'Legacy goal'}]});
 ctx.localStorage.setItem('turnkey-app-v1',legacy);
 assert.equal(ctx.loadState(),false);
 assert.equal(ctx.records.length,0);assert.equal(ctx.goals.length,0);
 assert.equal(ctx.localStorage.getItem('turnkey-app-v1:legacy-unassigned'),legacy);
 ctx.records=[{name:'A customer'}];ctx.goals=[{label:'A goal'}];ctx.saveState();
 ctx.currentBusinessId='B';ctx.records=[];ctx.goals=[];
 assert.equal(ctx.loadState(),false);assert.equal(ctx.records.length,0);assert.equal(ctx.goals.length,0);
 ctx.saveState();ctx.currentBusinessId='A';assert.equal(ctx.loadState(),true);
 assert.equal(ctx.records[0].name,'A customer');assert.equal(ctx.goals[0].label,'A goal');
 assert.equal(ctx.recordBusinesses.get(ctx.records[0]),'A');
 ctx.localStorage.setItem('turnkey-app-v1:business:B',ctx.localStorage.getItem('turnkey-app-v1:business:A'));
 ctx.currentBusinessId='B';ctx.records=[];ctx.goals=[];
 assert.equal(ctx.loadState(),false);assert.equal(ctx.records.length,0);
});
test('late database response cannot replace the next business records',async()=>{
 const pending=[];const filters=[];
 const ctx=context({sb:{from(table){const q={select(){return q},eq(k,v){filters.push([table,k,v]);return q;},neq(){return q;},order(){return q;},range(){return new Promise(resolve=>pending.push(resolve));}};return q;}},newRecord(){throw Error('stale rows must never be materialized');}});
 vm.runInContext(section('async function loadFromSupabase(){','function scheduleSupabaseSync(){'),ctx);
 const load=ctx.loadFromSupabase();
 ctx.currentBusinessId='B';ctx.businessSessionVersion++;ctx.records=[{name:'B customer'}];
 pending.forEach(resolve=>resolve({data:[]}));
 assert.equal(await load,false);assert.equal(ctx.records[0].name,'B customer');
 assert.ok(filters.every(([,key,value])=>key==='business_id'&&value==='A'));
});
test('switch during a save prevents subsequent writes and rejects old records',async()=>{
 let release;const requests=[];
 const ctx=context({sb:{from(table){requests.push(table);const q={update(){return q},eq(){return q},then(resolve){return new Promise(r=>release=r).then(resolve);}};return q;}}});
 vm.runInContext(section('const recordSaveQueue = new WeakMap();','/* ===== Supabase Storage:'),ctx);
 const record={name:'Customer A',customerId:'customer-A',stage:'new',total:0};ctx.recordBusinesses.set(record,'A');
 const save=ctx.syncRecordToSupabase(record);
 await new Promise(resolve=>setImmediate(resolve));ctx.currentBusinessId='B';ctx.businessSessionVersion++;release({});
 await assert.rejects(save,/Business session changed/);assert.deepEqual(requests,['customers']);
 await assert.rejects(ctx.syncRecordToSupabase(record),/Business session changed/);assert.deepEqual(requests,['customers']);
});
test('startup waits for database load and no longer loads an unscoped cache',()=>{
 const auth=section('async function handleAuthedSession(session){','// Real "last active');
 assert.ok(auth.indexOf('await Promise.all([loadFromSupabase(),loadBusinessProfile()])')>=0&&auth.indexOf('await Promise.all([loadFromSupabase(),loadBusinessProfile()])')<auth.indexOf('showApp()'));
 assert.ok(!html.includes('if(!goals.length)loadState()'));
 for(const script of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g))if(script[1].trim())new vm.Script(script[1]);
});
test('auth clears the old business before waiting and never reveals an obsolete session',async()=>{
 let finishLoad;let shown=0;let hidden=0;
 const ctx=context({records:[{name:'A customer'}],goals:[{label:'A goal'}],currentUserId:'user-A',supabaseSyncTimer:null,clearAccountConnections(){},clearTimeout(){},showWorkspaceLoading(){hidden++},showAuth(){hidden++},showApp(){shown++},resolveProfile:async()=>({businessId:'B',role:'owner'}),window:{TK_MFA:{reset(){},requireFor:async()=>true},TK_SALES_PLATFORM:{reset(){}}},loadState(){return false},applyRoleVisibility(){},loadBusinessProfile:async()=>{},loadFromSupabase:()=>new Promise(resolve=>finishLoad=resolve)});
 vm.runInContext(section('async function handleAuthedSession(session){','// Real "last active'),ctx);
 const auth=ctx.handleAuthedSession({user:{id:'user-B'}});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(ctx.currentBusinessId,'B');assert.equal(ctx.records.length,0);assert.equal(ctx.goals.length,0);
 assert.equal(hidden,1);assert.equal(shown,0);
 ctx.businessSessionVersion++;ctx.currentBusinessId='C';finishLoad(true);await auth;
 assert.equal(shown,0);assert.equal(ctx.businessStateReady,false);
});

 test('fresh sign-in loads linked customer details without a separate contact cache',async()=>{
 const calls=[];let writes=0;
 const jobs=Array.from({length:3},(_,i)=>({id:'job'+i,customer_id:'c'+i,status:'new',details:{name:'',address:''},customer:{id:'c'+i,business_id:'A',name:'Customer '+i,email:'c'+i+'@example.test',phone:'021000000'+i,address:'Address '+i}}));
 const ctx=context({sb:{from(table){const q={select(fields){calls.push([table,fields]);return q},eq(){return q},order(){return q},range(start){return Promise.resolve({data:table==='jobs'?jobs.slice(start,start+2):[]});}};return q;}},newRecord:d=>({...d}),render(){if(ctx.businessStateReady)writes++;},renderAll(){if(ctx.businessStateReady)writes++;}});
 vm.runInContext(section('async function loadFromSupabase(){','function scheduleSupabaseSync(){'),ctx);
 assert.equal(await ctx.loadFromSupabase(),true);assert.equal(ctx.records.length,3);assert.equal(ctx.records[2].name,'Customer 2');assert.equal(ctx.records[2].address,'Address 2');assert.equal(ctx.records[2].email,'c2@example.test');assert.equal(writes,0);
 assert.ok(calls.some(([table,fields])=>table==='jobs'&&fields.includes('jobs_customer_id_fkey')));assert.ok(!calls.some(([table])=>table==='customers'));
 });
 test('missing customer never becomes a new blank profile',async()=>{
 const ctx=context({sb:{from(table){const q={select(){return q},eq(){return q},neq(){return q},order(){return q},range(start){if(start)return Promise.resolve({data:[]});return Promise.resolve({data:table==='jobs'?[{id:'job',customer_id:'original-customer',details:{}}]:[]});}};return q;}},newRecord:d=>({...d})});
 vm.runInContext(section('async function loadFromSupabase(){','function scheduleSupabaseSync(){'),ctx);
 await ctx.loadFromSupabase();assert.equal(ctx.records[0].customerId,'original-customer');assert.equal(ctx.records[0]._customerMissing,true);
 });
test('joined blank profiles stay protected and foreign customer data is rejected',async()=>{
 let customer={id:'c',business_id:'A',name:''};
 const ctx=context({sb:{from(table){const q={select(){return q},eq(){return q},order(){return q},range(start){return Promise.resolve({data:!start&&table==='jobs'?[{id:'job',customer_id:'c',customer,details:{}}]:[]});}};return q;}},newRecord:d=>({...d}),console:{error(){}}});
 vm.runInContext(section('async function loadFromSupabase(){','function scheduleSupabaseSync(){'),ctx);
 assert.equal(await ctx.loadFromSupabase(),true);assert.equal(ctx.records[0]._customerMissing,true);
 customer={id:'c',business_id:'B',name:'Other business'};
 assert.equal(await ctx.loadFromSupabase(),false);assert.notEqual(ctx.records[0].name,'Other business');assert.equal(ctx.businessStateReady,false);
});

test('blank historical job snapshots cannot overwrite recovered customer fields; archived tests stay hidden',async()=>{
 const ctx=context({sb:{from(table){const q={select(){return q},eq(){return q},neq(){return q},order(){return q},range(start){if(start)return Promise.resolve({data:[]});return Promise.resolve({data:table==='customers'?[{id:'c1',name:'Recovered Name',email:'recovered@example.test',phone:'0210000000',address:'7 Example Road',source:'Wix'}]:table==='jobs'?[{id:'j1',customer_id:'c1',customer:{id:'c1',name:'Recovered Name',email:'recovered@example.test',phone:'0210000000',address:'7 Example Road',source:'Wix'},details:{name:'',email:'',phone:'',address:'',source:''}},{id:'test',customer_id:'c1',details:{testLeadArchivedAt:123}}]:[]});}};return q;}},newRecord:d=>({...d})});
 vm.runInContext(section('async function loadFromSupabase(){','function scheduleSupabaseSync(){'),ctx);
 assert.equal(await ctx.loadFromSupabase(),true);assert.equal(ctx.records.length,1);assert.equal(ctx.records[0].name,'Recovered Name');assert.equal(ctx.records[0].email,'recovered@example.test');assert.equal(ctx.records[0].source,'Wix');
});

test('hydration coalesces a repeated submission but preserves separate quoted jobs for one customer',async()=>{
 const identity=require('../lead-identity.js');
 const rows=[{id:'blank-copy',customer_id:'c',status:'new',details:{externalSource:'wix',externalId:'submission',total:0}},
 {id:'quoted-job',customer_id:'c',quote_id:'quote-1',status:'quoted',details:{externalSource:'wix',externalId:'submission',total:465}},
 {id:'separate-job',customer_id:'c',quote_id:'quote-2',status:'quoted',details:{externalSource:'wix',externalId:'different-submission',total:300}}];
 const ctx=context({TK_LEAD_IDENTITY:identity,sb:{from(table){const q={select(){return q},eq(){return q},neq(){return q},order(){return q},range(start){if(start)return Promise.resolve({data:[]});return Promise.resolve({data:table==='customers'?[{id:'c',name:'Same Customer'}]:table==='jobs'?rows.map(row=>({...row,customer:{id:'c',name:'Same Customer'}})):[]});}};return q;}},newRecord:d=>({...d})});
 vm.runInContext(section('async function loadFromSupabase(){','function scheduleSupabaseSync(){'),ctx);
 assert.equal(await ctx.loadFromSupabase(),true);assert.equal(ctx.records.length,2);
 assert.deepEqual(Array.from(ctx.records,r=>r.jobId),['quoted-job','separate-job']);assert.equal(ctx.records[0].total,465);
});

test('intake returns its actual record, prevents redelivery and preserves same-time different submissions',()=>{
 const identity=require('../lead-identity.js');
 const ctx=context({window:{TK_LEAD_IDENTITY:identity},document:{getElementById(){return null;}},newRecord:d=>({id:7,...d}),
 normalizeReqSvc:v=>v,switchView(){},ensureRecordSynced:async()=>{},logActivity(){},sendLifecycleEmail(){},notifyOwner(){}});
 vm.runInContext(section('function ingestQuoteRequest(payload){','/* ===== Upload photos'),ctx);
 const payload={business_id:'A',external_id:'first',source:'wix',submittedAt:'2026-11-03T01:00:00Z',historicalImport:true,customer:{name:'Same Customer'},requestedServices:['House wash']};
 const a=ctx.ingestQuoteRequest(payload),again=ctx.ingestQuoteRequest({...payload});
 assert.strictEqual(a,again);assert.equal(ctx.records.length,1);assert.equal(a.externalId,'first');
 const b=ctx.ingestQuoteRequest({...payload,external_id:'second'});
 assert.notStrictEqual(a,b);assert.equal(ctx.records.length,2);assert.equal(a.id,b.id,'UI ids cannot be intake identity');
 assert.equal(ctx.ingestQuoteRequest({...payload,business_id:'B'}),undefined);
});

test('bulk autosave leaves incomplete profiles untouched and reports genuine save failures',async()=>{
 const calls=[],notices=[];
 const ctx=context({records:[{id:1,name:'Customer details unavailable',_customerMissing:true},{id:2,name:'Valid Customer'},{id:3,name:'Failing Customer'}],
 syncRecordToSupabase:async r=>{calls.push(r.id);if(r.id===3)throw Error('Database unavailable');},toast:m=>notices.push(m),console:{error(){}}});
 vm.runInContext(section('async function syncAllToSupabase(){','// Serialize saves'),ctx);
 await ctx.syncAllToSupabase();assert.deepEqual(calls,[2,3]);assert.equal(notices.length,1);assert.match(notices[0],/Failing Customer/);
});

test('confirmed contact repair clears the incomplete flag without changing the linked job',async()=>{
 const fields={'cp-name':'Recovered Name','cp-phone':'0210000000','cp-email':'customer@example.test','cp-address':'1 Example Road','cp-suburb':'Auckland','cp-source':'Manual'},filters=[];
 const ctx=context({customerProfileCtx:{customerId:'original-customer'},records:[{id:1,customerId:'original-customer',jobId:'original-job',_customerMissing:true}],
 document:{getElementById:id=>({value:fields[id]})},saveState(){},renderCustomerProfile(){},
 sb:{from(){return {update(){return this},eq(k,v){filters.push([k,v]);return this},select(){return this},single:async()=>({data:{id:'original-customer'},error:null})}}}});
 vm.runInContext(section('async function saveCustomerContact(btn){','async function saveCustomerNotes'),ctx);
 await ctx.saveCustomerContact();assert.equal(ctx.records[0]._customerMissing,false);assert.equal(ctx.records[0].name,'Recovered Name');assert.equal(ctx.records[0].jobId,'original-job');assert.ok(filters.some(([k,v])=>k==='business_id'&&v==='A'));
});


test('company salesperson changes reach other sessions without ServiceM8 and without autosaving',async()=>{
 const row={id:'job-shared',business_id:'A',details:{assignedSalespersonId:'servicem8:luca',salespersonName:'Luca Anderson'}};
 let renders=0,loads=0,editing=false;
 const ctx=context({records:[{id:1,jobId:'job-shared',name:'Customer',assignedSalespersonId:'servicem8:elliot',salespersonName:'Elliot Gulik',salesNotes:'Draft note'}],document:{querySelector(){return editing?{}:null;},activeElement:null},render(){assert.equal(ctx.businessStateReady,false);renders++;},renderAll(){},loadFromSupabase:async()=>{loads++;}});
 vm.runInContext(section('function applySharedSalespersonUpdate(row){','async function handleServiceM8CalendarRealtimeEvent('),ctx);
 await ctx.handleServiceM8JobRealtimeEvent({new:row});
 assert.equal(ctx.records[0].salespersonName,'Luca Anderson');assert.equal(ctx.records[0].salesNotes,'Draft note');assert.equal(renders,1);assert.equal(loads,0);assert.equal(ctx.businessStateReady,true);
 // Duplicate deliveries do nothing; another company's data is ignored.
 await ctx.handleServiceM8JobRealtimeEvent({new:row});assert.equal(renders,1);
 await ctx.handleServiceM8JobRealtimeEvent({new:{...row,business_id:'B',details:{salespersonName:'Other company'}}});assert.equal(ctx.records[0].salespersonName,'Luca Anderson');
 // Clearing the assignee propagates too, even while an editor is open.
 editing=true;await ctx.handleServiceM8JobRealtimeEvent({new:{...row,details:{assignedSalespersonId:null,salespersonName:null}}});
 assert.equal(ctx.records[0].assignedSalespersonId,null);assert.equal(ctx.records[0].salesNotes,'Draft note');assert.equal(renders,1);
});

test('a saved salesperson is restored on another company member’s fresh session',async()=>{
 let job={id:'job-shared',business_id:'A',customer_id:'customer-shared',status:'new',details:{}},customer={id:'customer-shared',business_id:'A',name:'Shared Customer'};
 function db(){return {from(table){let patch,filters=[];const q={select(){return q;},eq(k,v){filters.push([k,v]);return q;},order(){return q;},update(value){patch=value;return q;},then(resolve){assert.ok(filters.some(([k,v])=>k==='business_id'&&v==='A'));if(table==='jobs')job={...job,...structuredClone(patch)};else customer={...customer,...structuredClone(patch)};return Promise.resolve({error:null}).then(resolve);},range(start){return Promise.resolve({data:table==='jobs'&&!start?[{...structuredClone(job),customer:structuredClone(customer)}]:[]});}};return q;}};}
 const writer=context({currentUserId:'elliot',sb:db(),isWon:()=>false});
 vm.runInContext(section('const recordSaveQueue = new WeakMap();','/* ===== Supabase Storage:'),writer);
 const r={id:1,jobId:job.id,customerId:customer.id,name:customer.name,stage:'new',total:0,assignedSalespersonId:'servicem8:luca',salespersonName:'Luca Anderson'};writer.recordBusinesses.set(r,'A');
 await writer.syncRecordToSupabase(r);assert.equal(job.details.assignedSalespersonId,'servicem8:luca');
 const reader=context({currentUserId:'luca',sb:db(),newRecord:d=>({...d})});
 vm.runInContext(section('async function loadFromSupabase(){','function scheduleSupabaseSync(){'),reader);
 assert.equal(await reader.loadFromSupabase(),true);assert.equal(reader.records[0].salespersonName,'Luca Anderson');assert.equal(reader.records[0].assignedSalespersonId,'servicem8:luca');
});

test('startup opens the workspace after account data and pricing, before optional integrations',async()=>{
 let jobsReady,pricingReady,shown=0,scheduled=0,jobsStarted=false,pricingStarted=false;
 const ctx=context({currentUserId:'owner',supabaseSyncTimer:null,clearTimeout(){},showWorkspaceLoading(){},showApp(){shown++},subscribeRealtime(){},resolveProfile:async()=>({businessId:'A',role:'owner'}),TK_MFA:{requireFor:async()=>true},loadState(){},applyRoleVisibility(){},loadFromSupabase(){jobsStarted=true;return new Promise(resolve=>jobsReady=resolve)},loadBusinessProfile(){pricingStarted=true;return new Promise(resolve=>pricingReady=resolve)},seedDocTemplateFromProfile(){},preloadLogoDataUrl(){},sessionStorage:{getItem:()=>null},switchView(){},location:{search:''},dispatchEvent(){},Event:class{},setTimeout(fn){scheduled++;return 1}});
 vm.runInContext(section('async function handleAuthedSession(session){','// Real "last active'),ctx);
 const start=ctx.handleAuthedSession({user:{id:'owner'}});await new Promise(resolve=>setImmediate(resolve));assert.equal(jobsStarted,true);assert.equal(pricingStarted,true);
 jobsReady(true);await new Promise(resolve=>setImmediate(resolve));assert.equal(shown,0,'pricing must be loaded before quoting is available');pricingReady();await start;
 assert.equal(shown,1);assert.equal(scheduled,1,'optional hydration is scheduled after the visible workspace');assert.equal(ctx.businessStateReady,true);
});

test('background save skips records that have not changed since they were loaded or saved',async()=>{
 const calls=[];const a={id:1,name:'Unchanged',customerId:'c1',jobId:'j1'},b={id:2,name:'Edited',customerId:'c2',jobId:'j2'},c={id:3,name:'New lead'};
 const ctx=context({records:[a,b,c],syncRecordToSupabase:async r=>{calls.push(r.id);},console:{error(){}}});
 vm.runInContext(section('async function syncAllToSupabase(){','// Serialize saves'),ctx);
 vm.runInContext('markRecordsSynced(records)',ctx);
 b.notes='Call back Friday';
 await ctx.syncAllToSupabase();
 assert.deepEqual(calls,[2,3],'only the edited record and the one without database ids are saved');
});
