import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { installAiAutomation } from './aiRoutes.js'

test('Duet registers every route at startup and authenticates crew corrections', () => {
  const app = express()
  const requireBusiness = (_req, res) => res.status(401).json({ error: 'Sign in required' })
  const db = { from() { throw new Error('Startup must not query the database') } }
  const automation = installAiAutomation(app, { db, requireBusiness, startWorkers: false })
  try {
    const correction = app._router.stack.find(layer => layer.route?.path === '/api/ai/storeys/jobs/:jobId/correction')
    assert.ok(correction, 'crew storey correction route is installed')
    assert.equal(correction.route.stack[0].handle, requireBusiness)
    const status = app._router.stack.find(layer => layer.route?.path === '/api/ai/worker/status')
    assert.ok(status, 'worker operations route is installed')
    assert.equal(status.route.stack[0].handle, requireBusiness)
    assert.ok(status.route.stack.length >= 3, 'operations also require privileged access')
    const clarifyGet = app._router.stack.find(layer => layer.route?.path === '/api/ai/clarify/:token' && layer.route.methods.get)
    const clarifyPost = app._router.stack.find(layer => layer.route?.path === '/api/ai/clarify/:token' && layer.route.methods.post)
    assert.ok(clarifyGet && clarifyPost, 'public clarification form routes are installed')
    assert.notEqual(clarifyGet.route.stack[0].handle, requireBusiness, 'the customer form needs no staff sign-in')
    for (const path of ['/api/ai/quote/accuracy', '/api/ai/templates', '/api/ai/ai-usage', '/api/ai/import/report', '/api/ai/settings/review', '/api/ai/validation/historical']) {
      const layer = app._router.stack.find(l => l.route?.path === path)
      assert.ok(layer, `${path} is installed`)
      assert.equal(layer.route.stack[0].handle, requireBusiness, `${path} requires sign-in`)
    }
    assert.equal(automation.journeys.deps.ai.mode, 'none', 'with no DUET_AI_PROVIDER the provider is off at startup')
  } finally {
    automation.stop()
  }
})

test('overview attention clears resolved approvals while preserving historical failures', async () => {
  const app = express()
  const rows = [
    {id:'pending',business_id:'nova',status:'pending'},
    {id:'failed',business_id:'nova',status:'failed'},
    ...['rejected','approved','edited','executed','regenerating'].map(status=>({id:status,business_id:'nova',status})),
    {id:'other-business',business_id:'other',status:'failed'},
  ]
  const db = {from(table) {
    const filters=[];let countOnly=false
    const q={
      select(_fields,options){countOnly=options?.head===true;return q},
      eq(key,value){filters.push(r=>r[key]===value);return q},
      gte(){return q},lt(){return q},not(){return q},range(){return q},
      then(resolve,reject){
        const data=table==='ai_approval_items'?rows.filter(r=>filters.every(f=>f(r))):table==='ai_activity_log'?Array.from({length:15},()=>({outcome:'failed',stage:'action_executed',created_at:'2026-12-15T00:00:00Z'})):[]
        return Promise.resolve({data:countOnly?null:data,count:countOnly?data.length:null,error:null}).then(resolve,reject)
      }
    };return q
  }}
  const automation=installAiAutomation(app,{db,requireBusiness(){},startWorkers:false,now:()=>Date.parse('2026-12-16T00:00:00Z')})
  try{
    const route=app._router.stack.find(l=>l.route?.path==='/api/ai/overview').route
    const handler=route.stack.at(-1).handle
    const read=async()=>{
      let result,status=200
      await handler({businessId:'nova',query:{},path:'/api/ai/overview'},{status(v){status=v;return this},json(v){result=v}})
      assert.equal(status,200);return result
    }
    assert.deepEqual((await read()).attention,{pendingApprovals:1,failures:1})
    rows.find(r=>r.id==='pending').status='rejected'
    rows.find(r=>r.id==='failed').status='executed'
    assert.deepEqual((await read()).attention,{pendingApprovals:0,failures:0},'handled items disappear despite 15 old failure logs')
    rows.push({id:'new',business_id:'nova',status:'pending'})
    assert.deepEqual((await read()).attention,{pendingApprovals:1,failures:0},'new unresolved work still appears')
  }finally{automation.stop()}
})

test('looksLikeCustomer: people pass; marketing, system mail and ServiceM8\'s relay do not', async () => {
  const { looksLikeCustomer } = await import('./aiJourneyRoutes.js')
  const from = (from_address, body_text = 'Hi, can I get a quote for a house wash?') => looksLikeCustomer({ from_address, body_text })
  for (const ok of ['Sarah Kay <sarah.kay@gmail.com>', 'accounts@pdcstudio.co.nz', 'oliver@kontent.co.nz', 'Product Manager <jo.product@example.com>']) assert.equal(from(ok), true, ok)
  for (const no of ['Canva <product@engage.canva.com>', 'marketing@engage.canva.com', 'Ankit Kumar <messaging-service@post.servicem8.com>', 'EnviroChem <Invoices@apps.myob.com>', 'noreply@example.com', '']) assert.equal(from(no), false, no)
  assert.equal(from('sarah@gmail.com', 'Great deals! Unsubscribe here'), false)
})
