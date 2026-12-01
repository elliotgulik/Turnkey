const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {PGlite}=require('@electric-sql/pglite');
test('completion requires stored before/after photos and creates one private alert per company owner',async()=>{
 const db=new PGlite();try{
 await db.exec(`create role anon;create role authenticated;create role service_role;create schema turnkey_private;create schema storage;
 create table storage.objects(bucket_id text,name text);
 create table users(id text,business_id text,role text);
 create table customers(id text,business_id text,name text);
 create table jobs(id text,business_id text,customer_id text);
 create table attachments(business_id text,job_id text,kind text,path text);
 create table post_job_checklists(business_id text,job_id text,employee_id text,employee_name text,completed_at timestamptz,primary key(job_id,employee_id));
 create table notifications(business_id text,user_id text,type text,title text,message text,url text,data jsonb,read boolean default false);
 insert into users values('owner1','nova','owner'),('owner2','nova','owner'),('worker','nova','technician'),('other-owner','other','owner');
 insert into customers values('customer','nova','Test Customer');insert into jobs values('job','nova','customer');
 insert into post_job_checklists values('nova','job','worker','Employee',null);`);
 const path='supabase/migrations/20261201223735_checklist_photos_owner_notifications.sql';await db.exec(fs.readFileSync(path,'utf8'));
 const complete=()=>db.exec("update post_job_checklists set completed_at=now() where job_id='job'");
 await assert.rejects(complete(),/before photo/);
 await db.exec("insert into attachments values('nova','job','before_photo','nova/job-photos/job/before_photo/a.jpg')");
 await assert.rejects(complete(),/before photo/); // metadata alone is insufficient
 await db.exec("insert into storage.objects values('turnkey-uploads','nova/job-photos/job/before_photo/a.jpg')");
 await assert.rejects(complete(),/after photo/);
 await db.exec("insert into attachments values('other','job','after_photo','other/job-photos/job/after_photo/a.jpg');insert into storage.objects values('turnkey-uploads','other/job-photos/job/after_photo/a.jpg')");
 await assert.rejects(complete(),/after photo/); // foreign business cannot satisfy it
 await db.exec("insert into attachments values('nova','job','after_photo','nova/job-photos/job/after_photo/b.jpg');insert into storage.objects values('turnkey-uploads','nova/job-photos/job/after_photo/b.jpg')");
 await complete();await complete();
 const alerts=(await db.query('select * from notifications order by user_id')).rows;
 assert.deepEqual(alerts.map(r=>r.user_id),['owner1','owner2']);assert.match(alerts[0].message,/Employee.*Test Customer/);assert.equal(alerts[0].data.jobId,'job');
 await db.exec("update notifications set read=true where user_id='owner1'");assert.equal((await db.query("select read from notifications where user_id='owner2'")).rows[0].read,false);
 await db.exec("delete from attachments;update post_job_checklists set employee_name='Employee' where job_id='job'"); // immutable historical completion is not revalidated
 assert.equal((await db.query('select count(*) n from notifications')).rows[0].n,2);
 }finally{await db.close();}
});
