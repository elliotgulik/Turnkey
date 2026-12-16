import test from 'node:test'
import assert from 'node:assert/strict'
import { planQuoteChange, applyQuoteChange, freeTimes, packageDiscount } from './quoteChanges.js'
import { classifyLine } from './serviceTaxonomy.js'
import { createQuoteAnswerer } from './quoteAnswers.js'

const JOB = 'f6d9f887-9f40-564e-8edd-8466c7c5995c'
// Quote #683 as it stands: two services with the 10% offer already in each line (ex GST in `price`).
const materials = [
  { uuid: 'm-hw', name: 'House Wash (two storey)', quantity: '1', price: (423 / 1.15).toFixed(6), active: 1, tax_rate_uuid: 'tax-15' },
  { uuid: 'm-win', name: 'Exterior Window Clean', quantity: '1', price: (180 / 1.15).toFixed(6), active: 1, tax_rate_uuid: 'tax-15' },
]
const addOns = { spider: { service: 'Spider treatment', price_incl_gst: 138, estimated: false } }

test('adding a third service: lines grossed up from 10% and re-discounted at 15%, new line at 15% off', () => {
  const plan = planQuoteChange({ materials, add: ['spider'], addOns, classifyLine })
  assert.equal(packageDiscount(3), 0.15)
  assert.deepEqual(plan.updates.map((u) => [u.uuid, u.from, u.to]), [['m-hw', 423, 399.5], ['m-win', 180, 170]])
  assert.deepEqual(plan.adds.map((a) => [a.name, a.priceInclGst]), [['Spider treatment', 117.3]])
  assert.equal(plan.total, 686.8); assert.equal(plan.totalBefore, 603)
  assert.match(plan.summary, /\+ Spider treatment \$117\.30; 2 lines re-priced for the 15% offer; new total \$686\.80 incl\. GST \(was \$603\.00\)/)
  assert.equal(planQuoteChange({ materials, add: ['house_wash'], addOns, classifyLine }), null, 'already quoted: no change')
  assert.equal(planQuoteChange({ materials, add: ['roof_treatment'], addOns, classifyLine }), null, 'no price for it: no change')
})

test('applying an approved plan re-prices, adds the line once, and notes it on the job', async () => {
  const plan = planQuoteChange({ materials, add: ['spider'], addOns, classifyLine })
  const calls = []
  let rows = materials.slice()
  const request = async (path, opts = {}) => {
    calls.push({ path, opts })
    if (path.startsWith('/jobmaterial.json?')) return { data: rows }
    if (path === '/jobmaterial.json' && opts.method === 'POST') { rows = [...rows, { uuid: 'm-new', name: opts.body.name, active: 1 }]; return { data: {} } }
    return { data: {} }
  }
  const r = await applyQuoteChange({ request, jobUuid: JOB, plan })
  assert.deepEqual(r, { updated: 2, added: 1, skipped: 0 })
  const hw = calls.find((c) => c.path === '/jobmaterial/m-hw.json').opts.body
  assert.deepEqual(hw, { price: (399.5 / 1.15).toFixed(6), displayed_amount: '399.50', displayed_amount_is_tax_inclusive: '1' })
  const added = calls.find((c) => c.path === '/jobmaterial.json' && c.opts.method === 'POST').opts.body
  assert.equal(added.job_uuid, JOB); assert.equal(added.tax_rate_uuid, 'tax-15'); assert.equal(added.displayed_amount, '117.30')
  assert.match(calls.find((c) => c.path === '/note.json').opts.body.note, /Quote updated after approval/)
  const again = await applyQuoteChange({ request, jobUuid: JOB, plan })
  assert.equal(again.added, 0, 'a retry does not add the line twice')
})

test('free days: from the slot finder, one per day, before the date asked for', async () => {
  const slot = (date, h) => ({ date, startUtc: `${date}T${String(h).padStart(2, '0')}:00:00Z`, label: `${date} ${h}:00` })
  const slots = { find: async (p) => { assert.equal(p.job.elapsedMin, 300); return { slots: [slot('2026-12-22', 20), slot('2026-12-18', 21), slot('2026-12-18', 23), slot('2026-12-28', 20), slot('2026-12-21', 20)] } } }
  const t = await freeTimes({ slots, businessId: 'b', job: { lat: -36.8, lng: 174.6 }, services: ['house_wash'], totalInclGst: 686.8, beforeDay: '2026-12-24' })
  assert.deepEqual(t.map((x) => x.date), ['2026-12-18', '2026-12-21', '2026-12-22'])
  assert.deepEqual(await freeTimes({ slots: null, businessId: 'b', job: {} }), [])
})

test('answerer: a request to add a priced service and reissue becomes a planned change plus offered days', async () => {
  let composed = null
  const ai = {
    enabled: () => true,
    readQuoteChange: async (p) => { assert.ok(p.available.some((a) => a.key === 'spider' && a.price === 138)); return { add: ['spider'], remove: [], reissue: true, asksAvailability: true, beforeDay: '2026-12-24' } },
    compose: async (input) => { composed = input; return { subject: 'Re: quote', body: 'Hi Oliver, done: $686.80 all up.', needsHuman: false } },
  }
  const job = { uuid: JOB, generated_job_id: 683, status: 'Quote', job_address: '1 Kearns Drive, Hobsonville', total_invoice_amount: '603.00', job_description: 'Two-storey house, perimeter about 50 m', lat: '-36.8', lng: '174.66' }
  const slots = { find: async () => ({ slots: [{ date: '2026-12-18', startUtc: '2026-12-17T20:00:00Z', label: 'Fri 18 Dec, 9:00 am' }] }) }
  const a = createQuoteAnswerer({ ai, readList: async () => materials, db: null, cache: { key: () => 'k', latest: async () => null }, classifyLine, slots, now: () => Date.parse('2026-12-16T03:00:00Z') })
  const r = await a.answer('biz', { job, email: { subject: 'Re: quote', text: 'Sounds good, please reissue with the spider treatment. Availability before Christmas?' }, firstName: 'Oliver', senderName: 'Anton' })
  assert.equal(r.quoteChange.total, 686.8)
  assert.deepEqual(r.freeTimes.map((t) => t.label), ['Fri 18 Dec, 9:00 am'])
  assert.equal(composed.facts.quote_change.new_total_incl_gst, 686.8)
  assert.deepEqual(composed.facts.free_times, ['Fri 18 Dec, 9:00 am'])
  assert.match(composed.instructions, /updated quote is attached/)
})
