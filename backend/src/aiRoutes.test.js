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
  } finally {
    automation.stop()
  }
})
