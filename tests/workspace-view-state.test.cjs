const {test}=require('node:test'),assert=require('node:assert/strict');
const {create}=require('../workspace-view-state.js');
test('returning to a loaded page reuses its live view instead of rebuilding it',()=>{
 let calls=0,time=0;const c=create({scope:()=> 'user:business:1',now:()=>time,ttl:60000});
 const draw=()=>({node:++calls});
 const first=c.visit('customers',draw);time=20000;
 assert.equal(c.visit('customers',draw),first);assert.equal(c.visit('customers',draw),first);assert.equal(calls,1);
 time=60001;assert.notEqual(c.visit('customers',draw),first);assert.equal(calls,2);
});
test('background warming and opening the same page share the pending load',async()=>{
 let resolve,calls=0;const c=create({scope:()=> 'one'});const draw=()=>{calls++;return new Promise(r=>resolve=r)};
 const a=c.visit('worklog',draw,{background:true}),b=c.visit('worklog',draw);
 assert.equal(a,b);assert.equal(calls,1);resolve('ready');await a;assert.equal(c.has('worklog'),true);
});
test('unsaved drafts survive navigation, expiration and background invalidation',()=>{
 let calls=0,time=0;const c=create({scope:()=> 'one',now:()=>time});const draw=()=>++calls;
 c.visit('pricing',draw);c.dirty('pricing');c.invalidate();time=120000;
 c.visit('pricing',draw);c.visit('pricing',draw,{background:true});assert.equal(calls,1);
 c.dirty('pricing',false);c.visit('pricing',draw);assert.equal(calls,2);
});
test('confirmed data changes invalidate clean views',()=>{
 let calls=0;const c=create({scope:()=> 'one'});const draw=()=>++calls;
 c.visit('pipeline',draw);c.invalidate();c.visit('pipeline',draw);assert.equal(calls,2);
});
test('user, business, role and session changes never reuse a cached page',()=>{
 let owner='user1:biz1:v1:owner',calls=0;const c=create({scope:()=>owner});const draw=()=>++calls;
 for(const next of ['user1:biz1:v1:owner','user1:biz2:v1:owner','user2:biz2:v1:owner','user2:biz2:v2:owner','user2:biz2:v2:technician']){owner=next;c.visit('customers',draw);}
 assert.equal(calls,5);c.reset();c.visit('customers',draw);assert.equal(calls,6);
});
test('a previous session finishing late cannot prime the next session cache',async()=>{
 let owner='one',resolve;const c=create({scope:()=>owner});
 const old=c.visit('inbox',()=>new Promise(r=>resolve=r));owner='two';c.visit('inbox',()=> 'new');resolve('private-old');await old;
 assert.equal(c.visit('inbox',()=> 'should not run'),'new');
});
test('failed loads can be retried immediately',async()=>{
 const c=create({scope:()=> 'one'});
 await assert.rejects(c.visit('inbox',async()=>{throw Error('offline')}),/offline/);
 assert.equal(c.has('inbox'),false);assert.equal(await c.visit('inbox',async()=> 'recovered'),'recovered');
});
test('render-only work can be distinguished from data mutations without nested invalidations',()=>{
 const c=create({scope:()=> 'one'});let drawing=false;
 c.visit('dashboard',()=>{drawing=c.isDrawing()});assert.equal(drawing,true);assert.equal(c.isDrawing(),false);
 assert.throws(()=>c.visit('bad',()=>{throw Error('bad')}));assert.equal(c.isDrawing(),false);
});
