import test from 'node:test'
import assert from 'node:assert/strict'
import { eventRowsFromWebhook, locationRowsFromStaff, sessionsFromCheckins, sessionsFromLocations, summariseJob } from './jobTime.js'

test('eventRowsFromWebhook: reads the arrival/departure events we can recognise and keeps the raw body; ignores other shapes', () => {
  const rows = eventRowsFromWebhook({ event: 'job.checked_in', entry: [{ job_uuid: 'j1', staff_uuid: 's1', timestamp: '2026-12-17T20:05:00Z', lat: -36.9, lng: 174.9 }] })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].event, 'checked_in'); assert.equal(rows[0].job_uuid, 'j1'); assert.equal(rows[0].staff_uuid, 's1'); assert.equal(rows[0].at, '2026-12-17T20:05:00.000Z'); assert.equal(rows[0].lat, -36.9)
  assert.deepEqual(Object.keys(rows[0].raw), ['event', 'entry'])
  const bare = eventRowsFromWebhook({ eventName: 'job.checked_out', eventArgs: { jobUuid: 'j1', staffUuid: 's1' } }, { receivedAt: '2026-12-17T23:00:00Z' })
  assert.equal(bare[0].event, 'checked_out'); assert.equal(bare[0].job_uuid, 'j1'); assert.equal(bare[0].at, '2026-12-17T23:00:00.000Z', 'no timestamp given: receipt time')
  assert.deepEqual(eventRowsFromWebhook({ object: 'job', entry: [{ uuid: 'x' }] }), [], 'object webhooks are not job-time events')
  assert.deepEqual(eventRowsFromWebhook(null), [])
})

test('locationRowsFromStaff: one row per staff member with a real position, keyed by geo_timestamp', () => {
  const rows = locationRowsFromStaff([
    { uuid: 's1', lat: '-36.85', lng: '174.76', geo_timestamp: '2026-12-17 09:00:00', navigating_to_job_uuid: 'j1' },
    { uuid: 's2', lat: 0, lng: 0 }, { uuid: 's3' },
  ], { now: () => Date.parse('2026-12-17T00:00:00Z') })
  assert.equal(rows.length, 1); assert.equal(rows[0].event, 'location'); assert.equal(rows[0].staff_uuid, 's1'); assert.equal(rows[0].job_uuid, 'j1'); assert.equal(rows[0].source, 'poll')
})

test('sessionsFromCheckins: pairs per person per job, leaves an open visit open, ignores a departure with no arrival', () => {
  const ev = [
    { event: 'checked_in', job_uuid: 'j1', staff_uuid: 's1', at: '2026-12-17T20:00:00Z' },
    { event: 'checked_in', job_uuid: 'j1', staff_uuid: 's2', at: '2026-12-17T20:10:00Z' },
    { event: 'checked_out', job_uuid: 'j1', staff_uuid: 's1', at: '2026-12-17T23:00:00Z' },
    { event: 'checked_out', job_uuid: 'j2', staff_uuid: 's1', at: '2026-12-17T23:30:00Z' },
    { event: 'checked_in', job_uuid: 'j3', staff_uuid: 's1', at: '2026-12-18T00:00:00Z' },
  ]
  const s = sessionsFromCheckins(ev)
  assert.deepEqual(s.map((x) => [x.job_uuid, x.staff_uuid, x.minutes, x.open]), [['j1', 's1', 180, false], ['j1', 's2', null, true], ['j3', 's1', null, true]])
  const sum = summariseJob(s.filter((x) => x.job_uuid === 'j1'))
  assert.equal(sum.elapsedMin, 180); assert.equal(sum.labourMin, 180); assert.equal(sum.crew, 1); assert.equal(sum.open, true); assert.equal(sum.source, 'checkin')
})

test('sessionsFromLocations: pings within 150 m of the job on the booked day bracket the visit; far or off-day pings do not count', () => {
  const job = { job_uuid: 'j1', lat: -36.9000, lng: 174.9000, dayStartUtc: '2026-12-17T18:00:00Z', dayEndUtc: '2026-12-18T06:00:00Z' }
  const pings = [
    { staff_uuid: 's1', at: '2026-12-17T20:00:00Z', lat: -36.9001, lng: 174.9001 },
    { staff_uuid: 's1', at: '2026-12-17T21:00:00Z', lat: -36.9003, lng: 174.9002 },
    { staff_uuid: 's1', at: '2026-12-17T22:30:00Z', lat: -36.9000, lng: 174.9004 },
    { staff_uuid: 's1', at: '2026-12-17T23:30:00Z', lat: -36.95, lng: 174.95 },
    { staff_uuid: 's2', at: '2026-12-16T20:00:00Z', lat: -36.9000, lng: 174.9000 },
  ]
  const s = sessionsFromLocations(pings, job)
  assert.equal(s.length, 1); assert.equal(s[0].staff_uuid, 's1'); assert.equal(s[0].minutes, 150); assert.equal(s[0].pings, 3); assert.equal(s[0].source, 'location')
  assert.deepEqual(sessionsFromLocations(pings, { ...job, lat: null }), [])
  const sum = summariseJob(s)
  assert.equal(sum.elapsedMin, 150); assert.equal(sum.source, 'location')
})

test('summariseJob: elapsed spans the crew, labour sums it', () => {
  const sum = summariseJob([
    { job_uuid: 'j', staff_uuid: 'a', startAt: '2026-12-17T20:00:00Z', endAt: '2026-12-17T22:00:00Z', minutes: 120, open: false, source: 'checkin' },
    { job_uuid: 'j', staff_uuid: 'b', startAt: '2026-12-17T20:30:00Z', endAt: '2026-12-17T23:00:00Z', minutes: 150, open: false, source: 'checkin' },
  ])
  assert.equal(sum.elapsedMin, 180); assert.equal(sum.labourMin, 270); assert.equal(sum.crew, 2); assert.equal(sum.firstArrival, '2026-12-17T20:00:00.000Z')
  assert.equal(summariseJob([]).elapsedMin, null)
})
