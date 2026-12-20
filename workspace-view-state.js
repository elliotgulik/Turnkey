/* Retain live page nodes within one authenticated business session.
   Background work only renders read-only views; no sends, syncs or bookings. */
(function(root){
 'use strict';
 function create({scope,now=Date.now,ttl=60000}={}){
  let owner,revision=0,drawing=0;const pages=new Map();
  function check(){const next=scope();if(next!==owner){pages.clear();owner=next;revision++;}return next;}
  function reset(){pages.clear();owner=undefined;revision++;}
  function invalidate(){check();revision++;}
  function dirty(view,value=true){check();const p=pages.get(view);if(p)p.dirty=value;}
  function visit(view,draw,{background=false,force=false}={}){
   const start=check();let p=pages.get(view);
   if(p?.flight)return p.flight;
   if(!force&&p?.ready&&(p.dirty||(p.revision===revision&&now()-p.at<ttl)))return p.result;
   if(background&&p?.dirty)return p.result;
   p={...p,dirty:false,ready:false,revision};pages.set(view,p);
   const current=()=>scope()===start&&pages.get(view)===p;
   const done=value=>{if(current()){p.ready=true;p.at=now();p.result=value;p.flight=null;}return value;};
   try{
    let value;drawing++;try{value=draw();}finally{drawing--;}
    if(value?.then){p.flight=Promise.resolve(value).then(done,error=>{if(current())p.flight=null;throw error;});return p.flight;}
    return done(value);
   }catch(error){if(current())p.flight=null;throw error;}
  }
  return {visit,invalidate,dirty,reset,isDrawing:()=>drawing>0,has(view){check();return !!pages.get(view)?.ready;}};
 }
 if(typeof module!=='undefined'&&module.exports)module.exports={create};
 if(!root.document)return;
 const scope=()=>JSON.stringify([typeof currentBusinessId==='undefined'?null:currentBusinessId,typeof currentUserId==='undefined'?null:currentUserId,typeof businessSessionVersion==='undefined'?0:businessSessionVersion,typeof currentUserRole==='undefined'?null:currentUserRole]);
 const ready=()=>typeof businessStateReady!=='undefined'&&businessStateReady&&typeof currentBusinessId!=='undefined'&&currentBusinessId&&typeof currentUserId!=='undefined'&&currentUserId;
 const state=create({scope});root.TK_VIEW_STATE=state;
 let timer,cycle=0,warming=false;const scroll=new Map();
 const active=()=>document.querySelector('.view.active')?.id.replace('view-','');
 const draws={dashboard:()=>root.renderDashboard(),pipeline:()=>root.render(),leads:()=>root.TK_NOVA_LEAD_MANAGER?.render(),sales:()=>root.renderSales(),goals:()=>root.renderGoals(),customers:()=>root.renderCustomers(),pricing:()=>root.renderPricing(),operations:()=>root.TK_OPERATIONS?.refresh(),inbox:()=>root.renderInbox(),worklog:()=>root.TK_JOB_WORK?.openWorkLogPage()};
 function schedule(delay=2500){clearTimeout(timer);timer=setTimeout(warm,delay);}
 const idle=()=>new Promise(resolve=>{if(root.requestIdleCallback)root.requestIdleCallback(resolve,{timeout:2000});else setTimeout(resolve,120);});
 async function warm(){
  if(warming||!ready()||document.hidden)return;
  warming=true;const token=cycle,owner=scope();
  try{
   const manager=typeof currentUserRole!=='undefined'&&['owner','manager'].includes(currentUserRole);
   const names=manager?['dashboard','leads','customers','sales','goals','pricing','operations','inbox','worklog']:['operations','worklog','inbox'];
   for(const name of names){
    await idle();
    if(navigator.scheduling?.isInputPending?.())continue;
    if(token!==cycle||owner!==scope()||!ready()||document.hidden)break;
    const host=document.getElementById('view-'+name);
    if(!host||name===active()||host.contains(document.activeElement))continue;
    try{await state.visit(name,draws[name],{background:true});}catch{/* Open the page to retry with its normal error UI. */}
    await new Promise(resolve=>setTimeout(resolve,80));
   }
   // FullCalendar needs visible dimensions; warm its data without mounting it.
   if(token===cycle&&owner===scope()&&ready()&&typeof loadCalendarExtras==='function')await loadCalendarExtras({cached:true});
  }finally{warming=false;if(ready())schedule(token===cycle?60000:250);}
 }
 function reset(){cycle++;clearTimeout(timer);state.reset();scroll.clear();dirtyNodes.clear();}
 const dirtyNodes=new Map(),visit=state.visit;
 state.visit=function(view,draw,options){
  const host=document.getElementById('view-'+view),saved=dirtyNodes.get(view);
  if(saved&&host?.firstElementChild!==saved){state.dirty(view,false);dirtyNodes.delete(view);}
  return visit(view,draw,options);
 };
 document.addEventListener('input',event=>{
  const target=event.target,view=target.closest?.('.view');
  if(!view||target.matches('input[type=search],[data-sale-filter],[data-nlm-filter],#ai-act-q,#ai-act-days,#ai-ap-status,#ai-j-filter,#ai-range,#pipeline-due,#pipeline-older'))return;
  const name=view.id.replace('view-','');dirtyNodes.set(name,view.firstElementChild);state.dirty(name);
 },true);
 const priorSwitch=root.switchView;
 root.switchView=function(view){
  const old=active();if(old)scroll.set(old,root.scrollY||0);
  const result=priorSwitch.apply(this,arguments);
  const next=active();root.scrollTo({top:scroll.get(next)||0,behavior:'instant'});
  if(next==='calendar'&&typeof fcCalendarInstance!=='undefined')requestAnimationFrame(()=>fcCalendarInstance?.updateSize());
  schedule();return result;
 };
 for(const name of ['render','renderAll']){
  const prior=root[name];if(typeof prior!=='function')continue;
  root[name]=function(){
   const drawing=state.isDrawing();
   if(!drawing){state.invalidate();schedule();}
   const result=prior.apply(this,arguments);
   // The existing record renderer already builds Pipeline after data changes.
   // Remember that work instead of invoking its autosave path while warming.
   if(name==='render'&&!drawing&&document.getElementById('view-pipeline')?.firstElementChild)state.visit('pipeline',()=>undefined,{force:true});
   if(name==='renderAll'&&active()==='calendar')root.refreshCalendarEvents?.();
   return result;
  };
 }
 const priorAuth=root.showAuth;
 root.showAuth=function(){reset();return priorAuth.apply(this,arguments);};
 root.addEventListener('turnkey:business-ready',()=>{reset();if(document.getElementById('view-pipeline')?.firstElementChild)state.visit('pipeline',()=>undefined);schedule();});
 root.addEventListener('online',()=>{state.invalidate();schedule();});
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)schedule();});
 // Also works when this script finishes loading after a restored session.
 if(ready())schedule();
})(typeof window!=='undefined'?window:globalThis);
