import test from 'node:test'
import assert from 'node:assert/strict'
import { quoteFacts, addOnPrices, quotedServices, createQuoteAnswerer } from './quoteAnswers.js'
import { DEFAULT_EFFORT_RATES } from './effortPricing.js'
import { classifyLine } from './serviceTaxonomy.js'

const job = { uuid: 'j1', generated_job_id: 622, status: 'Quote', job_address: '12 Example Street\nMt Eden, Auckland 1024', total_invoice_amount: '680' }
const materials = [
  { name: 'House wash', quantity: '1', price: '400', active: '1' },
  { name: 'Roof treatment', quantity: '1', price: '191.30', active: '1' },
  { name: 'Old line', quantity: '1', price: '999', active: '0' },
]

test('quoteFacts: lines incl. GST from ex-tax prices, inactive lines dropped, total from the job', () => {
  const f = quoteFacts(job, materials)
  assert.equal(f.job_number, 622)
  assert.equal(f.property_address, '12 Example Street Mt Eden, Auckland 1024')
  assert.deepEqual(f.quoted_lines.map((l) => [l.item, l.price_incl_gst]), [['House wash', 460], ['Roof treatment', 220]])
  assert.equal(f.quote_total_incl_gst, 680)
  assert.deepEqual(quotedServices(f.quoted_lines, classifyLine), ['house_wash', 'roof_treatment'])
})

test('addOnPrices: only services not on the quote, only where the property is measured', () => {
  const assessment = { attributes: { perimeter_m: { value: 50, status: 'measured', uncertainty: { pct: 5 } }, storeys: { value: 2, status: 'measured', reliableFor: ['house_wash', 'gutter'] } } }
  const p = addOnPrices({ assessment, rates: DEFAULT_EFFORT_RATES, quoted: ['house_wash', 'roof_treatment'] })
  assert.ok(p.gutter?.price_incl_gst > 0 && p.spider?.price_incl_gst > 0 && p.windows?.price_incl_gst > 0, 'gutter, spider and windows priced from the perimeter and storeys')
  assert.equal(p.house_wash, undefined, 'already on the quote')
  assert.equal(p.driveway, undefined, 'no driveway measurement')
  assert.deepEqual(addOnPrices({ assessment: null, rates: DEFAULT_EFFORT_RATES }), {}, 'unmeasured property: nothing')
})

test('answer: facts go to compose; off when paid composing is off', async () => {
  let seen = null
  const ai = { enabled: (c) => c === 'compose', compose: async (input) => { seen = input; return { subject: 'Re: quote', body: 'Hi Marissa, the $680 does not include gutters. Gutter clearing would be $160 on top.', needsHuman: false, model: 'test' } } }
  const cache = { key: ({ address }) => 'addr:' + address, latest: async () => ({ attributes: { perimeter_m: { value: 50, status: 'measured' }, storeys: { value: 1, status: 'measured' } } }) }
  const db = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { pricing_config: {} }, error: null }) }) }) }) }
  const a = createQuoteAnswerer({ ai, readList: async () => materials, db, cache, classifyLine })
  const r = await a.answer('biz', { job, email: { subject: 'Re: quote', text: 'Does the $680 include the gutters?' }, firstName: 'Marissa', senderName: 'Elliot' })
  assert.equal(r.needsHuman, false)
  assert.equal(seen.kind, 'quote_question'); assert.equal(seen.facts.quote_total_incl_gst, 680)
  assert.ok(seen.facts.add_on_prices_incl_gst.some((x) => x.service === 'Gutter clearing'), 'gutter add-on price offered as a fact')
  assert.match(seen.instructions, /needs_human/)
  const off = createQuoteAnswerer({ ai: { enabled: () => false }, readList: async () => [], db: null, cache: null, classifyLine })
  assert.equal(await off.answer('biz', { job, email: {}, firstName: 'x', senderName: 'E' }), null)
})

import { estimateFromQuote } from './quoteAnswers.js'
import { createCorrections, excerptChange } from './corrections.js'
import { KNOWLEDGE_BLOCK, knowledgeFacts } from './novaKnowledge.js'

test('estimateFromQuote: an unmeasured property is sized from the house-wash line, single storey assumed, and add-ons priced from that', () => {
  const lines = [{ item: 'House wash', price_incl_gst: 460 }, { item: 'Roof treatment', price_incl_gst: 220 }]
  const est = estimateFromQuote({ lines, rates: DEFAULT_EFFORT_RATES, storeys: 1, classifyLine })
  assert.ok(est && est.attributes.perimeter_m.value > 20, 'perimeter worked back from $460')
  assert.match(est.basis, /worked back from the house-wash price \(after the 10% package discount\), 1 storey assumed/)
  const p = addOnPrices({ assessment: est, rates: DEFAULT_EFFORT_RATES, quoted: ['house_wash', 'roof_treatment'] })
  assert.ok(p.gutter.price_incl_gst >= 130, 'gutter clearing priced from the estimated perimeter')
  assert.equal(estimateFromQuote({ lines: [{ item: 'Gutter clean', price_incl_gst: 190 }], rates: DEFAULT_EFFORT_RATES, storeys: 1, classifyLine }), null, 'no house wash on the quote: nothing to work from')
})

