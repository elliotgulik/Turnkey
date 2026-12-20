import test from 'node:test'
import assert from 'node:assert/strict'
import { planJob, planNote } from './jobPlan.js'
import { findSlots } from './scheduling.js'

test('one person for small single-storey work, two for roofs, storeys, size', () => {
  assert.equal(planJob({ services: ['gutter'], storeys: 1, elapsedMin: 90 }).crew, 1)
  assert.equal(planJob({ services: ['house_wash'], storeys: 1, elapsedMin: 150 }).crew, 1)
  assert.equal(planJob({ services: ['roof_treatment'], storeys: 1 }).crew, 2)
  const two = planJob({ services: ['house_wash', 'windows'], storeys: 2, elapsedMin: 200, costExGst: 212.4 })
  assert.equal(two.crew, 2); assert.match(two.reasons[0], /2-storey house wash and windows/)
  assert.ok(two.equipment.includes('Water-fed pole and pure water unit') && two.equipment.includes('Extension ladder'))
  assert.equal(planJob({ services: ['deck'], elapsedMin: 320 }).crew, 2)
  assert.equal(planJob({ services: ['deck', 'fence', 'driveway'] }).crew, 2)
  const note = planNote(two)
  assert.match(note, /2 people/); assert.match(note, /\$212 ex GST/)
})

test('slot finding books one person when the plan allows it', async () => {
  const staff = [{ id: 'a', name: 'A', skills: [], independent: true }, { id: 'b', name: 'B', skills: [], independent: true }]
  const r = await findSlots({ job: { lat: -36.85, lng: 174.76, elapsedMin: 90, services: ['gutter'], storeys: 1, valueExGst: 120 }, staff, existing: [], fromDate: '2027-01-05', horizonDays: 2 })
  assert.equal(r.crewNeeded, 1)
  const roof = await findSlots({ job: { lat: -36.85, lng: 174.76, elapsedMin: 120, services: ['roof_treatment'], storeys: 1, valueExGst: 300 }, staff, existing: [], fromDate: '2027-01-05', horizonDays: 2 })
  assert.equal(roof.crewNeeded, 2)
})

test('solo period: only the named person, only small one-person jobs', async () => {
  const staff = [{ id: 'g', name: 'Gethin', skills: [], independent: false }, { id: 'l', name: 'Luca', skills: [], independent: true, unavailable: ['2026-12-29'] }]
  const rules = { soloPeriods: [{ from: '2026-12-28', to: '2027-01-02', staffKeys: ['g'] }] }
  const small = await findSlots({ rules, job: { lat: -36.85, lng: 174.76, elapsedMin: 120, services: ['gutter'], storeys: 1, valueExGst: 150 }, staff, existing: [], fromDate: '2026-12-29', horizonDays: 1, limit: 10 })
  assert.ok(small.slots.length); assert.ok(small.slots.every((s) => s.staffIds?.join() === 'g' || s.crew?.ids?.join() === 'g'))
  const big = await findSlots({ rules, job: { lat: -36.85, lng: 174.76, elapsedMin: 240, services: ['house_wash'], storeys: 1, valueExGst: 400 }, staff, existing: [], fromDate: '2026-12-29', horizonDays: 1 })
  assert.equal(big.slots.length, 0); assert.equal(big.rejected.solo, 1)
  const roof = await findSlots({ rules, job: { lat: -36.85, lng: 174.76, elapsedMin: 90, services: ['roof_treatment'], storeys: 1, valueExGst: 300 }, staff, existing: [], fromDate: '2026-12-29', horizonDays: 1 })
  assert.equal(roof.slots.length, 0)
  const away = await findSlots({ rules, job: { lat: -36.85, lng: 174.76, elapsedMin: 120, services: ['gutter'], storeys: 1, valueExGst: 150 }, staff: staff.map((s) => ({ ...s, unavailable: ['2026-12-29'] })), existing: [], fromDate: '2026-12-29', horizonDays: 1 })
  assert.equal(away.slots.length, 0, 'a solo staff member on a day off is not booked')
})
