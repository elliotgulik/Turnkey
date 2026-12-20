import test from 'node:test'
import assert from 'node:assert/strict'

test('a day that already has 4 jobs offers no slots (two vans x two jobs, Elliot 20 Dec 2026)', async () => {
  const { findSlots, nzToUtc } = await import('./scheduling.js')
  const staff = [{ id: 'a', name: 'A', independent: true }, { id: 'b', name: 'B', independent: true }]
  const job = { lat: -36.85, lng: 174.76, elapsedMin: 120, crew: 1, services: ['house_wash'], valueExGst: 400 }
  const at = (h) => ({ staffIds: ['a'], startUtc: nzToUtc('2027-01-05', h).toISOString(), endUtc: nzToUtc('2027-01-05', h).toISOString() })
  const four = ['07:30', '08:00', '08:30', '09:00'].map((h, i) => ({ ...at(h), jobId: 'j' + i }))
  const full = await findSlots({ job, staff, existing: four, fromDate: '2027-01-05', horizonDays: 1 })
  assert.equal(full.slots.length, 0)
  const three = await findSlots({ job, staff, existing: four.slice(0, 3), fromDate: '2027-01-05', horizonDays: 1 })
  assert.ok(three.slots.length > 0)
})

test('normal jobs start at 10am or in the afternoon; only a large job starts early (Elliot 20 Dec 2026)', async () => {
  const { findSlots } = await import('./scheduling.js')
  const staff = [{ id: 'a', name: 'A', independent: true }]
  const hhmm = (iso) => new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso))
  const small = await findSlots({ job: { lat: -36.85, lng: 174.76, elapsedMin: 120, crew: 1, services: ['house_wash'], valueExGst: 400 }, staff, existing: [], fromDate: '2027-01-05', horizonDays: 1, limit: 10 })
  assert.ok(small.slots.length)
  for (const s of small.slots) assert.ok(['10:00', '13:30'].includes(hhmm(s.startUtc)), hhmm(s.startUtc))
  // A six-hour job is a two-person job under the job plan (Elliot 21 Dec 2026).
  const large = await findSlots({ job: { lat: -36.85, lng: 174.76, elapsedMin: 360, crew: 1, services: ['house_wash'], valueExGst: 1500 }, staff: [...staff, { id: 'b', name: 'B', independent: true }], existing: [], fromDate: '2027-01-05', horizonDays: 1 })
  assert.ok(large.slots.length); assert.ok(hhmm(large.slots[0].startUtc) < '10:00')
})
