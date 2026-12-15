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
