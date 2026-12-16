import test from 'node:test'
import assert from 'node:assert/strict'
import { parseNzAddress, measureRing, samplePoints, tileXY, createLinz } from './linz.js'
import { createAssessor, quantityFor, parseStoreys, combine } from './propertyAssessment.js'
import { scoreProperty, summarise, impactOnQuote } from './validation.js'

// A 12 m × 8 m rectangle near Takapuna (lng,lat). 1° lat ≈ 111.2 km; 1° lng ≈ 89.0 km at −36.79°.
const LAT = -36.79, LNG = 174.77
const dLat = 8 / 111195, dLng = 12 / (111195 * Math.cos(LAT * Math.PI / 180))
const RECT = [[LNG, LAT], [LNG + dLng, LAT], [LNG + dLng, LAT + dLat], [LNG, LAT + dLat], [LNG, LAT]]

test('address parsing handles units, abbreviations and suburbs', () => {
  assert.deepEqual(parseNzAddress('12 Example St, Takapuna, Auckland 0622'), { unit: null, number: '12', suffix: null, road: 'Example Street', suburb: 'Takapuna' })
  assert.equal(parseNzAddress('2/45 Lake Road, Devonport').unit, '2')
  assert.equal(parseNzAddress('Unit 3 45 Lake Road').unit, '3')
  assert.equal(parseNzAddress('garbage'), null)
})

test('geodesic ring measurement matches a known rectangle within 1%', () => {
  const m = measureRing(RECT)
  assert.ok(Math.abs(m.areaM2 - 96) / 96 < 0.01, `area ${m.areaM2}`)
  assert.ok(Math.abs(m.perimeterM - 40) / 40 < 0.01, `perimeter ${m.perimeterM}`)
  assert.ok(samplePoints(RECT, 7).length >= 4)
  assert.deepEqual(tileXY(0, 0, 1), { x: 1, y: 1 })
})

function fakeLinz({ buildings = [RECT], heights = [6.2, 6.4, 6.1, 6.3, 6.0, 5.9, 6.2], candidates = 1, dem = 20 } = {}) {
  const calls = []
  return {
    calls,
    configured: () => true,
    attribution: 'LINZ CC BY 4.0',
    async findAddress(text) { calls.push(['addr', text]); return { parsed: parseNzAddress(text), candidates: Array.from({ length: candidates }, (_, i) => ({ addressId: 'a' + i, full: text, unit: candidates > 1 ? String(i + 1) : null, lat: LAT + dLat / 2, lng: LNG + dLng / 2 })) } },
    async parcelAt() { return { parcelId: 'p1', areaM2: 650, geometry: { type: 'Polygon', coordinates: [RECT] } } },
    async buildingsIn() { return buildings.map((ring, i) => { const m = measureRing(ring); return { buildingId: 'b' + i, ring, footprintM2: m.areaM2, perimeterM: m.perimeterM, centroid: m.centroid, captureDate: '2017-03-01' } }) },
    async heightProfile(ring) { if (!heights) return null; const pts = samplePoints(ring, 7); return { samples: pts.map((p, i) => ({ ...p, dsm: dem + heights[i % heights.length], dem, height: heights[i % heights.length] })), maxHeight: Math.max(...heights), minHeight: Math.min(...heights), medianHeight: heights.slice().sort()[3], coverage: 1 } },
    async aerialTile() { return null },
  }
}

test('assessment measures footprint and perimeter, infers two storeys from LiDAR, and estimates windows from wall length', async () => {
  const a = createAssessor({ linz: fakeLinz() })
  const r = await a.run({ businessId: 'b', address: '12 Example Street, Takapuna', requested: ['house_wash', 'roof_treatment', 'windows'] })
  assert.equal(r.propertyMatch.ambiguous, false)
  assert.equal(r.attributes.footprint_m2.status, 'measured')
  assert.ok(Math.abs(r.attributes.perimeter_m.value - 40) < 0.5)
  assert.equal(r.attributes.storeys.value, 2)
  assert.equal(r.attributes.storeys.status, 'inferred')
  assert.equal(r.quantities.house_wash.quantity, r.attributes.perimeter_m.value)
  assert.equal(r.quantities.roof_treatment.status, 'inferred', 'roof surface is derived, never claimed measured')
  assert.ok(r.quantities.roof_treatment.quantity > r.attributes.roof_footprint_m2.value, 'surface exceeds footprint')
  assert.equal(r.quantities.windows.status, 'estimated')
  assert.equal(r.quantities.windows.unit, 'm')
  assert.equal(r.quantities.windows.quantity, r.attributes.perimeter_m.value)
  assert.ok(!r.unknowns.some((u) => u.attribute === 'windows_count'), 'an estimated window line is quoted, not blocked on a question')
  assert.equal(r.attributes.hidden_sides.status, 'unknown')
  assert.deepEqual(r.sources.sort(), ['linz_addresses', 'linz_building_outlines', 'linz_lidar', 'linz_parcels'])
})

