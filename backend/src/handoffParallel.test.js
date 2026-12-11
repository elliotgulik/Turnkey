import test from 'node:test';
import assert from 'node:assert/strict';
import {completeHandoffLanes} from './handoffParallel.js';
test('all independent lanes start before any completes', async()=>{
 const started=[],release=[];
 const pending=completeHandoffLanes([0,1,2].map(i=>()=>{started.push(i);return new Promise(resolve=>release.push(()=>resolve(i)));}));
 await Promise.resolve();assert.deepEqual(started,[0,1,2]);release.forEach(fn=>fn());assert.deepEqual(await pending,[0,1,2]);
});
test('failure waits for remaining writes before retry can start', async()=>{
 let release,finished=false;const failure=Error('provider rejected');
 const pending=completeHandoffLanes([()=>{throw failure;},()=>new Promise(resolve=>release=resolve)]);
 const observed=pending.catch(error=>{finished=true;assert.equal(error,failure);});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(finished,false);release();await observed;assert.equal(finished,true);
});
