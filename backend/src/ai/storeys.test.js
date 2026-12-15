import test from 'node:test'
import assert from 'node:assert/strict'
import { assembleStoreys, storeyDecision, storeysMaterial, storeyPriceImpact, evidenceFromCustomerAnswer, evidenceFromAttributes, sideFacingCamera, createStoreyAssessor, STOREY_QUESTION, cleaningHeightRange } from './storeys.js'
import { scoreStoreys } from './storeyEval.js'
import { configuredEstimate } from './sharedEngines.js'

test('no evidence stays unknown and asks the exact clarification question; nothing defaults to single storey', () => {
  const s = assembleStoreys([])
  assert.equal(s.classification, 'unknown'); assert.equal(s.maxExposedLevels, null)
  assert.deepEqual(s.unseenSides, ['front', 'rear', 'left', 'right'])
  const d = storeyDecision({ storeys: s, requested: ['house_wash'] })
  assert.equal(d.action, 'ask'); assert.equal(d.question, STOREY_QUESTION)
  assert.equal(storeyDecision({ storeys: s, requested: ['driveway'] }).action, 'proceed', 'storeys do not price a driveway')
  assert.equal(storeyDecision({ storeys: s, requested: ['house_wash'], rounds: 2 }).action, 'review')
})

test('front seen in imagery, rear unseen: classified but still asks about the back before a firm quote', () => {
  const s = assembleStoreys([{ side: 'front', levels: 1, source: 'imagery', provider: 'google_street_view', date: '2024-03', confidence: 0.8, panoId: 'p1' }])
  assert.equal(s.classification, 'single_storey'); assert.deepEqual(s.unseenSides, ['rear', 'left', 'right'])
  assert.match(s.uncertainty, /rear may have a lower level/)
  assert.equal(storeyDecision({ storeys: s, requested: ['house_wash'] }).action, 'ask')
})

test('different exposed levels on different sides is split level, with the maximum and access difficulty recorded', () => {
  const s = assembleStoreys([
    { side: 'front', levels: 1, source: 'imagery', provider: 'google_street_view', date: '2023-11', confidence: 0.8 },
    { side: 'rear', levels: 2, source: 'customer', provider: 'customer_answer', confidence: 0.6, exposedBasement: true, slope: 'steep' },
    { side: 'left', levels: 2, source: 'customer', provider: 'customer_answer', confidence: 0.6 },
    { side: 'right', levels: 1, source: 'customer', provider: 'customer_answer', confidence: 0.6 },
  ])
  assert.equal(s.classification, 'split_level'); assert.equal(s.maxExposedLevels, 2)
  assert.deepEqual(s.unseenSides, [])
  assert.deepEqual(s.difficultAccess, [{ side: 'rear', why: 'exposed lower level' }])
  assert.deepEqual(s.cleaningHeightRange, cleaningHeightRange(2))
  assert.equal(storeyDecision({ storeys: s, requested: ['house_wash'] }).action, 'proceed')
})

test('a staff-verified fact outranks imagery and the customer; same tier prefers the newer view', () => {
  const s = assembleStoreys([
    { side: 'front', levels: 1, source: 'imagery', provider: 'google_street_view', date: '2019-01', confidence: 0.9 },
    { side: 'front', levels: 2, source: 'imagery', provider: 'google_street_view', date: '2024-06', confidence: 0.6 },
    { side: 'front', levels: 2, source: 'staff_verified', provider: 'crew_closeout', date: '2026-12-13', confidence: 1 },
  ])
  assert.equal(s.verified, false, 'one verified facade does not verify the unseen sides')
  assert.equal(s.elevations.front.source, 'staff_verified'); assert.equal(s.elevations.front.levels, 2)
  const imagery = assembleStoreys([{ side: 'front', levels: 1, source: 'imagery', date: '2019-01', confidence: 0.9 }, { side: 'front', levels: 2, source: 'imagery', date: '2024-06', confidence: 0.6 }])
  assert.equal(imagery.elevations.front.levels, 2)
  const whole = assembleStoreys([{ levels: 2, classification: 'two_storey', source: 'staff_verified' }, { side: 'front', levels: 1, source: 'imagery', date: '2024-01', confidence: 0.9 }])
  assert.equal(whole.classification, 'two_storey'); assert.equal(whole.verified, true)
})

test('customer answers are parsed conservatively into customer-reported evidence', () => {
  assert.equal(evidenceFromCustomerAnswer('two storey please').length, 4)
  assert.equal(evidenceFromCustomerAnswer('Single level on all sides')[0].levels, 1)
  const back = evidenceFromCustomerAnswer('One storey at the front but there is a lower level at the back')
  assert.equal(back.find((e) => e.side === 'rear').levels, 2); assert.equal(back.find((e) => e.side === 'rear').exposedBasement, true)
  assert.deepEqual(evidenceFromCustomerAnswer('not sure sorry'), [])
  assert.ok(evidenceFromCustomerAnswer('two storey').every((e) => e.source === 'customer'))
})

