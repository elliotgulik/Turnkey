/* Optional libraries load only when their feature is opened. */
(function(root){
 'use strict';
 const definitions={
  pdf:{src:'/assets/vendor/jspdf-2.5.1.min.js',integrity:'sha384-JcnsjUPPylna1s1fvi1u12X5qjY5OL56iySh75FdtrwhO/SWXgMjoVqcKyIIWOLk',ready:r=>r.jspdf?.jsPDF},
  calendar:{src:'/assets/vendor/fullcalendar-6.1.15.min.js',integrity:'sha384-B1OFx8Gy9GjPu8UbUyXbGQpzll9ubAUQ9agInFJ8NnD7nYG1u/CLR+Sqr5yifl4q',ready:r=>r.FullCalendar?.Calendar}
 };
 function create({document=root.document,globals=root,timeout=20000}={}){
  const pending=new Map();
  function load(name){
   const asset=definitions[name];if(!asset)return Promise.reject(Error('Unknown application asset'));
   if(asset.ready(globals))return Promise.resolve(asset.ready(globals));
   if(pending.has(name))return pending.get(name);
   const script=document.createElement('script');script.src=asset.src;script.async=true;script.integrity=asset.integrity;script.crossOrigin='anonymous';
   const result=new Promise((resolve,reject)=>{
    const fail=()=>{clearTimeout(timer);script.remove();pending.delete(name);reject(Error('Could not load '+name+'. Check your connection and try again.'));};
    const timer=setTimeout(fail,timeout);
    script.onerror=fail;script.onload=()=>{if(!asset.ready(globals)){fail();return;}clearTimeout(timer);pending.delete(name);resolve(asset.ready(globals));};
    document.head.appendChild(script);
   });
   pending.set(name,result);return result;
  }
  return {load};
 }
 if(typeof module!=='undefined'&&module.exports)module.exports={create};
 if(root.document)root.TK_ASSETS=create();
})(typeof window!=='undefined'?window:globalThis);