test('ambiguous height asks the customer instead of guessing storeys', async () => {
  const a = createAssessor({ linz: fakeLinz({ heights: [4.5, 4.7, 4.4, 4.9, 4.6, 4.3, 4.8] }) })
  const r = await a.run({ businessId: 'b', address: '12 Example Street, Takapuna', requested: ['house_wash'] })
  assert.ok(r.unknowns.some((u) => u.attribute === 'storeys'))
  assert.deepEqual(r.attributes.storeys.reliableFor, [])
  // The customer's answer wins and is recorded as customer_reported.
  const r2 = await a.run({ businessId: 'b', address: '12 Example Street, Takapuna', requested: ['house_wash'], customerAnswers: { storeys: 'two storey' } })
  assert.equal(r2.attributes.storeys.status, 'customer_reported')
  assert.ok(!r2.unknowns.some((u) => u.attribute === 'storeys'))
})

test('multiple units: asks which one; multiple buildings: asks about scope', async () => {
  const a = createAssessor({ linz: fakeLinz({ candidates: 3 }) })
  const r = await a.run({ businessId: 'b', address: '45 Lake Road, Devonport', requested: ['house_wash'] })
  assert.ok(r.unknowns.some((u) => u.attribute === 'unit'))
  const shed = RECT.map(([x, y]) => [x + dLng * 2, y])
  const a2 = createAssessor({ linz: fakeLinz({ buildings: [RECT, shed] }) })
  const r2 = await a2.run({ businessId: 'b', address: '12 Example Street, Takapuna', requested: ['house_wash'] })
  assert.equal(r2.attributes.building_count.value, 2)
  assert.ok(r2.unknowns.some((u) => u.attribute === 'building_scope'))
})

test('no outline → asks for photos; unconfigured LINZ → nothing measured', async () => {
  const a = createAssessor({ linz: fakeLinz({ buildings: [], heights: null }) })
  const r = await a.run({ businessId: 'b', address: '12 Example Street, Takapuna', requested: ['house_wash'] })
  assert.equal(r.quantities.house_wash.status, 'unknown')
  assert.ok(r.unknowns.some((u) => u.ask === 'photos'))
  const off = createAssessor({ linz: { configured: () => false } })
  const r2 = await off.run({ businessId: 'b', address: '12 Example Street', requested: ['house_wash'] })
  assert.equal(Object.keys(r2.attributes).filter((k) => r2.attributes[k].status === 'measured').length, 0)
})

test('quantity rules propagate uncertainty and never treat aerial driveway estimates as reliable', () => {
  const q = quantityFor('driveway', { driveway_m2: { value: 80, status: 'inferred', source: 'linz_basemap_imagery', uncertainty: { pct: 35 } } })
  assert.equal(q.status, 'inferred'); assert.equal(q.ask, 'question'); assert.equal(q.uncertaintyPct, 35)
  const q2 = quantityFor('driveway', { driveway_m2: { value: 90, status: 'customer_reported', source: 'customer_answer', uncertainty: { pct: 20 } } }, { driveway_m2: 90 })
  assert.equal(q2.ask, undefined)
  assert.equal(combine(8, 15), 17)
  assert.deepEqual(parseStoreys('Split level'), { value: 2, splitLevel: true })
})