test('assessor attributes map to evidence tiers: OSM levels are structured, LiDAR height is a weak bound', () => {
  const ev = evidenceFromAttributes({ storeys: { value: 2, source: 'osm_overpass', status: 'inferred' } })
  assert.equal(ev[0].source, 'structured'); assert.equal(ev[0].provider, 'osm_building_levels')
  const li = evidenceFromAttributes({ storeys: { value: 1, source: 'linz_lidar', status: 'inferred', uncertainty: { low: 1, high: 2 } } })
  assert.equal(li[0].confidence, 0.4)
})

test('a camera heading maps onto the side of the house facing it', () => {
  assert.equal(sideFacingCamera(180, 180), 'front'); assert.equal(sideFacingCamera(0, 180), 'rear'); assert.equal(sideFacingCamera(90, 0), 'left'); assert.equal(sideFacingCamera(270, 0), 'right')
})

test('storeys are material whenever a storey-priced service is requested; the live pricing engine quantifies it', () => {
  assert.equal(storeysMaterial(['driveway', 'deck']), false)
  assert.equal(storeysMaterial(['house_wash']), true)
  const r = storeyPriceImpact({ requested: ['house_wash'], lines: [{ service: 'house_wash', quantity: 60 }], pricingConfig: {}, estimate: configuredEstimate })
  assert.ok(r.pct > 0, `two storeys must cost more than one (got ${r.pct}%)`)
  assert.equal(r.material, r.pct > 15)
})

test('the assessor counts only distinct panoramas, reads each with vision, and reports what did not run', async () => {
  const reads = []
  const streetView = { configured: () => true, async distinctViews() { return { available: true, views: [{ panoId: 'a', date: '2024-02', heading: 180, distanceM: 20 }, { panoId: 'b', date: '2022-09', heading: 95, distanceM: 30 }] } }, async image(v) { return { buffer: Buffer.from(v.panoId), mediaType: 'image/jpeg' } } }
  const vision = { async describeElevation({ heading }) { reads.push(heading); return heading === 180 ? { houseVisible: true, levelsVisible: 1, confidence: 0.8, slope: 'flat' } : { houseVisible: true, levelsVisible: 2, confidence: 0.6, garageUnder: true, slope: 'gentle' } } }
  const a = createStoreyAssessor({ streetView, vision, now: () => 0 })
  const r = await a.assess({ lat: -36.9, lng: 174.9, attributes: {}, requested: ['house_wash'], frontHeading: 180 })
  assert.deepEqual(reads, [180, 95])
  assert.equal(r.providers.streetView.views, 2); assert.equal(r.providers.vision.reads, 2)
  assert.equal(r.elevations.front.levels, 1); assert.equal(r.elevations.right.levels, 2)
  assert.equal(r.classification, 'split_level'); assert.deepEqual(r.unseenSides, ['rear', 'left'])
  assert.equal(r.decision.action, 'ask', 'rear never assumed to match the front')
  const none = await createStoreyAssessor({ streetView: { configured: () => false }, vision }).assess({ lat: 1, lng: 1, attributes: {}, requested: ['house_wash'] })
  assert.equal(none.providers.streetView.ran, false); assert.match(none.providers.streetView.reason, /GOOGLE_MAPS_SERVER_KEY/)
  assert.equal(none.classification, 'unknown')
})

test('evaluation scores only firm predictions and never calls a tiny sample demonstrated', () => {
  const rows = [
    { address: 'a', truth: { classification: 'two_storey', maxExposedLevels: 2 }, prediction: { classification: 'single_storey', maxExposedLevels: 1, decision: { action: 'proceed' } }, priceImpactPct: 20 },
    { address: 'b', truth: { classification: 'single_storey', maxExposedLevels: 1 }, prediction: { classification: 'single_storey', maxExposedLevels: 1, decision: { action: 'proceed' } } },
    { address: 'c', truth: { classification: 'split_level', maxExposedLevels: 2 }, prediction: { classification: 'unknown', decision: { action: 'ask' } } },
  ]
  const r = scoreStoreys(rows)
  assert.equal(r.n, 3); assert.equal(r.firm, 2); assert.equal(r.classificationAccuracyPct, 50); assert.equal(r.clarificationRatePct, 33.3)
  assert.equal(r.underestimateRatePct, 50)
  assert.equal(r.wrongFirmPredictions[0].priceImpactPct, 20)
  assert.equal(r.verdict, 'not_demonstrated')
})
