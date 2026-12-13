import test from 'node:test';
import assert from 'node:assert/strict';
import {uploadQuoteAttachment} from './handoffAttachment.js';
import {request as apiRequest} from './salesTransfer.js';
const failure=status=>Object.assign(new Error('provider failure'),{status});
const opts={uuid:'attachment',jobUuid:'job',filename:'quote.pdf',pdf:Buffer.from('%PDF-1.4 test')};
for(const scenario of ['modern','rejected','pending','completed','conflict'])test(`attachment ${scenario} preserves identity`,async()=>{
 let row=['pending','completed','conflict'].includes(scenario)?{related_object:'job',related_object_uuid:scenario==='conflict'?'other':'job',active:scenario==='completed'?1:0}:null;
 const calls=[];
 const request=async(path,{method='GET',body}={})=>{
  calls.push({path,method,body});
  if(method==='GET'){if(!row)throw failure(404);return {data:row};}
  if(body instanceof FormData){assert.equal(body.get('uuid'),'attachment');if(scenario==='rejected')throw failure(400);return {};}
  if(path.endsWith('.file')){assert.deepEqual(body,opts.pdf);row.active=1;return {};}
  assert.equal(body.uuid,'attachment');row={...body,active:0};return {};
 };
 if(scenario==='conflict'){await assert.rejects(uploadQuoteAttachment({...opts,request}),/different job/);assert.equal(calls.length,1);return;}
 await uploadQuoteAttachment({...opts,request});
 assert.equal(calls.filter(c=>c.path.endsWith('.file')).length,['rejected','pending'].includes(scenario)?1:0);
 if(scenario==='rejected'){const count=calls.filter(c=>c.method==='POST').length;await uploadQuoteAttachment({...opts,request});assert.equal(calls.filter(c=>c.method==='POST').length,count);}
});
test('legacy PDF upload sends unchanged bytes, not JSON',async()=>{
 await apiRequest('/attachment/test.file',{credentials:{apiKey:'test'},method:'POST',body:opts.pdf,fetchImpl:async(url,init)=>{
 assert.equal(init.headers['Content-Type'],'application/octet-stream');assert.equal(init.body,opts.pdf);return new Response('{}');
 }});
});
test('auth failures never trigger fallback uploads',async()=>{
 let writes=0;await assert.rejects(uploadQuoteAttachment({...opts,request:async(path,{method='GET'}={})=>{if(method==='GET')throw failure(404);writes++;throw failure(403);}}),e=>e.status===403);assert.equal(writes,1);
});
