import test from 'node:test';
import assert from 'node:assert/strict';
import {quoteJobDescription,applyLeadBadges} from './handoffPresentation.js';
import {stableUuid} from './salesTransfer.js';
test('description retains work instructions, never copies internal sales/contact/price blocks',()=>{
 const snapshot={details:{salesNotes:'Private sales note',jobNotes:'Name: Test\nPhone: 021123\nEmail: test@example.com\nAddress: 1 Test St\nServices & prices (incl. GST):\n- Wash: $115.00\nTotal (incl. GST): $115.00\nUse side gate'}};
 assert.equal(quoteJobDescription(snapshot,[{name:'Wash'}]),'Wash\nUse side gate');
 assert.equal(quoteJobDescription({details:{jobNotes:'Avoid the garden'}},[{name:'Wash'}]),'Wash\nAvoid the garden');
});
test('badges preserve other badges, use stable identities and do not repeat writes',async()=>{
 const old=stableUuid('existing'),job={badges:JSON.stringify([old])},badges=new Map(),writes=[];
 const request=async(path,opts={})=>{
  if(path==='/job/job.json'){if(opts.method==='POST'){writes.push(opts.body);Object.assign(job,opts.body);}return {data:job};}
  if(path==='/badge.json'){badges.set(opts.body.uuid,opts.body);return {};}
  const row=badges.get(path.split('/')[2].replace('.json',''));if(row)return {data:row};throw Object.assign(Error('missing'),{status:404});
 };
 const args={request,listBadges:async()=>[...badges.values()],jobUuid:'job',generation:'A',source:'Meta'};
 await applyLeadBadges(args);await applyLeadBadges(args);
 assert.deepEqual([...badges.values()].map(b=>b.name),['TurnKey','Lead source: Meta']);
 assert.equal(JSON.parse(job.badges).length,3);assert.equal(JSON.parse(job.badges)[0],old);assert.equal(writes.length,1);
});
test('existing badges are adopted by name and malformed job badges are never overwritten',async()=>{
 const badge={uuid:stableUuid('existing-turnkey'),name:'TurnKey',active:1};let writes=0;
 await assert.rejects(applyLeadBadges({generation:'A',jobUuid:'job',source:'',listBadges:async()=>[badge],request:async(path,opts={})=>{if(opts.method==='POST')writes++;return {data:{badges:'not json'}};}}),/safely/);
 assert.equal(writes,0);
});
