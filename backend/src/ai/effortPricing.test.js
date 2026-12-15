import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_EFFORT_RATES, effortRates, effortLine, effortQuote } from './effortPricing.js'

test('a bigger house costs more, and storeys scale the wall-based services', () => {
  const small = effortLine(DEFAULT_EFFORT_RATES, { service: 'house_wash', quantity: 60, storeys: 1 })
  const big = effortLine(DEFAULT_EFFORT_RATES, { service: 'house_wash', quantity: 90, storeys: 1 })
  const bigTwo = effortLine(DEFAULT_EFFORT_RATES, { service: 'house_wash', quantity: 90, storeys: 2 })
  assert.ok(small.priceInclGst < big.priceInclGst && big.priceInclGst < bigTwo.priceInclGst)
  assert.equal(effortLine(DEFAULT_EFFORT_RATES, { service: 'roof_treatment', quantity: 150, storeys: 2 }).priceInclGst,
    effortLine(DEFAULT_EFFORT_RATES, { service: 'roof_treatment', quantity: 150, storeys: 1 }).priceInclGst, 'roof area does not depend on storeys')
})

test('defaults track the fitted ServiceM8 price bands and the owner corrections of 15 Dec 2026', () => {
  const near = (got, lo, hi) => assert.ok(got >= lo && got <= hi, `${got} not within ${lo}-${hi}`)
  // Fitted band medians: house wash $400 under 50 m, $450 at 50-70 m, $500 at 70-90 m (storeys unknown, mostly single).
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'house_wash', quantity: 47 }).priceInclGst, 390, 440)
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'house_wash', quantity: 63 }).priceInclGst, 430, 475)
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'house_wash', quantity: 85 }).priceInclGst, 470, 520)
  // Owner: 90 m two-storey house $650-700; 380 m² roof $400-500; its windows about $250.
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'house_wash', quantity: 89.9, storeys: 2 }).priceInclGst, 620, 700)
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'roof_treatment', quantity: 380 }).priceInclGst, 360, 480)
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'windows', quantity: 89.9, storeys: 2 }).priceInclGst, 230, 290)
  // Fitted: roof $282 at 150 m², $325 at 300 m²; windows ~$200-220 at 50-70 m; gutters ~$130-150.
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'roof_treatment', quantity: 150 }).priceInclGst, 250, 300)
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'windows', quantity: 60 }).priceInclGst, 185, 230)
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'gutter', quantity: 65 }).priceInclGst, 130, 180)
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'driveway', quantity: 75 }).priceInclGst, 280, 320)
})

test('package discount applies to 2+ services and the lines sum to the total', () => {
  const q = effortQuote(DEFAULT_EFFORT_RATES, { lines: [{ service: 'house_wash', quantity: 70 }, { service: 'gutter', quantity: 70 }, { service: 'windows', quantity: 70 }], storeys: 1 })
  assert.equal(q.packageDiscountRate, 0.15)
  assert.equal(q.lines.reduce((t, l) => t + l.priceInclGst, 0), q.customerTotalInclGst)
  assert.equal(Math.round(q.recommendedExGst + q.gst), q.customerTotalInclGst)
  const one = effortQuote(DEFAULT_EFFORT_RATES, { lines: [{ service: 'house_wash', quantity: 70 }] })
  assert.equal(one.packageDiscountRate, 0)
  assert.equal(one.customerTotalInclGst, one.listTotalInclGst)
})

test('unknown services are reported, not priced, and business overrides replace defaults', () => {
  const q = effortQuote(DEFAULT_EFFORT_RATES, { lines: [{ service: 'solar', quantity: 10 }, { service: 'deck', quantity: 20 }] })
  assert.deepEqual(q.unpriced, ['solar'])
  const rates = effortRates({ duet_effort_rates: { house_wash: { rate: 10, junk: 'x' }, bogus: { rate: 1 } } })
  assert.equal(rates.house_wash.rate, 10)
  assert.equal(rates.house_wash.setup, DEFAULT_EFFORT_RATES.house_wash.setup)
  assert.equal(rates.bogus, undefined)
})


test('effort prices preserve dimensions, fence faces and difficult access',()=>{
 assert.equal(effortLine(DEFAULT_EFFORT_RATES,{service:'house_wash',quantity:20,unit:'count'}),null,'a perimeter rate cannot price a count')
 const one=effortLine(DEFAULT_EFFORT_RATES,{service:'fence',quantity:50,unit:'m',sides:1}).priceInclGst
 const both=effortLine(DEFAULT_EFFORT_RATES,{service:'fence',quantity:50,unit:'m',sides:2}).priceInclGst
 const hard=effortLine(DEFAULT_EFFORT_RATES,{service:'fence',quantity:50,unit:'m',sides:2,access:'hard'}).priceInclGst
 assert.equal(one,200);assert.equal(both,400);assert.equal(hard,460)
})

test('margin floor flags only quotes more than the leeway under the target', async () => {
  const { belowMarginFloor, MARGIN_LEEWAY } = await import('./quoteEngine.js')
  assert.equal(MARGIN_LEEWAY, 0.05)
  assert.equal(belowMarginFloor(0.37, 0.40), false)
  assert.equal(belowMarginFloor(0.35, 0.40), false)
  assert.equal(belowMarginFloor(0.34, 0.40), true)
  assert.equal(belowMarginFloor(null, 0.40), false)
})

test('a customer-reported window count is priced through the count-to-metres conversion', () => {
  const byCount = effortLine(DEFAULT_EFFORT_RATES, { service: 'windows', quantity: 14, unit: 'count' })
  const byWall = effortLine(DEFAULT_EFFORT_RATES, { service: 'windows', quantity: 56, unit: 'm' })
  assert.equal(byCount.priceInclGst, byWall.priceInclGst)
  assert.equal(effortLine(DEFAULT_EFFORT_RATES, { service: 'house_wash', quantity: 14, unit: 'count' }), null)
})
