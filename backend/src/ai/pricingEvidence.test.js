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
 const recommend=async(_,body)=>{calls.push(body);return {quote:{recommendedExGst:100,gst:15,customerTotalInclGst:115.1,minimumExGst:100,estimatedCost:45,targetMargin:0.55,flags:[]},duration:{},historical:{estimates:body.lines.map(()=>({estimateExGst:100.05,selection:'configured_rate_card',validation:{passed:false}}))},pricingConfidence:'low',escalations:['uncertain_pricing']}}
 return {calls,quote:createJourneyDeps({db,recommend}).quote}
}
test('quote does not dilute shared uncertainty, assume unknown precision or hide a margin-floor breach',async()=>{
 const h=quoteHarness(),line={service:'fence',quantity:20,unit:'m',sides:2,status:'measured',uncertaintyPct:20}
 const out=await h.quote.build({businessId:'A',storeys:2,access:'steep',lines:[line,{...line,service:'house_wash'}]})
 assert.equal(h.calls[0].access,'steep');assert.equal(h.calls[0].lines[0].sides,2)
 assert.equal(out.uncertaintyPct,20);assert.equal(out.customerTotalInclGst,208)
 assert.equal(out.lines.reduce((s,l)=>s+l.priceInclGst,0),208)
 assert.equal(Math.round((out.recommendedExGst+out.gst)*100),20800)
 assert.equal(out.reliable,true)
 const unknown=await h.quote.build({businessId:'A',storeys:1,lines:[{...line,uncertaintyPct:null}]})
 assert.equal(unknown.uncertaintyPct,null);assert.equal(unknown.reliable,false)
 const guessed=await h.quote.build({businessId:'A',storeys:1,lines:[{...line,status:'estimated'}]})
 assert.equal(guessed.reliable,false)
})


test('the calibrated price is preserved as a draft when it breaches the configured margin floor',async()=>{
 const db={from(){return {select(){return this},eq(){return this},maybeSingle:async()=>({data:{pricing_config:{}},error:null})}}}
 const recommend=async()=>({quote:{minimumExGst:500,estimatedCost:250,targetMargin:0.55},duration:{},historical:{estimates:[{estimateExGst:300,selection:'calibrated_effort_rates'}]},pricingConfidence:'low',escalations:['uncertain_pricing']})
 const q=await createJourneyDeps({db,recommend}).quote.build({businessId:'A',storeys:1,lines:[{service:'house_wash',quantity:60,unit:'m',status:'measured',uncertaintyPct:5}]})
 assert.equal(q.customerTotalInclGst,345);assert.equal(q.belowMinimum,true)
 assert.ok(q.escalations.includes('below_minimum_margin'));assert.ok(q.escalations.includes('uncertain_pricing'))
})

test('appointment offers and booking confirmations are fixed wording, never a model call', async () => {
 const db={from(){return {select(){return this},eq(){return this},maybeSingle:async()=>({data:{pricing_config:{}},error:null})}}}
 const ai={enabled:()=>true,compose:async()=>{throw Object.assign(new Error('Daily paid-AI call limit of 200 reached'),{code:'AI_LIMIT'})}}
 const templates={compose:async(j,kind,ctx)=>({subject:kind,body:(ctx.slots||[]).map(s=>s.label).join('\n'),template:true,kind})}
 const deps=createJourneyDeps({db,recommend:async()=>({}),ai,templates})
 const j={business_id:'A',data:{facts:{name:'Sam Test'}}}
 const offer=await deps.compose(j,'slots',{slots:[{option:1,label:'Monday 4 January, 10am'}]})
 assert.equal(offer.template,true);assert.match(offer.body,/Monday 4 January/)
 assert.equal((await deps.compose(j,'confirmation',{})).template,true)
 // Any other message falls back to the fixed wording when the limit is hit mid-step, as it does with the paid AI off.
 assert.equal((await deps.compose(j,'answer',{question:'x'})).template,true)
})
