const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync(require('node:path').join(__dirname,'../index.html'),'utf8');
test('device subscription saves opt-in and opt-out scoped to the current company and user',async()=>{
 const calls=[],scope={currentBusinessId:'company',currentUserId:'user',console:{log(){},error(){}},sb:{from(table){assert.equal(table,'notification_subscriptions');return {async upsert(row,options){calls.push({row,options});return {error:null}}}}}};
 vm.createContext(scope);const a=html.indexOf('async function syncPushSubscription('),b=html.indexOf('// iOS Safari',a);vm.runInContext(html.slice(a,b),scope);
 assert.equal(await scope.syncPushSubscription('device',true),true);assert.equal(await scope.syncPushSubscription('device',false),true);
 assert.equal(calls[0].row.enabled,true);assert.equal(calls[1].row.enabled,false);assert(calls.every(c=>c.row.business_id==='company'&&c.row.user_id==='user'));assert.equal(calls[0].options.onConflict,'onesignal_subscription_id');
});
test('failed device registration never claims success',async()=>{
 const scope={currentBusinessId:'company',currentUserId:'user',console:{log(){},error(){}},sb:{from(){return {async upsert(){return {error:{message:'offline'}}}}}}};vm.createContext(scope);const a=html.indexOf('async function syncPushSubscription('),b=html.indexOf('// iOS Safari',a);vm.runInContext(html.slice(a,b),scope);assert.equal(await scope.syncPushSubscription('device'),false);
});
