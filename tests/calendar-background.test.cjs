const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),vm=require('vm');
const source=fs.readFileSync(require('path').join(__dirname,'../index.html'),'utf8');
const fn=source.slice(source.indexOf('async function loadCalendarExtras('),source.indexOf('function calPassesFilter'));
function setup(){
 const pending=[];const ctx=vm.createContext({currentBusinessId:'one',currentUserId:'owner',businessSessionVersion:1,calendarExtrasFlight:null,calendarExtrasOwner:null,calendarExtrasAt:0,calendarExtrasSeq:0,calendarEventsRaw:[{id:'saved-event'}],availabilityBlocksRaw:[{id:'saved-block'}],console:{error(){}},sb:{from(table){return {select(){return {eq(_,business){return new Promise(resolve=>pending.push({table,business,resolve}))}}}}}}});
 vm.runInContext(fn,ctx);return {ctx,pending};
}
test('calendar navigation shares pending reads and reuses recently loaded data',async()=>{
 const {ctx,pending}=setup();const a=ctx.loadCalendarExtras({cached:true}),b=ctx.loadCalendarExtras({cached:true});
 assert.equal(pending.length,2);pending.forEach(p=>p.resolve({data:[{id:p.table}],error:null}));await Promise.all([a,b]);
 await ctx.loadCalendarExtras({cached:true});assert.equal(pending.length,2);
 const fresh=ctx.loadCalendarExtras();assert.equal(pending.length,4);pending.slice(2).forEach(p=>p.resolve({data:[],error:null}));await fresh;
});
test('a late calendar response cannot enter another account or session',async()=>{
 const {ctx,pending}=setup();const a=ctx.loadCalendarExtras();ctx.businessSessionVersion++;
 pending.forEach(p=>p.resolve({data:[{id:'old-private-row'}],error:null}));await a;
 assert.equal(ctx.calendarEventsRaw[0].id,'saved-event');assert.equal(ctx.availabilityBlocksRaw[0].id,'saved-block');
});
test('failed background refreshes keep previously loaded events and unavailable times',async()=>{
 const {ctx,pending}=setup();const a=ctx.loadCalendarExtras();pending.forEach(p=>p.resolve({data:null,error:{message:'offline'}}));await a;
 assert.equal(ctx.calendarEventsRaw[0].id,'saved-event');assert.equal(ctx.availabilityBlocksRaw[0].id,'saved-block');assert.equal(ctx.calendarExtrasAt,0);
});
test('an explicit fresh load supersedes older in-flight data after a change',async()=>{
 const {ctx,pending}=setup();const old=ctx.loadCalendarExtras({cached:true}),fresh=ctx.loadCalendarExtras();
 pending.slice(2).forEach(p=>p.resolve({data:[{id:'updated'}],error:null}));await fresh;
 pending.slice(0,2).forEach(p=>p.resolve({data:[{id:'older'}],error:null}));await old;
 assert.equal(ctx.calendarEventsRaw[0].id,'updated');assert.equal(ctx.availabilityBlocksRaw[0].id,'updated');
});
