const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {PGlite}=require('@electric-sql/pglite');
const nova='041e386f-beeb-4dd8-a515-e4293629a921';
test('Nova-only hourly quote expiry preserves replies, wins, bookings and remote links; cancellation is idempotent',async()=>{
 const db=new PGlite();
 try{
 await db.exec(`create role anon;create role authenticated;create role service_role;
 create table businesses(id text primary key,pricing_config jsonb);
 create table customers(id text primary key,business_id text,email text);
 create table quotes(id text primary key,business_id text,lead_id text,status text);
 create table jobs(id text primary key,business_id text,quote_id text,customer_id text,status text,scheduled_date date,details jsonb);
 create table quote_versions(business_id text,quote_id text,snapshot jsonb);
 create table external_object_mappings(business_id text,object_type text,local_id text);
 create table servicem8_object_map(business_id text,local_type text,local_id text,sm8_type text);
 create table servicem8_handoffs(business_id text,job_id text);
 create table integration_tasks(business_id text,kind text,payload jsonb);
 create table emails(business_id text,customer_id text,direction text,sent_at timestamptz,from_address text);
 create table activity_log(business_id text,customer_id text,job_id text,type text,created_at timestamptz,detail jsonb,summary text);
 create schema cron;create table cron.schedules(name text primary key,schedule text,command text);
 create function cron.schedule(text,text,text) returns integer language sql as $$
 insert into cron.schedules values($1,$2,$3) on conflict(name) do update set schedule=$2,command=$3 returning 1;$$;`);
 await db.query('insert into businesses values($1,$2),($3,$4)',[nova,{otherSetting:1},'other',{otherSetting:2}]);
 const migration=fs.readFileSync('supabase/migrations/20261130223534_nova_unanswered_quote_expiry.sql','utf8');
 await db.exec(fs.readFileSync('supabase/migrations/20261018102804_pipeline_quote_decline.sql','utf8'));
 await db.exec(migration);await db.exec(migration);
 assert.equal((await db.query('select count(*) n from cron.schedules')).rows[0].n,1);
 assert.deepEqual((await db.query("select pricing_config from businesses where id='other'")).rows[0].pricing_config,{otherSetting:2});
 const old=Date.now()-21*86400000,recent=Date.now()-2*86400000;
 async function seed(id,{business=nova,status='quoted',quote='sent',details={},sent=old,date=null}={}){
  await db.query('insert into customers values($1,$2,$3)',[id,business,id+'@example.test']);
  await db.query('insert into quotes values($1,$2,$1,$3)',[id,business,quote]);
  await db.query('insert into jobs values($1,$2,$1,$1,$3,$4,$5)',[id,business,status,date,{quoteSentAt:sent,total:115,services:[{svc:'wash',fixedPrice:115}],...details}]);
 }
 await seed('eligible');await seed('foreign',{business:'other'});await seed('recent',{sent:recent});
 await seed('resent',{details:{lastQuoteSentAt:recent}});await seed('missing',{sent:null});await seed('invalid',{sent:'bad'});
 await seed('invalid-resend',{details:{lastQuoteSentAt:'bad'}});await seed('accepted',{quote:'accepted'});
 for(const status of ['won','scheduled','completed','paid','cancelled'])await seed(status,{status});
 await seed('booking',{date:'2026-12-01'});await seed('responded',{details:{clientResponded:true}});
 await seed('remote',{details:{serviceM8Status:'Work Order'}});
 await seed('mapped');await db.exec(`insert into external_object_mappings values('${nova}','job','mapped')`);
 await seed('legacy-map');await db.exec(`insert into servicem8_object_map values('${nova}','job','legacy-map','job')`);
 await seed('handoff');await db.exec(`insert into servicem8_handoffs values('${nova}','handoff')`);
 await seed('queued-handoff');await db.exec(`insert into integration_tasks values('${nova}','handoff','{"jobId":"queued-handoff"}')`);
 await seed('approved-version');await db.exec(`insert into quote_versions values('${nova}','approved-version','{"accepted":true}')`);
 await seed('reply');await db.query('insert into emails values($1,$2,$3,now(),null)',[nova,'reply','received']);
 await seed('email-only');await db.query('insert into emails values($1,null,$2,now(),$3)',[nova,'received','Customer <email-only@example.test>']);
 await seed('question');await db.query('insert into activity_log values($1,$2,$2,$3,now(),$4,$5)',[nova,'question','note',{action:'question'},'Question']);
 await seed('public-question');await db.query('insert into activity_log values($1,$2,$2,$3,now(),$4,$5)',[nova,'public-question','note',{message:'Can we change the day?'},'Customer asked a question about their quote: "Can we change the day?"']);
 await seed('earlier-reply',{sent:Date.now()-35*86400000,details:{lastQuoteSentAt:old}});
 await db.query("insert into emails values($1,$2,'received',now()-interval '25 days',null)",[nova,'earlier-reply']);
 // Another tenant's identically linked reply must never affect Nova selection.
 await db.query('insert into emails values($1,$2,$3,now(),null)',['other','eligible','received']);
 const run=()=>db.query('select turnkey_private.expire_unanswered_quotes($1) n',[nova]);
 assert.equal((await run()).rows[0].n,1);assert.equal((await run()).rows[0].n,0);
 assert.equal((await db.query("select turnkey_private.expire_unanswered_quotes('other') n")).rows[0].n,0);
 const rows=(await db.query('select * from jobs')).rows;
 const expired=rows.find(r=>r.id==='eligible');assert.equal(expired.status,'cancelled');
 assert.equal(expired.details.total,115);assert.equal(expired.details.services[0].fixedPrice,115);
 assert.match(expired.details.lostReason,/20 days/);assert.equal(expired.details.salesHistory.length,1);
 for(const row of rows.filter(r=>!['eligible','cancelled'].includes(r.id)))assert.notEqual(row.status,'cancelled',row.id);
 assert.equal((await db.query("select status from quotes where id='eligible'")).rows[0].status,'declined');
 await assert.rejects(db.exec("update quotes set status='accepted' where id='eligible'"),/expired after 20 days/);
 await db.query('update businesses set pricing_config=$1 where id=$2',[{quoteExpiryAfter20Days:false},nova]);
 await seed('disabled');assert.equal((await run()).rows[0].n,0);
 assert.equal((await db.query("select has_function_privilege('authenticated','turnkey_private.expire_unanswered_quotes(text)','execute') allowed")).rows[0].allowed,false);
 }finally{await db.close();}
});
