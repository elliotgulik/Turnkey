import test from 'node:test'
import assert from 'node:assert/strict'
import { createHandoffSync, contactReviewReason } from './handoffSync.js'

const err = (message, status) => Object.assign(new Error(message), { status, publicMessage: message })

test('queue goes through the sales platform handoff service and returns its key', async () => {
  const calls = []
  const sync = createHandoffSync({ sm8: { connection: async () => ({ generation: 'g' }), queueHandoff: async (b, p) => { calls.push([b, p]); return { handoffKey: 'k1' } }, handoffStatus: async () => ({}) } })
  assert.deepEqual(await sync.queue({ businessId: 'A', jobId: 'j', mode: 'quote' }), { queued: true, key: 'k1' })
  assert.deepEqual(calls, [['A', { jobId: 'j', mode: 'quote' }]])
})

test('queue never throws: disconnected, invalid and state errors are reported with whether a retry can help', async () => {
  const sync = createHandoffSync({ sm8: { connection: async () => null, queueHandoff: async () => { throw new Error('unreachable') }, handoffStatus: async () => ({}) } })
  assert.deepEqual(await sync.queue({ businessId: 'A', jobId: 'j', mode: 'quote' }), { queued: false, reason: 'servicem8_not_connected', retry: false })
  const failing = (e) => createHandoffSync({ sm8: { connection: async () => ({}), queueHandoff: async () => { throw e }, handoffStatus: async () => ({}) } })
  assert.deepEqual(await failing(err('Save the quote to create a version before transferring.', 409)).queue({ businessId: 'A', jobId: 'j', mode: 'quote' }),
    { queued: false, reason: 'Save the quote to create a version before transferring.', status: 409, retry: true })
  assert.deepEqual(await failing(err('Invalid opportunity reference.', 400)).queue({ businessId: 'A', jobId: 'j', mode: 'quote' }),
    { queued: false, reason: 'Invalid opportunity reference.', status: 400, retry: false })
  assert.equal((await sync.queue({ businessId: 'A', jobId: 'j', mode: 'invoice' })).reason, 'invalid_request')
  assert.equal((await createHandoffSync({}).queue({ businessId: 'A', jobId: 'j', mode: 'quote' })).reason, 'servicem8_unavailable')
})

test('status reports done only for a succeeded task and maps a vanished task to missing', async () => {
  const states = { k1: { state: 'running', url: null, ready: false, message: null }, k2: { state: 'succeeded', url: 'https://go.servicem8.com/OpenJob/x', ready: true, message: null }, k3: { state: 'failed', url: null, ready: false, message: 'PDF failed' } }
  const sync = createHandoffSync({ sm8: { queueHandoff: async () => ({}), handoffStatus: async (b, key) => { if (!states[key]) throw err('Transfer not found.', 404); return states[key] } } })
  assert.deepEqual(await sync.status({ businessId: 'A', key: 'k1' }), { state: 'running', done: false, failed: false, url: null, message: null })
  assert.deepEqual(await sync.status({ businessId: 'A', key: 'k2' }), { state: 'succeeded', done: true, failed: false, url: 'https://go.servicem8.com/OpenJob/x', message: null })
  assert.deepEqual(await sync.status({ businessId: 'A', key: 'k3' }), { state: 'failed', done: false, failed: true, url: null, message: 'PDF failed' })
  assert.equal((await sync.status({ businessId: 'A', key: 'gone' })).state, 'missing')
})

test('contact review flags wording that points at a different bill payer or site contact', () => {
  assert.equal(contactReviewReason(['Hi, I am the property manager for this unit']), 'property manager')
  assert.equal(contactReviewReason(['Please invoice the owner, I just live here']), 'invoice the')
  assert.equal(contactReviewReason(['Two storey house, dog in the back yard', null]), null)
})
