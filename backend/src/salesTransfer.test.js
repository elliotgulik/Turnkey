import test from 'node:test';
import assert from 'node:assert/strict';
import { quotePdf, approvedLines, SCOPES, request, ServiceM8Error } from './salesTransfer.js';
const snapshot=()=>({amount:115,details:{gstRegistered:true,services:[{svc:'driveway',qty:10,priceSnapshot:115}]}});
const pdf=(s,mode='quote')=>quotePdf({reference:'Q-TEST',business:{name:'Test Business'},customer:{name:'Customer'},snapshot:s,mode});
test('provider failures identify resource and method without exposing request or response data',async()=>{
 for(const [path,method] of [['/company.json','POST'],['/jobmaterial/private-uuid.json','GET']]){
  await assert.rejects(request(path,{method,credentials:{apiKey:'SECRET'},body:{name:'PRIVATE CUSTOMER'},
   fetchImpl:async()=>({ok:false,status:400,text:async()=> 'SECRET PRIVATE CUSTOMER'})}),error=>{
    assert.ok(error instanceof ServiceM8Error);assert.equal(error.status,400);
    assert.equal(error.stage,method.toLowerCase()+'_'+path.split('/')[1].split('.')[0]);
    assert.match(error.message,/request failed \(400\)/);assert.doesNotMatch(error.message,/SECRET|PRIVATE|private-uuid/);return true;
   });
 }
});
function validPdf(buffer) {
  const source=buffer.toString();const start=Number(/startxref\n(\d+)/.exec(source)[1]);
  assert.equal(buffer.subarray(start,start+4).toString(),'xref');
  const xref=source.slice(start).split('\n');const count=Number(xref[1].split(' ')[1]);
  for(let i=1;i<count;i++){
    const offset=Number(xref[i+2].slice(0,10));assert.ok(buffer.subarray(offset).toString().startsWith(`${i} 0 obj\n`));
  }
  for(const m of source.matchAll(/<< \/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g))assert.equal(Buffer.byteLength(m[2]),Number(m[1]));
}
test('PDF modes and fallback material labels distinguish draft from approved without changing totals',()=>{
  for(const mode of ['quote','approved']){
    const s=snapshot();delete s.details.services[0].priceSnapshot;
    const out=pdf(s,mode);validPdf(out);
    assert.match(out.toString(),mode==='quote'?/DRAFT QUOTE/:/APPROVED QUOTE/);
    assert.match(approvedLines(s,{mode})[0].name,mode==='quote'?/^Draft/:/^Approved/);
    if(mode==='quote')assert.doesNotMatch(out.toString(),/APPROVED|Approved/);
    assert.match(out.toString(),/115.00/);
  }
});
test('customer PDFs omit all measurement geometry while retaining saved prices and terms',()=>{
  const s=snapshot();s.details.areaPolys=[{service:'driveway',geoPts:[{lat:-37,lng:174},{lat:-37.1,lng:174},{lat:-37.1,lng:174.1}],size:9182}];
  s.details.publicTerms=Array(100).fill('Public terms').join('\n');
  const before=JSON.stringify(s),out=pdf(s);validPdf(out);
  assert.match(out.toString(),/115.00/);assert.match(out.toString(),/Public terms/);
  assert.doesNotMatch(out.toString(),/Measured service outlines|Geographic coordinates|9182| h S/);
  assert.equal(JSON.stringify(s),before);
});

test('shared OAuth scopes include job promotion permission exactly once',()=>{
  const scopes=SCOPES.split(' ');
  for(const scope of ['read_jobs','create_jobs','manage_jobs','read_job_contacts','manage_job_contacts'])assert.equal(scopes.filter(s=>s===scope).length,1);
});
test('Earth fixed-price services transfer as separate named items preserving adjusted total and GST',()=>{
  const s={amount:345,details:{gstRegistered:true,services:[{svc:'driveway',qty:40,fixedPrice:115},{svc:'deck',label:'Deck cleaning',qty:20,fixedPrice:230}]}};
  const items=approvedLines(s,{mode:'quote'});
  assert.equal(items.length,2);
  assert.match(items[0].name,/Driveway/);
  assert.match(items[1].name,/Deck cleaning/);
  assert.equal(items.reduce((sum,i)=>sum+Number(i.displayed_amount),0),345);
  assert.equal(Number(items[0].price),100);
  assert.equal(Number(items[1].price),200);
  s.amount=300;
  assert.equal(approvedLines(s).reduce((sum,i)=>sum+Math.round(Number(i.displayed_amount)*100),0),30000);
});
test('invalid saved Earth service price is rejected rather than silently aggregated',()=>{
  const s=snapshot();s.details.services=[{svc:'driveway',qty:10,fixedPrice:-1}];
  assert.throws(()=>approvedLines(s),/invalid service price/);
});

test('custom fixed services keep customer labels, hour/day units and exact cents in transfer and PDF without costs',()=>{
 for(const unit of ['item','hour','day']){
  const s={amount:40.02,details:{gstRegistered:true,estimatedCost:98765,costSnapshot:{secret:'PRIVATE'},services:[{svc:'custom',pricingMode:'fixed',label:'Move patio furniture',qty:2,unit,unitPrice:20.01,fixedPrice:40.02,customCost:98765}]}};
  const items=approvedLines(s);assert.equal(items[0].name,'Move patio furniture');assert.equal(items[0].displayed_amount,'40.02');
  const text=pdf(s).toString();assert.match(text,/40\.02/);assert.match(text,/Move patio furniture/);assert.doesNotMatch(text,/98765|PRIVATE|m²|Measured service outlines/);
 }
});
