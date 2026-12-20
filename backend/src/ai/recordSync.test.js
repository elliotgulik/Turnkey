import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planRecord, nzMinutes } from './recordSync.js'

const NOW = Date.parse('2026-12-21T03:00:00Z')
const SYNC = '2026-12-20T01:00:00Z'

test('a ServiceM8 Work Order becomes a win the analytics count, once', () => {
  const job = { status: 'scheduled', details: { radarSeenSm8: 'Quote', serviceM8Status: 'Work Order', serviceM8SyncedAt: SYNC, quoteSentAt: '2026-12-16T00:00:00Z', nextFollowUpAt: '2026-12-23T00:00:00Z' } }
  const p = planRecord(job, { now: NOW, mapped: true })
  assert.equal(p.details.wonAt, NOW); assert.equal(p.details.clientResponded, true); assert.equal(p.details.nextFollowUpAt, null)
  assert.equal(p.details.quoteSentAt, Date.parse('2026-12-16T00:00:00Z'), 'ISO quote time becomes epoch ms')
  assert.equal(p.quoteStatus, 'accepted'); assert.equal(p.details.salesHistory.at(-1).label, 'Quote accepted')
  assert.equal(planRecord({ ...job, details: p.details }, { now: NOW, mapped: true }), null, 'nothing more to do the second time')
})

test('Unsuccessful in ServiceM8 is a lost quote with a reason; a won job cancelled later is not', () => {
  const lost = planRecord({ status: 'cancelled', details: { radarSeenSm8: 'Quote', serviceM8Status: 'Unsuccessful', serviceM8Cancelled: true, serviceM8SyncedAt: SYNC, quoteSentAt: 1 } }, { now: NOW, mapped: true, declined: true })
  assert.equal(lost.details.lostAt, NOW); assert.equal(lost.details.lostReason, 'other'); assert.equal(lost.quoteStatus, 'declined')
  const silent = planRecord({ status: 'cancelled', details: { radarSeenSm8: 'Quote', serviceM8Status: 'Unsuccessful', serviceM8SyncedAt: SYNC } }, { now: NOW, mapped: true })
  assert.equal(silent.details.lostReason, 'no_response')
  const wonThenCancelled = planRecord({ status: 'cancelled', details: { radarSeenSm8: 'Quote', serviceM8Status: 'Unsuccessful', wonAt: Date.parse('2026-12-01T00:00:00Z') } }, { now: NOW })
  assert.deepEqual(wonThenCancelled.events, ['status_seen']); assert.equal(wonThenCancelled.details.lostAt, undefined)
})

test('a lost quote that comes back and is booked is reopened: lost stamps cleared, win and booking recorded', () => {
  const p = planRecord({ status: 'scheduled', details: { radarSeenSm8: 'Unsuccessful', radarBookingLogged: null, serviceM8Status: 'Work Order', serviceM8SyncedAt: SYNC, lostAt: 1, lostReason: 'no_response', lostFromStage: 'quoted', serviceM8Booking: { activityUuid: 'a1', startAt: '2027-01-03T21:00:00Z', endAt: '2027-01-03T23:30:00Z' } } }, { now: NOW, mapped: true })
  assert.equal(p.details.lostAt, undefined); assert.equal(p.details.lostReason, undefined)
  assert.ok(p.events.includes('reopened') && p.events.includes('won') && p.events.includes('booked'))
  assert.equal(p.details.scheduledStartMin, 600, '10am in Auckland'); assert.equal(p.details.scheduledDurationMin, 150)
})

test('Radar follow-ups go in the history and set the next follow-up date; TurnKey\'s own sequence is switched off for that quote', () => {
  const q = Date.parse('2026-12-10T00:00:00Z')
  const p = planRecord({ status: 'quoted', details: { radarSeenSm8: 'Quote', serviceM8Status: 'Quote', quoteSentAt: q } }, { now: NOW, mapped: true, followUps: [{ step: 1, at: q + 86400000 }, { step: 2, at: q + 3 * 86400000 }] })
  assert.equal(p.details.followupsBy, 'radar')
  assert.deepEqual(p.details.salesHistory.map((h) => h.label), ['Follow-up 1 sent (Radar)', 'Follow-up 2 sent (Radar)'])
  assert.equal(p.details.nextFollowUpAt, new Date(q + 7 * 86400000).toISOString())
})

test('nzMinutes reads Auckland wall time', () => { assert.equal(nzMinutes('2027-01-04T01:30:00Z'), 14 * 60 + 30) })

test('first sight of an old record stamps nothing: no backdated wins, losses or bookings', () => {
  const p = planRecord({ status: 'cancelled', details: { serviceM8Status: 'Unsuccessful', serviceM8Booking: { activityUuid: 'x', startAt: '2026-10-01T21:00:00Z' } } }, { now: NOW, mapped: true })
  assert.deepEqual(p.events, ['baseline']); assert.equal(p.details.lostAt, undefined); assert.equal(p.details.radarSeenSm8, 'Unsuccessful'); assert.equal(p.details.radarBookingLogged, 'x')
  assert.equal(planRecord({ status: 'cancelled', details: p.details }, { now: NOW, mapped: true }), null, 'nothing changes while ServiceM8 says the same')
})

test('the sweep writes from the record as it is now, not the minutes-old bulk read', async () => {
  const { createRecordSync } = await import('./recordSync.js')
  const stale = { id: 'j1', status: 'quoted', details: { serviceM8Status: 'Quote' } }
  const now = { id: 'j1', status: 'quoted', details: { serviceM8Status: 'Quote', note: 'edited by staff meanwhile' } }
  const writes = []
  const q = (rows, single) => { const o = { select: () => o, eq: () => o, in: () => o, gte: () => o, limit: () => o, not: () => o, maybeSingle: () => Promise.resolve({ data: single, error: null }), update: (v) => { writes.push(v); return o }, then: (ok) => ok({ data: rows, error: null }) }; return o }
  let jobsReads = 0
  const db = { from: (t) => (t === 'jobs' ? (jobsReads++ === 0 ? q([stale]) : q([{ id: 'j1' }], now)) : q([])) }
  await createRecordSync({ db, now: () => NOW }).sweep('b')
  assert.equal(writes[0].details.note, 'edited by staff meanwhile')
  assert.equal(writes[0].details.radarSeenSm8, 'Quote')
})

test('entries from the 20 Dec backdating run are removed, genuine later ones kept', () => {
  const bad = { by: 'radar', automatic: true, to: 'scheduled', label: 'Booked for 2026-05-24', at: Date.parse('2026-12-20T12:26:59Z') }
  const good = { by: 'radar', automatic: true, to: 'scheduled', label: 'Booked for 2027-01-04', at: Date.parse('2026-12-21T01:00:00Z') }
  const p = planRecord({ status: 'cancelled', details: { radarSeenSm8: 'Unsuccessful', serviceM8Status: 'Unsuccessful', lostAt: Date.parse('2026-11-02T06:27:49Z'), lostNote: 'Marked Unsuccessful in ServiceM8', lostReason: 'no_response', salesHistory: [bad, good] } }, { now: NOW })
  assert.deepEqual(p.events, ['incident_cleaned']); assert.deepEqual(p.details.salesHistory, [good]); assert.equal(p.details.lostAt, undefined)
})
