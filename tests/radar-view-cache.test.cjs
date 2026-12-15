const test = require('node:test'); const assert = require('node:assert/strict')
const { create } = require('../radar-view-cache.js')

test('warm reads reuse data and concurrent reads share one request', async () => {
 let calls=0,resolve
 const cache=create({scope:()=> 'user:business:session',request:()=>{calls++;return new Promise(r=>resolve=r)}})
 const a=cache.read('/approvals'),b=cache.read('/approvals')
 await Promise.resolve();assert.equal(calls,1);resolve({items:[1]})
 assert.deepEqual(await a,await b);assert.deepEqual(await cache.read('/approvals'),{items:[1]});assert.equal(calls,1)
})
test('expired entries refresh, explicit refresh bypasses TTL, and mutations can invalidate', async()=>{
 let now=0,calls=0
 const cache=create({scope:()=> 'one',now:()=>now,ttl:30000,request:async()=>++calls})
 assert.equal(await cache.read('/overview'),1);now=29999;assert.equal(await cache.read('/overview'),1)
 now=30001;assert.equal(await cache.read('/overview'),2)
 assert.equal(await cache.read('/overview',{fresh:true}),3)
 cache.clear();assert.equal(await cache.read('/overview'),4)
})
test('different users, businesses and sessions never reuse cached results', async()=>{
 let owner='u1:b1:s1',calls=0
 const cache=create({scope:()=>owner,request:async()=>({owner,calls:++calls})})
 for(const next of ['u1:b1:s1','u1:b2:s1','u2:b2:s1','u2:b2:s2']){
  owner=next;assert.equal((await cache.read('/approvals')).owner,next)
 }
 assert.equal(calls,4)
})
test('a late response from an old account cannot enter the new account cache', async()=>{
 let owner='old',resolve
 const cache=create({scope:()=>owner,request:()=>new Promise(r=>resolve=r)})
 const old=cache.read('/approvals');await Promise.resolve();owner='new';resolve({private:'old'})
 await assert.rejects(old,/account changed/)
 let next;const promise=cache.read('/approvals');await Promise.resolve();next=resolve;next({private:'new'})
 assert.deepEqual(await promise,{private:'new'})
})
test('invalidation aborts pending reads and refuses late results',async()=>{
 let resolve,signal
 const cache=create({scope:()=> 'one',request:(_,opts)=>{signal=opts.signal;return new Promise(r=>resolve=r)}})
 const result=cache.read('/activity');await Promise.resolve();cache.clear()
 assert.equal(signal.aborted,true);resolve({outdated:true});await assert.rejects(result,/account changed/)
})
test('failed requests can be retried and do not cache errors',async()=>{
 let calls=0
 const cache=create({scope:()=> 'one',request:async()=>{if(++calls===1)throw Error('offline');return 'recovered'}})
 await assert.rejects(cache.read('/overview'),/offline/);assert.equal(await cache.read('/overview'),'recovered')
})
