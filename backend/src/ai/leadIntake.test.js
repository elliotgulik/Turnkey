import test from 'node:test'
import assert from 'node:assert/strict'
import { servicesInText, requestedServicesFromLead, leadFromJob, isNewLeadJob, verifyWebhookSecret } from './leadIntake.js'

// The shape the Wix booking tool wrote for the 13 Dec 2026 test lead.
const wixDetails = {
  stage: 'new', source: 'Wix', notes: 'Submitted via online quote tool', requestSubmittedAt: 1797140922091,
  requestedServices: [
    { name: 'House Clean', service_id: 'housewash' }, { name: 'Roof Treatment', service_id: 'rooftreatment' },
    { name: 'Exterior Window Clean', service_id: null }, { name: 'Interior Window Clean', service_id: null },
    { name: 'Driveway Clean', service_id: 'driveway' }, { name: 'Fence Clean', service_id: 'fence' },
    { name: 'Deck Clean', service_id: 'deck' }, { name: 'Gutter clear', service_id: null }, { name: 'Spider treatment', service_id: 'spider' },
  ],
}

test('booking-tool services map to the canonical taxonomy without guessing', () => {
  assert.deepEqual(requestedServicesFromLead(wixDetails), ['house_wash', 'roof_treatment', 'windows', 'driveway', 'fence', 'deck', 'gutter', 'spider'])
  assert.deepEqual(requestedServicesFromLead({}), [])
  assert.deepEqual(requestedServicesFromLead({ requestedServices: [{ name: 'Something else entirely' }] }), [])
  assert.deepEqual(requestedServicesFromLead({ windowsRequested: true, services: [{ name: 'Soft wash' }] }), ['house_wash', 'windows'])
})

test('a lead takes contact facts from the customer row first, then the job snapshot', () => {
  const job = { id: 'job-1', business_id: 'biz', customer_id: 'c1', status: 'new', created_at: '2026-12-13T05:48:43Z', details: { ...wixDetails, name: 'Snapshot Name', address: 'old address' }, customer: { id: 'c1', name: 'Elliot Gulik', email: 'lead@example.com', phone: '0204', address: '40 Eversleigh Road Belmont', suburb: '', source: 'Wix' } }
  const lead = leadFromJob(job)
  assert.equal(lead.name, 'Elliot Gulik')
  assert.equal(lead.email, 'lead@example.com')
  assert.equal(lead.address, '40 Eversleigh Road Belmont')
  assert.equal(lead.customerId, 'c1')
  assert.equal(lead.source, 'Wix')
  assert.equal(lead.submittedAt, new Date(1797140922091).toISOString())
  assert.deepEqual(lead.requested.slice(0, 2), ['house_wash', 'roof_treatment'])
  // a customer row belonging to another job id is ignored
  const other = leadFromJob({ ...job, customer: { id: 'c9', name: 'Wrong' } })
  assert.equal(other.name, 'Snapshot Name')
})

test('only fresh leads are picked up, never quotes Duet wrote itself', () => {
  assert.equal(isNewLeadJob({ status: 'new', details: {} }), true)
  assert.equal(isNewLeadJob({ status: 'quoted', details: {} }), false)
  assert.equal(isNewLeadJob({ status: 'new', details: { source: 'duet_ai' } }), false)
  assert.equal(isNewLeadJob({ status: 'new', details: { duetJourneyId: 'j1' } }), false)
  assert.equal(isNewLeadJob(null), false)
})

test('webhook secret check is strict and constant-time safe for unequal lengths', () => {
  assert.equal(verifyWebhookSecret('abc', 'abc'), true)
  assert.equal(verifyWebhookSecret('abc', 'abcd'), false)
  assert.equal(verifyWebhookSecret(undefined, 'abc'), false)
  assert.equal(verifyWebhookSecret('abc', ''), false)
})

test('a lead form answer naming several services counts every one of them', () => {
  assert.deepEqual(requestedServicesFromLead({ requestedServices: [{ name: 'House, roof' }] }), ['house_wash', 'roof_treatment'])
  assert.deepEqual(servicesInText('House deck fences carport'), ['house_wash', 'deck', 'fence', 'driveway'])
  assert.deepEqual(servicesInText('Windows,gutters and possibly house wash'), ['windows', 'gutter', 'house_wash'])
  assert.deepEqual(servicesInText('Windows/outside of house'), ['windows', 'house_wash'])
  assert.deepEqual(servicesInText('Deck softwash'), ['deck'])
  assert.deepEqual(servicesInText('All of the above'), [])
  assert.deepEqual(servicesInText('Outside'), [])
})

test('a free-text services answer tagged with one service_id still yields every service it names', () => {
  // Real leads, 18-19 Dec 2026: each was quoted for its first service only.
  assert.deepEqual(requestedServicesFromLead({ requestedServices: [{ name: 'roof windows outside and in and house', service_id: 'roof' }] }), ['roof_treatment', 'windows', 'house_wash'])
  assert.deepEqual(requestedServicesFromLead({ requestedServices: [{ name: 'house canopy path driveway', service_id: 'driveway' }] }), ['driveway', 'house_wash'])
  assert.deepEqual(requestedServicesFromLead({ requestedServices: [{ name: 'House wash and roof treatment', service_id: 'roof' }] }), ['roof_treatment', 'house_wash'])
  assert.deepEqual(requestedServicesFromLead({ requestedServices: [{ name: 'House Cleaning', service_id: 'housewash' }] }), ['house_wash'])
})