test('LINZ client builds WFS requests and parses features with an injected fetch', async () => {
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(url)
    if (url.includes('DescribeFeatureType')) return { ok: true, text: async () => '<xsd:schema><xsd:element name="address_number"/><xsd:element name="full_road_name"/><xsd:element name="suburb_locality"/><xsd:element name="town_city"/><xsd:element name="unit_value"/></xsd:schema>' }
    if (url.includes('layer-123113')) return { ok: true, json: async () => ({ features: [{ id: 'x', properties: { address_id: 1, full_address: '12 Example Street, Takapuna', unit_value: null }, geometry: { type: 'Point', coordinates: [LNG, LAT] } }] }) }
    if (url.includes('raster.json')) return { ok: true, json: async () => ({ rasterQuery: { layers: { 106411: { bands: [{ value: 26.4 }] } } } }) }
    return { ok: true, json: async () => ({ features: [] }) }
  }
  const linz = createLinz({ apiKey: 'k', fetchImpl })
  const r = await linz.findAddress('12 Example Street, Takapuna')
  assert.equal(r.candidates.length, 1)
  const getFeature = urls.find((u) => u.includes('GetFeature'))
  assert.match(urls[0], /DescribeFeatureType/, 'field names are discovered before the first search')
  assert.match(getFeature, /data\.linz\.govt\.nz\/services;key=k\/wfs/)
  assert.match(decodeURIComponent(getFeature).replace(/\+/g, ' '), /address_number=12 AND full_road_name ILIKE 'Example Street%'/, 'uses the field the layer actually has')
  assert.equal(await linz.elevation('106411', LAT, LNG), 26.4)
  assert.ok(!urls.some((u) => /google/i.test(u)), 'no Google endpoints')
})

test('validation scoring and verdicts separate demonstrated from insufficient', async () => {
  const truth = { perimeter_m: { value: 40, source: 'tape' }, storeys: { value: 2 }, windows_count: { value: 14 } }
  const assessment = { attributes: { perimeter_m: { value: 41.5, status: 'measured', uncertainty: { low: 38, high: 42 } }, storeys: { value: 2, status: 'inferred' } } }
  const rows = scoreProperty(truth, assessment)
  assert.equal(rows.find((x) => x.attribute === 'perimeter_m').ape, 3.8)
  assert.equal(rows.find((x) => x.attribute === 'windows_count').missing, true)
  const scored = Array.from({ length: 9 }, (_, i) => ({ propertyType: i % 2 ? 'two_storey' : 'single_storey', rows }))
  const s = summarise(scored)
  assert.equal(s.attributes.perimeter_m.verdict, 'demonstrated')
  assert.equal(s.attributes.perimeter_m.bandCoverage, 100)
  assert.equal(s.services.house_wash.verdict, 'demonstrated')
  assert.equal(s.services.windows.verdict, 'unsupported')
  const few = summarise(scored.slice(0, 3))
  assert.equal(few.attributes.perimeter_m.verdict, 'insufficient')
  const impact = await impactOnQuote(async (q) => ({ ok: true, customerTotalInclGst: 10 * (q.perimeter_m?.value ?? q.perimeter_m), duration: { elapsedMin: 3 * (q.perimeter_m?.value ?? q.perimeter_m) } }), [{ propertyType: 't', truthQuantities: { perimeter_m: 40 }, predictedQuantities: { perimeter_m: 44 } }])
  assert.equal(impact.rows[0].priceErrPct, 10)
})


test('a smaller building containing the address pin wins over a larger neighbouring roof', async () => {
  const neighbour = RECT.map(([x,y]) => [LNG + (x-LNG)*2 + dLng*2, LAT + (y-LAT)*2])
  const assessor = createAssessor({linz:fakeLinz({buildings:[neighbour,RECT]})})
  const result = await assessor.run({businessId:'b',address:'12 Example Street, Takapuna',requested:['house_wash']})
  assert.equal(result.attributes.footprint_m2.evidence.buildingId,'b1')
  assert.ok(result.unknowns.some(u=>u.attribute==='building_scope'))
})
test('a measured fence length does not silently assume one face', () => {
  const q=quantityFor('fence',{fence_m:{value:20,status:'measured',source:'site_visit'}})
  assert.equal(q.attribute,'fence_sides');assert.equal(q.ask,'question')
  const both=quantityFor('fence',{fence_m:{value:20,status:'measured'},fence_sides:{value:2}})
  assert.equal(both.sides,2);assert.equal(both.ask,undefined)
})
