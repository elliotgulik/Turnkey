const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const M=require('../sales-metrics.js');
const source=fs.readFileSync('sales-platform.js','utf8');
const expression=source.slice(source.indexOf('transferQuote: async (id, options = {}) => {')+'transferQuote: '.length,source.indexOf('    refresh: loadSales,')).trim().replace(/,$/,'');
function setup(stage,extra={}){const r={id:1,jobId:'job',quoteId:'quote',services:[{label:'House',fixedPrice:200}],total:200,stage,...extra};const calls=[];const ctx={window:{open:()=>null},peopleScope:()=>'A',M,record:()=>r,saveState:()=>{},render:()=>{},renderActive:()=>{},syncRecordToSupabase:async()=>calls.push('save'),api:async(path,opts)=>{calls.push(JSON.parse(opts.body));return {queued:true}},toast:()=>{}};return {r,calls,ctx,transfer:vm.runInNewContext('('+expression+')',ctx)}}
test('new quote is saved before queued handoff',async()=>{const s=setup('new');await s.transfer(1);assert.equal(s.r.stage,'quoting');assert.equal(s.calls[0],'save');assert.equal(s.calls[1].mode,'quote')});
for(const stage of ['won','scheduled','completed','paid'])test(stage+' uses approved handoff without rewriting saved prices',async()=>{const s=setup(stage);await s.transfer(1);assert.equal(s.calls.length,1);assert.equal(s.calls[0].mode,'approved')});
test('already emailed quotes can transfer without rewriting their snapshot',async()=>{const s=setup('quoted',{quoteSentAt:123});await s.transfer(1);assert.equal(s.calls.length,1);assert.equal(s.calls[0].mode,'quote')});
test('failed save restores stage and never queues',async()=>{const s=setup('new');s.ctx.syncRecordToSupabase=async()=>{throw Error('offline')};await assert.rejects(s.transfer(1),/offline/);assert.equal(s.r.stage,'new');assert.equal(s.calls.length,0)});
test('cancelled quote does not transfer',async()=>{const s=setup('cancelled');await assert.rejects(s.transfer(1),/cancelled/);assert.equal(s.calls.length,0)});
test('successful transfer stays in TurnKey without inventing customer delivery',async()=>{
 const s=setup('quoting');let opened;const updates=[];
 s.ctx.saveState=()=>updates.push(['saved',s.r.stage,s.r.quoteStatus]);s.ctx.render=()=>updates.push('pipeline');s.ctx.renderActive=()=>updates.push('active');
 s.ctx.window.open=()=>{throw Error('No placeholder tabs allowed')};s.ctx.window.location={assign:url=>opened=url};
 s.ctx.api=async(path)=>path.includes('handoff-status')?{state:'succeeded',url:'https://go.servicem8.com/OpenJob/00000000-0000-4000-8000-000000000001'}:{handoffKey:'saved-revision'};
 await s.transfer(1);assert.equal(s.r.stage,'quoted');assert.equal(opened,undefined);assert.equal(s.r.quoteSentAt,undefined);
 assert.equal(s.r.quoteStatus,'sent');assert.deepEqual(updates,[['saved','quoted','sent'],'pipeline','active']);
});
test('failed remote transfer never marks quote sent',async()=>{
 const s=setup('quoting');s.ctx.api=async(path)=>path.includes('handoff-status')?{state:'failed'}:{handoffKey:'saved-revision'};
 await assert.rejects(s.transfer(1),/could not finish/);assert.equal(s.r.stage,'quoting');
 assert.equal(s.r.quoteStatus,undefined);
});

test('already saved intake skips duplicate persistence',async()=>{const s=setup('quoting');await s.transfer(1,{saved:true});assert.equal(s.calls.length,1);assert.equal(s.calls[0].mode,'quote')});

test('ready attachment confirms transfer before background task finishes, without navigating',async()=>{
 const s=setup('quoting');let polls=0;
 s.ctx.window.location={assign:()=>{throw Error('Must stay in TurnKey')}};
 s.ctx.api=async path=>path.includes('handoff-status')?(polls++,{state:'running',ready:true,url:'https://go.servicem8.com/OpenJob/00000000-0000-4000-8000-000000000001'}):{handoffKey:'saved'};
 const result=await s.transfer(1);assert.equal(result.ready,true);assert.equal(polls,1);
 const intake=fs.readFileSync('quote-intake.js','utf8');assert.match(intake,/result\?\.ready\|\|result\?\.state/);assert.doesNotMatch(intake,/root\.location\.assign/);
});

test('queued callback frees the quote editor before remote transfer completes',async()=>{
 const s=setup('quoting');let release,queued=false,done=false;
 s.ctx.api=async path=>path.includes('handoff-status')?new Promise(resolve=>release=resolve):{handoffKey:'saved'};
 const pending=s.transfer(1,{saved:true,onQueued:()=>{queued=true;}}).then(()=>{done=true;});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(queued,true);assert.equal(done,false);
 release({ready:true,state:'running'});await pending;assert.equal(done,true);
});
test('failed queue does not close editor and changed account never gets queued callback',async()=>{
 for(const changed of [false,true]){
  const s=setup('quoting');let queued=false;
  s.ctx.api=async()=>{if(!changed)throw Error('offline');s.ctx.peopleScope=()=>'B';return {handoffKey:'saved'};};
  await assert.rejects(s.transfer(1,{saved:true,onQueued:()=>queued=true}));assert.equal(queued,false);
 }
});
