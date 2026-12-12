const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {PGlite}=require('@electric-sql/pglite');

async function setup(){
 const db=new PGlite();
 await db.exec(`create role anon;create role authenticated;create role service_role;
 create table public.businesses(id text primary key);
 create table public.users(id uuid primary key,business_id text,role text);
 insert into businesses values('nova'),('other');
 insert into users values('00000000-0000-0000-0000-000000000001','nova','owner'),('00000000-0000-0000-0000-000000000002','nova','technician'),('00000000-0000-0000-0000-000000000003','other','owner');
 create or replace function public.current_business_id() returns text language sql stable security definer as $$ select business_id from public.users where id=nullif(current_setting('request.uid',true),'')::uuid $$;
 create or replace function public.current_business_role() returns text language sql stable security definer as $$ select role from public.users where id=nullif(current_setting('request.uid',true),'')::uuid $$;
 grant execute on function public.current_business_id(), public.current_business_role() to authenticated;
 grant usage on schema public to authenticated, service_role;`);
 await db.exec(fs.readFileSync('supabase/migrations/20261213090000_duet_ai_automation.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261214090000_duet_ai_journeys.sql','utf8'));
 return db;
}
const OWNER='00000000-0000-0000-0000-000000000001',TECH='00000000-0000-0000-0000-000000000002',OTHER='00000000-0000-0000-0000-000000000003';

test('AI automations default to off and Draft Only; autonomous needs an explicit unlock',async()=>{
 const db=await setup();try{
  await db.exec("insert into ai_automation_settings(business_id,automation) values('nova','email_assistant')");
  const r=(await db.query("select enabled,mode from ai_automation_settings")).rows[0];
  assert.deepEqual(r,{enabled:false,mode:'draft'});
  await assert.rejects(db.exec("update ai_automation_settings set mode='autonomous'"),/check/i);
  await db.exec("update ai_automation_settings set autonomous_unlocked=true, mode='autonomous'");
  const g=(await db.query("insert into ai_global_controls(business_id) values('nova') returning target_margin,shadow_mode,emergency_stop")).rows[0];
  assert.equal(Number(g.target_margin),0.55);assert.equal(g.shadow_mode,true);assert.equal(g.emergency_stop,false);
 }finally{await db.close();}
});

test('approval items are idempotent and can be decided exactly once',async()=>{
 const db=await setup();try{
  const ins="insert into ai_approval_items(business_id,kind,automation,idempotency_key,title,payload) values('nova','email_draft','email_assistant','email-draft:1','Reply','{}') returning id";
  const id=(await db.query(ins)).rows[0].id;
  await assert.rejects(db.query(ins),/duplicate|unique/i);
  await db.query("select decide_ai_approval('nova',$1,$2,'approved',null,'ok')",[id,OWNER]);
  await assert.rejects(db.query("select decide_ai_approval('nova',$1,$2,'rejected',null,null)",[id,OWNER]),/no longer pending/);
  await assert.rejects(db.query("select decide_ai_approval('other',$1,$2,'approved',null,null)",[id,OTHER]),/no longer pending/);
  const log=(await db.query("select stage,actor from ai_activity_log")).rows;
  assert.deepEqual(log,[{stage:'approval_approved',actor:OWNER}]);
 }finally{await db.close();}
});

test('only one active model per kind; promotion retires the previous version (rollback = promote old one)',async()=>{
 const db=await setup();try{
  const add=v=>db.query("insert into ml_model_versions(business_id,model_kind,version,algorithm,params,metrics,train_count,holdout_count) values('nova','duration',$1,'ridge_log','{}','{}',10,3) returning id",[v]);
  const a=(await add(1)).rows[0].id,b=(await add(2)).rows[0].id;
  await db.query("select promote_ml_model('nova',$1,'test')",[a]);
  await db.query("select promote_ml_model('nova',$1,'test')",[b]);
  let rows=(await db.query("select version,status from ml_model_versions order by version")).rows;
  assert.deepEqual(rows,[{version:1,status:'retired'},{version:2,status:'active'}]);
  await db.query("select promote_ml_model('nova',$1,'rollback')",[a]);
  rows=(await db.query("select version,status from ml_model_versions order by version")).rows;
  assert.deepEqual(rows,[{version:1,status:'active'},{version:2,status:'retired'}]);
  await assert.rejects(db.query("select promote_ml_model('other',$1,'x')",[a]),/not found/);
 }finally{await db.close();}
});