test('facts for an unmeasured property carry estimated add-ons, the scope rules and the terms', async () => {
  let seen = null
  const ai = { enabled: () => true, compose: async (input) => { seen = input; return { subject: 's', body: 'ok', needsHuman: false } } }
  const a = createQuoteAnswerer({ ai, readList: async () => materials, db: null, cache: { key: () => 'k', latest: async () => null }, classifyLine })
  const r = await a.answer('biz', { job, email: { subject: 's', text: 'Does that include the gutters?' }, firstName: 'M', senderName: 'Elliot' })
  assert.equal(r.estimated, true)
  assert.match(seen.facts.add_on_pricing_basis, /^estimated/)
  assert.ok(seen.facts.add_on_prices_incl_gst.some((x) => x.service === 'Gutter clearing' && x.estimated))
  assert.match(seen.facts.service_scope.house_wash, /OUTSIDE face of the guttering/)
  assert.ok(seen.facts.terms.length >= 10)
})

test('knowledge: the guide and terms are in every prompt; corrections become lessons', async () => {
  assert.match(KNOWLEDGE_BLOCK, /Gutter cleaning: Manual removal/); assert.match(KNOWLEDGE_BLOCK, /10% cancellation fee/)
  assert.ok(knowledgeFacts(['gutter']).service_scope.gutter)
  assert.deepEqual(excerptChange('Hi Jo,\n\nGutters are $150.\n\nCheers', 'Hi Jo,\n\nGutters are $190.\n\nCheers'), { was: 'Hi Jo, Gutters are $150. Cheers', now: 'Hi Jo, Gutters are $190. Cheers' })
  const rows = [{ kind: 'email_draft', title: 'Answer to #622 Marissa', status: 'edited', payload: { bodyText: 'Gutters are $150.' }, edited_payload: { bodyText: 'Gutters are $190.' }, decision_note: 'Gutter clearing is never under $190 for a two storey', decided_at: '2026-12-16T01:00:00Z' }]
  const learned = [{ title: 'Answer to #700 Sam', before_text: 'House wash includes gutters inside', after_text: 'Outside of the gutters only', why: 'Gutter inside is a separate service', why_source: 'inferred', rule: 'A house wash never includes inside the gutters', created_at: '2026-12-21T00:00:00Z', source_ref: 'x' }]
  const db = { from: (t) => { const q = { select: () => q, eq: () => q, in: () => q, not: () => q, order: () => q, limit: () => Promise.resolve({ data: t === 'ai_lessons' ? learned : rows, error: null }) }; return q } }
  const all = await createCorrections({ db }).lessons('biz')
  assert.equal(all.length, 2); assert.equal(all[0].rule, 'A house wash never includes inside the gutters'); assert.equal(all[0].why_from, 'inferred by Radar')
  const l = all.slice(1)
  assert.equal(l.length, 1); assert.equal(l[0].what, 'edited'); assert.match(l[0].note, /never under \$190/); assert.match(l[0].now, /\$190/)
})

import { sizeFromDescription } from './quoteAnswers.js'
test('estimates read Duet\'s measurements back off the job description and gross up discounted lines', () => {
  assert.deepEqual(sizeFromDescription('Two-storey house on the corner. Roof outline measured in Google Earth: about 156 m2, perimeter about 50 m (no LINZ outline yet).'), { perimeter: 50, storeys: 2 })
  assert.equal(sizeFromDescription('Quote Q-715BC8\nHouse Wash: 1'), null)
  const est = estimateFromQuote({ lines: [{ item: 'House Wash (two storey)', price_incl_gst: 423 }, { item: 'Exterior Window Clean', price_incl_gst: 180 }], rates: DEFAULT_EFFORT_RATES, storeys: 1, classifyLine, description: 'Two-storey house, perimeter about 50 m' })
  assert.equal(est.attributes.perimeter_m.value, 50); assert.equal(est.attributes.storeys.value, 2); assert.match(est.basis, /as recorded on the job/)
  const spider = addOnPrices({ assessment: est, rates: DEFAULT_EFFORT_RATES, quoted: ['house_wash', 'windows'] }).spider
  assert.equal(spider.price_incl_gst, 138, 'Oliver\'s spider treatment: $90 + $0.8 × 50 m × 1.2')
  const inv = estimateFromQuote({ lines: [{ item: 'House Wash', price_incl_gst: 423 }, { item: 'Exterior Window Clean', price_incl_gst: 180 }], rates: DEFAULT_EFFORT_RATES, storeys: 2, classifyLine })
  assert.match(inv.basis, /after the 10% package discount/)
})

test('an add-on question on an unmeasured property is measured now, not handed to a person (#701)', async () => {
  let seen = null, measuredFor = null
  const ai = { enabled: () => true, compose: async (input) => { seen = input; return { subject: 's', body: 'ok', needsHuman: false } } }
  const assessor = { run: async (q) => { measuredFor = q; return { propertyMatch: { ambiguous: false }, attributes: { perimeter_m: { value: 53, status: 'measured' }, footprint_m2: { value: 150, status: 'measured' }, roof_footprint_m2: { value: 150, status: 'measured' }, storeys: { value: 1, status: 'estimated' } } } } }
  const a = createQuoteAnswerer({ ai, readList: async () => materials, db: null, cache: { key: () => 'k', latest: async () => null }, classifyLine, assessor })
  await a.answer('biz', { job: { ...job, lat: '-36.698', lng: '174.735' }, email: { subject: 's', text: 'How much to add a gutter clean?' }, firstName: 'M', senderName: 'Elliot' })
  assert.equal(measuredFor.address, job.job_address.replace(/\s+/g, ' ').trim())
  assert.deepEqual(measuredFor.hint, { lat: -36.698, lng: 174.735 })
  const gutter = seen.facts.add_on_prices_incl_gst.find((x) => /gutter/i.test(x.service))
  assert.ok(gutter && gutter.price_incl_gst > 0, 'add-on priced from the fresh measurement')
  assert.doesNotMatch(String(seen.facts.add_on_pricing_basis || ''), /worked back from the house-wash price/)
})
