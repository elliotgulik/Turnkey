import test from 'node:test';
import assert from 'node:assert/strict';
process.env.ONESIGNAL_APP_ID='test-app';process.env.ONESIGNAL_API_KEY='test-private-key';process.env.FRONTEND_URL='https://turnkeycrm.net';
const {sendNotification}=await import('./notifications.js');
const target={business_id:'company-A',user_id:'owner-A',type:'new_lead',title:'Test alert',message:'This is a test',url:'/index.html?open=leads'};
function database(){const events=[],updates=[],filters=[];return {events,updates,filters,from(table){if(table==='notifications')return {async insert(row){events.push(row);return {error:null}},update(row){updates.push(row);const q={eq(k,v){filters.push([table,k,v]);return q},then(resolve){return Promise.resolve({error:null}).then(resolve)}};return q}};const q={select(){return q},eq(k,v){filters.push([table,k,v]);return q},maybeSingle(){return q},then(resolve){return Promise.resolve({data:table==='notification_preferences'?{push_enabled:true}:[{onesignal_subscription_id:'phone-A'}],error:null}).then(resolve)}};return q}};}
test('push uses documented API authorization and full HTTPS URL, targeting only the company/user device',async()=>{
 const db=database();let request;const original=globalThis.fetch;globalThis.fetch=async(url,options)=>{request={url,options};return {ok:true,status:200,json:async()=>({id:'notification-ID',recipients:1})}};
 try{const result=await sendNotification(db,target);assert.equal(result.ok,true);assert.equal(request.url,'https://api.onesignal.com/notifications?c=push');assert.equal(request.options.headers.Authorization,'Key test-private-key');const body=JSON.parse(request.options.body);assert.equal(body.url,'https://turnkeycrm.net/index.html?open=leads');assert.deepEqual(body.include_subscription_ids,['phone-A']);assert(db.filters.some(f=>f[1]==='business_id'&&f[2]==='company-A'));assert(db.filters.some(f=>f[1]==='user_id'&&f[2]==='owner-A'));}finally{globalThis.fetch=original}
});
test('provider rejection returns an actionable error and saves safe diagnostics without the key',async()=>{
 const db=database(),original=globalThis.fetch;globalThis.fetch=async()=>({ok:false,status:403,json:async()=>({errors:['test-private-key rejected']})});
 try{const result=await sendNotification(db,target);assert.equal(result.ok,false);assert.equal(result.code,'push_credentials_rejected');assert.match(result.error,/Render/);assert.doesNotMatch(JSON.stringify([result,db.updates]),/test-private-key/);assert.equal(db.updates[0].data.push.providerStatus,403);}finally{globalThis.fetch=original}
});
test('HTTP success without a notification ID does not falsely report that push was sent',async()=>{
 const db=database(),original=globalThis.fetch;globalThis.fetch=async()=>({ok:true,status:200,json:async()=>({id:'',errors:['All included players are not subscribed']})});
 try{const result=await sendNotification(db,target);assert.equal(result.ok,false);assert.equal(result.code,'push_no_recipients');}finally{globalThis.fetch=original}
});
test('external notification URLs never reach the provider',async()=>{
 const db=database(),original=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;throw Error('must not send')};
 try{const result=await sendNotification(db,{...target,url:'https://other.example'});assert.equal(result.ok,false);assert.equal(result.code,'invalid_push_url');assert.equal(calls,0);}finally{globalThis.fetch=original}
});
