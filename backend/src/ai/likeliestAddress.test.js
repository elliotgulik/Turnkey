import test from 'node:test'
import assert from 'node:assert/strict'
import { likeliestAddress } from './propertyAssessment.js'

test('of several matching addresses, the Auckland one nearest the centre is picked; none outside Auckland', () => {
  const c = (full, lat, lng) => ({ full, lat, lng })
  assert.equal(likeliestAddress([c('31 Rewi Street, Te Aroha', -37.5, 175.7), c('31 Rewi Street, Torbay, Auckland', -36.69, 174.75), c('31 Rewi Street, Ohakea, Bulls', -40.2, 175.4)]).full, '31 Rewi Street, Torbay, Auckland')
  assert.equal(likeliestAddress([c('7 A Street, Howick, Auckland', -36.9, 174.93), c('7 A Street, Grey Lynn, Auckland', -36.86, 174.73)]).full, '7 A Street, Grey Lynn, Auckland')
  assert.equal(likeliestAddress([c('51 McKenzie Road, Mangatāwhiri', -37.2, 175.1)]), null)
})

test('a street with no house number is read as a street; a suburb alone or junk is not (Elliot, 20 Dec 2026)', async () => {
  const { parseStreetOnly, typicalOnStreet } = await import('./linz.js')
  assert.deepEqual(parseStreetOnly('Royton Avenue'), { road: 'Royton Avenue', suburb: null })
  assert.deepEqual(parseStreetOnly('Fredrica Crescent, Milldale'), { road: 'Fredrica Crescent', suburb: 'Milldale' })
  assert.deepEqual(parseStreetOnly('fredrica cres'), { road: 'Fredrica Crescent', suburb: null })
  for (const t of ['Manukau', 'Ssss', '67 matirangi ave', '', null]) assert.equal(parseStreetOnly(t), null, String(t))
  const pick = typicalOnStreet([{ number: 1, lat: 1 }, { number: 5, lat: 1 }, { number: 9, unit: '2', lat: 1 }, { number: 12, lat: 1 }])
  assert.equal(pick.number, 5, 'a house from the middle of the street, not a unit')
})

test('assessor: a street-only address is priced on a typical home there and flagged for the customer to confirm', async () => {
  const { createAssessor } = await import('./propertyAssessment.js')
  const linz = {
    configured: () => true,
    findAddress: async () => { throw new Error('findAddress must not be used without a number') },
    findStreet: async () => ({ candidates: [2, 4, 6, 8, 10].map((n) => ({ addressId: `a${n}`, full: `${n} Royton Avenue, Mangere, Auckland`, number: n, suburb: 'Mangere', lat: -36.97, lng: 174.79 })), parsed: { road: 'Royton Avenue' } }),
    parcelAt: async () => null, buildingsIn: async () => [], heightProfile: async () => null, elevation: async () => null,
  }
  const a = createAssessor({ linz })
  const r = await a.run({ businessId: 'b', address: 'Royton Avenue', requested: ['house_wash'] })
  assert.equal(r.propertyMatch.guessed, true); assert.equal(r.propertyMatch.streetOnly, true)
  assert.equal(r.propertyMatch.full, '6 Royton Avenue, Mangere, Auckland')
  assert.match(r.propertyMatch.reason, /No house number given/)
  const none = await createAssessor({ linz: { ...linz, findStreet: async () => ({ candidates: [] }) } }).run({ businessId: 'b', address: 'Nowhere Lane', requested: ['house_wash'] })
  assert.equal(none.propertyMatch.ambiguous, true)
})

test('main building: the house on the address parcel nearest the point, not a bigger neighbour (validation, 20 Dec 2026)', async () => {
  const { pickMainBuilding } = await import('./propertyAssessment.js')
  const sq = (lng, lat, h) => [[lng - h, lat - h], [lng + h, lat - h], [lng + h, lat + h], [lng - h, lat + h], [lng - h, lat - h]]
  const own = { buildingId: 'own', footprintM2: 160, centroid: { lat: -36.73044, lng: 174.73019 }, ring: sq(174.73019, -36.73044, 0.00006) }
  const shed = { buildingId: 'shed', footprintM2: 12, centroid: { lat: -36.73050, lng: 174.73022 }, ring: sq(174.73022, -36.7305, 0.00001) }
  const neighbour = { buildingId: 'nb', footprintM2: 300, centroid: { lat: -36.73036, lng: 174.73049 }, ring: sq(174.73049, -36.73036, 0.00009) }
  const parcel = sq(174.7302, -36.73047, 0.00012)
  const point = [-36.730523, 174.730235] // LINZ address point near the frontage, inside no building
  assert.equal(pickMainBuilding([neighbour, own, shed], ...point, parcel).buildingId, 'own')
  assert.equal(pickMainBuilding([neighbour, own, shed], ...point, null).buildingId, 'own', 'nearest house even without a parcel')
  assert.equal(pickMainBuilding([neighbour, own], -36.73036, 174.73049, parcel).buildingId, 'nb', 'a point inside a building still wins')
})
