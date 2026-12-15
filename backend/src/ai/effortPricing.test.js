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

test('defaults land near the owner-corrected prices of 15 Dec 2026', () => {
  const near = (got, lo, hi) => assert.ok(got >= lo && got <= hi, `${got} not within ${lo}-${hi}`)
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'house_wash', quantity: 89.9, storeys: 2 }).priceInclGst, 640, 710)
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'roof_treatment', quantity: 380 }).priceInclGst, 400, 500)
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'windows', quantity: 89.9, storeys: 2 }).priceInclGst, 220, 280)
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'house_wash', quantity: 73.9 }).priceInclGst, 390, 460)
  near(effortLine(DEFAULT_EFFORT_RATES, { service: 'gutter', quantity: 73.9 }).priceInclGst, 150, 190)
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
 assert.equal(effortLine(DEFAULT_EFFORT_RATES,{service:'windows',quantity:20,unit:'count'}),null,'a perimeter rate cannot price panes')
 const one=effortLine(DEFAULT_EFFORT_RATES,{service:'fence',quantity:50,unit:'m',sides:1}).priceInclGst
 const both=effortLine(DEFAULT_EFFORT_RATES,{service:'fence',quantity:50,unit:'m',sides:2}).priceInclGst
 const hard=effortLine(DEFAULT_EFFORT_RATES,{service:'fence',quantity:50,unit:'m',sides:2,access:'hard'}).priceInclGst
 assert.equal(one,200);assert.equal(both,400);assert.equal(hard,460)
})