test('unknown measurements cannot carry a value; provenance is required',async()=>{
 const db=await setup();try{
  const m=(await db.query("insert into property_measurements(business_id,address) values('nova','1 Test St') returning id")).rows[0].id;
  await assert.rejects(db.query("insert into property_surfaces(business_id,measurement_id,surface,quantity,unit,provenance,source) values('nova',$1,'roof',120,'m2','unknown','derived')",[m]),/check/i);
  await db.query("insert into property_surfaces(business_id,measurement_id,surface,quantity,unit,provenance,source) values('nova',$1,'roof',null,'m2','unknown','derived')",[m]);
  await db.query("insert into property_surfaces(business_id,measurement_id,surface,quantity,unit,provenance,source) values('nova',$1,'driveway',95,'m2','estimated','ai_outline')",[m]);
 }finally{await db.close();}
});

test('RLS: owners read their own business only; technicians and other businesses see nothing; sensitive tables are backend-only',async()=>{
 const db=await setup();try{
  await db.exec("insert into ai_activity_log(business_id,automation,stage,summary) values('nova','email_assistant','x','nova row'),('other','email_assistant','x','other row')");
  await db.exec("insert into ml_training_records(business_id,dataset,source,source_ref,occurred_at,service,features,target,reliability) values('nova','pricing','servicem8','a',now(),'deck','{}','{}','verified')");
  const as=async(uid,sql)=>{await db.exec(`set request.uid='${uid}';set role authenticated`);try{return (await db.query(sql)).rows}finally{await db.exec('reset role')}};
  assert.deepEqual((await as(OWNER,'select summary from ai_activity_log')).map(r=>r.summary),['nova row']);
  assert.deepEqual(await as(TECH,'select summary from ai_activity_log'),[]);
  assert.deepEqual((await as(OTHER,'select summary from ai_activity_log')).map(r=>r.summary),['other row']);
  await assert.rejects(as(OWNER,'select * from ml_training_records'),/permission denied/);
  await assert.rejects(as(OWNER,'select * from ai_email_triage'),/permission denied/);
  await assert.rejects(as(OWNER,"insert into ai_activity_log(business_id,automation,stage,summary) values('nova','x','x','forged')"),/permission denied/);
 }finally{await db.close();}
});

test('bookings: the same crew member cannot be reserved twice for one start; cancelled rows free the slot',async()=>{
 const db=await setup();try{
  const ins=(k)=>db.query("insert into ai_bookings(business_id,staff_key,start_utc,end_utc,idempotency_key) values('nova','servicem8:a','2026-12-17 09:00+13','2026-12-17 12:00+13',$1) returning id",[k]);
  const a=(await ins('j1:a')).rows[0].id;
  await assert.rejects(ins('j2:a'),/duplicate|unique/i);
  await db.query("update ai_bookings set status='cancelled' where id=$1",[a]);
  await ins('j2:a');
  assert.equal((await db.query("select count(*)::int as n from ai_bookings where status='reserved'")).rows[0].n,1);
 }finally{await db.close();}
});

test('live actions can only be activated by an owner and record who, when and the settings snapshot',async()=>{
 const db=await setup();try{
  await assert.rejects(db.query("select activate_ai_live_actions('nova',$1,true,'{\"x\":1}'::jsonb)",[TECH]),/owner/i);
  await assert.rejects(db.query("select activate_ai_live_actions('nova',$1,true,'{}'::jsonb)",[OTHER]),/owner/i);
  const r=(await db.query("select * from activate_ai_live_actions('nova',$1,true,'{\"eligible\":[\"house_wash\"]}'::jsonb)",[OWNER])).rows[0];
  assert.equal(r.live_actions_enabled,true);assert.equal(r.activated_by,OWNER);assert.ok(r.activated_at);assert.deepEqual(r.activation_snapshot,{eligible:['house_wash']});
  const off=(await db.query("select * from activate_ai_live_actions('nova',$1,false,null)",[OWNER])).rows[0];
  assert.equal(off.live_actions_enabled,false);assert.deepEqual(off.activation_snapshot,{eligible:['house_wash']},'snapshot of the last activation is kept');
  assert.equal((await db.query("select count(*)::int as n from ai_activity_log where stage='live_actions_changed'")).rows[0].n,2);
  // journeys and attributes enforce their enums
  await assert.rejects(db.query("insert into ai_journeys(business_id,state) values('nova','flying')"),/check/i);
  await assert.rejects(db.query("insert into ai_property_attributes(business_id,attribute,status) values('nova','perimeter_m','guessed')"),/check/i);
  await assert.rejects(db.query("insert into ai_validation_properties(business_id,address,split,truth) values('nova','1 A St','test','{}')"),/check/i);
 }finally{await db.close();}
});
