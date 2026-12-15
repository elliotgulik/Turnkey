import test from 'node:test'
import assert from 'node:assert/strict'
import { selectPricingEvidence, normaliseAccess } from './pricingEvidence.js'
import { rateCardLine } from './sharedEngines.js'
import { createJourneyDeps } from './journeyDeps.js'

const now=Date.parse('2026-12-15T00:00:00Z')
const record=(i,extra={})=>({service:'house_wash',reliability:'verified',occurredAt:new Date(now-(100-i)*86400000).toISOString(),
  features:{quantityVerified:true,quantity:40+i,unit:'m',storeys:2,access:'standard',siteKey:'site-'+i},target:{priceExGst:100+5*(40+i)},...extra})
const select=(records,extra={})=>selectPricingEvidence({records,line:{service:'house_wash',quantity:60,unit:'m'},features:{storeys:2,access:'standard'},rateCard:l=>(200+8*l.quantity)*1.15,now,...extra})

test('hundreds of lump-sum quotes cannot override a measured size or inflate confidence',()=>{
 const records=Array.from({length:100},(_,i)=>record(i,{features:{quantity:null,unit:'lump'},target:{priceExGst:400}}))
 const small=select(records,{line:{service:'house_wash',quantity:40}}),large=select(records,{line:{service:'house_wash',quantity:100}})
 assert.equal(small.selection,'configured_rate_card');assert.equal(small.estimateExGst,520);assert.equal(large.estimateExGst,1000)
 assert.equal(small.reference.estimateExGst,400);assert.equal(small.validation.passed,false);assert.equal(small.confidence,'low')
})
test('measured model must outperform the rate card on later independent properties',()=>{
 const result=select(Array.from({length:50},(_,i)=>record(i)))
 assert.equal(result.selection,'validated_measured_history');assert.equal(result.validation.passed,true)
 assert.ok(result.validation.testProperties>=8);assert.ok(Math.abs(result.estimateExGst-400)<1)
 const correctCard=select(Array.from({length:50},(_,i)=>record(i)),{rateCard:l=>(100+5*l.quantity)*1.15})
 assert.equal(correctCard.selection,'configured_rate_card','do not replace a baseline that is already accurate')
})
test('repeated properties, incompatible units, unknown access and different storeys do not validate a model',()=>{
 const rows=Array.from({length:50},(_,i)=>record(i))
 for(const mutate of [f=>({...f,siteKey:'one-property'}),f=>({...f,unit:'m2'}),f=>({...f,storeys:1}),f=>({...f,access:null}),f=>({...f,siteKey:null}),f=>({...f,quantityVerified:false})]){
   const out=select(rows.map(r=>({...r,features:mutate(r.features)})))
   assert.equal(out.validation.passed,false);assert.equal(out.selection,'configured_rate_card')
 }
 assert.equal(select(rows,{line:{service:'house_wash',quantity:1000}}).selection,'configured_rate_card','no extrapolation beyond training sizes')
})
test('flagged, unreviewed, future and missing-date records never train a pricing model',()=>{
 const rows=Array.from({length:50},(_,i)=>record(i))
 for(const patch of [{quality_flags:['underquoted']},{review_status:'needs_review'},{reliability:'unverified'},{features:{...record(1).features,trainingPermitted:false}},{source:'servicem8'},{occurredAt:'bad-date'},{occurredAt:'2027-01-01'}]){
   assert.equal(select(rows.map(r=>({...r,...patch}))).validation.measuredLines,0)
 }
})
test('configured access and fence faces survive the AI-to-engine adapter',()=>{
 assert.equal(normaliseAccess('steep'),'hard');assert.equal(normaliseAccess('difficult'),'hard')
 const cfg={rates:{fence:5},lineCharges:{fence:{base:10}}},line={service:'fence',quantity:20,sides:2}
 assert.equal(rateCardLine(cfg,line,{access:'standard'}),210)
 assert.ok(Math.abs(rateCardLine(cfg,line,{access:'hard'})-241.5)<0.001)
})

function quoteHarness(){
 const calls=[]
 const db={from(){return {select(){return this},eq(){return this},maybeSingle:async()=>({data:{pricing_config:{}},error:null})}}}
 const recommend=async(_,body)=>{calls.push(body);return {quote:{recommendedExGst:100,gst:15,customerTotalInclGst:115.1,minimumExGst:100,estimatedCost:45,targetMargin:0.55,flags:[]},duration:{},historical:{estimates:body.lines.map(()=>({estimateExGst:50,selection:'configured_rate_card',validation:{passed:false}}))},pricingConfidence:'low',escalations:['uncertain_pricing']}}
 return {calls,quote:createJourneyDeps({db,recommend}).quote}
}
test('quote does not dilute shared uncertainty, assume unknown precision or round below its floor',async()=>{
 const h=quoteHarness(),line={service:'fence',quantity:20,unit:'m',sides:2,status:'measured',uncertaintyPct:20}
 const out=await h.quote.build({businessId:'A',storeys:2,access:'steep',lines:[line,{...line,service:'house_wash'}]})
 assert.equal(h.calls[0].access,'steep');assert.equal(h.calls[0].lines[0].sides,2)
 assert.equal(out.uncertaintyPct,20);assert.equal(out.customerTotalInclGst,116)
 assert.equal(out.lines.reduce((s,l)=>s+l.priceInclGst,0),116)
 assert.equal(Math.round((out.recommendedExGst+out.gst)*100),11600)
 assert.equal(out.reliable,true)
 const unknown=await h.quote.build({businessId:'A',storeys:1,lines:[{...line,uncertaintyPct:null}]})
 assert.equal(unknown.uncertaintyPct,null);assert.equal(unknown.reliable,false)
 const guessed=await h.quote.build({businessId:'A',storeys:1,lines:[{...line,status:'estimated'}]})
 assert.equal(guessed.reliable,false)
})
