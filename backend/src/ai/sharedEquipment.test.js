import test from 'node:test'
import assert from 'node:assert/strict'
import { kitsFor, equipmentRules, createEquipmentCheck, DEFAULT_SHARED_EQUIPMENT } from './sharedEquipment.js'

test('window work needs the one window kit; inside-only windows and other services do not', () => {
  assert.deepEqual(kitsFor({ services: ['house_wash', 'windows'] }), ['window_kit'])
  assert.deepEqual(kitsFor({ services: ['house_wash'] }), [])
  assert.deepEqual(kitsFor({ texts: ['Exterior Window Cleaning'] }), ['window_kit'])
  assert.deepEqual(kitsFor({ texts: ['Windows inside and outside'] }), ['window_kit'])
  assert.deepEqual(kitsFor({ texts: ['Interior windows'] }), [])
  assert.deepEqual(kitsFor({ texts: ['House wash'] }), [])
  assert.equal(equipmentRules({}).length, DEFAULT_SHARED_EQUIPMENT.length)
  assert.deepEqual(equipmentRules({ sharedEquipment: [] }), [])
})

test('a second window job cannot overlap the first, on any crew; a house wash can', async () => {
  const lines = { A: [{ name: 'Exterior Window Cleaning', active: 1 }], B: [{ name: 'House Wash', active: 1 }] }
  const calls = []
  const readList = async (_b, path) => {
    calls.push(path); const q = decodeURIComponent(path)
    if (q.startsWith('/jobactivity.json')) return [
      { job_uuid: 'A', staff_uuid: 's1', start_date: '2027-01-08 10:00:00', end_date: '2027-01-08 12:00:00', active: 1 },
      { job_uuid: 'B', staff_uuid: 's2', start_date: '2027-01-08 13:30:00', end_date: '2027-01-08 15:30:00', active: 1 },
    ]
    const u = /'([^']+)'/.exec(q)[1]
    if (q.startsWith('/jobmaterial.json')) return lines[u] || []
    return [{ uuid: u, generated_job_id: u === 'A' ? '701' : '702', job_description: '', active: 1 }]
  }
  const c = createEquipmentCheck({ readList })
  const hit = await c.clash('biz', { jobUuid: 'N', needs: ['window_kit'], startWall: '2027-01-08 10:00:00', endWall: '2027-01-08 12:00:00' })
  assert.deepEqual(hit, { key: 'window_kit', label: 'window cleaning equipment', jobNumbers: ['701'] })
  assert.equal(await c.clash('biz', { jobUuid: 'N', needs: ['window_kit'], startWall: '2027-01-08 13:30:00', endWall: '2027-01-08 15:30:00' }), null, 'the afternoon job is a house wash')
  assert.equal(await c.clash('biz', { jobUuid: 'N', needs: [], startWall: '2027-01-08 10:00:00', endWall: '2027-01-08 12:00:00' }), null, 'a job with no windows never clashes')
  assert.equal(await c.clash('biz', { jobUuid: 'A', needs: ['window_kit'], startWall: '2027-01-08 10:00:00', endWall: '2027-01-08 12:00:00' }), null, 'a job does not clash with itself')
  await assert.rejects(createEquipmentCheck({ readList: async () => { throw new Error('down') } }).clash('biz', { needs: ['window_kit'], startWall: '2027-01-08 10:00:00', endWall: '2027-01-08 12:00:00' }), /down/, 'an unreadable calendar is not an empty one')
})
