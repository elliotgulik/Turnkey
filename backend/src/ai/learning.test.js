import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linePriceChanges, priceFactors, adjustRates, payloadText, createLearning } from './learning.js'

test('price changes per service between Radar\'s quote and the owner\'s edit', () => {
  const before = { quote: { lines: [{ service: 'house_wash', priceInclGst: 400 }, { service: 'gutter', priceInclGst: 190 }] } }
  const after = { quote: { lines: [{ service: 'house_wash', priceInclGst: 450 }, { service: 'gutter', priceInclGst: 191 }] } }
  assert.deepEqual(linePriceChanges(before, after), [{ service: 'house_wash', from: 400, to: 450, ratio: 1.13 }])
  assert.match(payloadText(before), /house_wash: \$400/)
})

test('price factors need three corrections and stay within ±15%', () => {
  const l = (service, ratio) => ({ kind: 'quote', service, ratio })
  assert.deepEqual(priceFactors([l('house_wash', 1.2), l('house_wash', 1.1)]), {})
  const f = priceFactors([l('house_wash', 1.3), l('house_wash', 1.25), l('house_wash', 1.4), l('gutter', 1.01), l('gutter', 0.99), l('gutter', 1)])
  assert.deepEqual(f, { house_wash: { factor: 1.15, corrections: 3 } })
  const r = adjustRates({ house_wash: { setup: 100, rate: 2, min: 300, unit: 'm' } }, f)
  assert.deepEqual(r.house_wash, { setup: 115, rate: 2.3, min: 345, unit: 'm', learnedFactor: 1.15 })
})

function fakeDb(tables) {
  const saved = []
  return {
    saved,
    from(t) {
      const q = { select: () => q, eq: () => q, in: () => q, gte: () => q, not: () => q, order: () => q,
        limit: () => Promise.resolve({ data: tables[t] || [], error: null }),
        then: (res) => res({ data: tables[t] || [], error: null }),
        upsert: (row) => { saved.push(row); return Promise.resolve({ error: null }) } }
      return q
    },
  }
}

test('an edited approval becomes a lesson: owner note first, rule from Claude', async () => {
  const db = fakeDb({ ai_approval_items: [
    { id: 'a1', kind: 'email_draft', title: 'Answer to Sam', status: 'edited', payload: { approvalKind: 'email_draft', bodyText: 'House wash includes gutters.', customerText: 'Does it include gutters?' }, edited_payload: { bodyText: 'House wash covers the outside of the gutters only.' }, decision_note: 'inside gutters is a separate service' },
    { id: 'a2', kind: 'email_draft', title: 'Unchanged', status: 'executed', payload: { bodyText: 'Same' }, edited_payload: null },
    { id: 'a3', kind: 'quote', title: 'Quote ready', status: 'rejected', payload: { approvalKind: 'quote', quote: { lines: [{ service: 'roof_treatment', priceInclGst: 900 }] } } },
  ], ai_lessons: [] })
  const ai = { enabled: () => true, explainCorrection: async ({ before }) => ({ why: `inferred about ${before.slice(0, 10)}`, rule: 'Quote roof treatments near $350', clear: true }) }
  const r = await createLearning({ db, ai, now: () => Date.parse('2026-12-21T00:00:00Z') }).sweep('biz')
  assert.equal(r.approvals, 2)
  const [edit, reject] = db.saved
  assert.equal(edit.why, 'inside gutters is a separate service'); assert.equal(edit.why_source, 'owner'); assert.equal(edit.kind, 'reply'); assert.equal(edit.rule, 'Quote roof treatments near $350')
  assert.equal(reject.why_source, 'inferred'); assert.equal(reject.kind, 'quote'); assert.match(reject.after_text, /rejected/)
})

test('without paid AI the reason is recorded as unknown, never made up', async () => {
  const db = fakeDb({ ai_approval_items: [{ id: 'a1', kind: 'email_draft', title: 'X', status: 'rejected', payload: { bodyText: 'Hi' } }], ai_lessons: [] })
  await createLearning({ db, ai: null }).sweep('biz')
  assert.equal(db.saved[0].why, null); assert.equal(db.saved[0].why_source, 'unknown')
})

test('a person\'s follow-up after Radar is a lesson unless the customer wrote in between', async () => {
  const db = fakeDb({ ai_approval_items: [], ai_lessons: [] })
  const job = { uuid: 'j1', number: '700', customer: 'Sam' }
  const items = [
    { id: 'sm8e:1', at: '2026-12-20T01:00:00Z', direction: 'outbound', actor: 'Radar', job, text: 'We can come Tuesday 9am.' },
    { id: 'sm8e:2', at: '2026-12-20T02:00:00Z', direction: 'outbound', actor: 'Nova (ServiceM8)', job, text: 'Sorry, small correction: 10am starts.' },
    { id: 'sm8e:3', at: '2026-12-20T03:00:00Z', direction: 'outbound', actor: 'Radar', job: { ...job, uuid: 'j2' }, text: 'Quote attached.' },
    { id: 'sm8e:4', at: '2026-12-20T04:00:00Z', direction: 'inbound', actor: 'Kim', job: { ...job, uuid: 'j2' }, text: 'Can you do Friday?' },
    { id: 'sm8e:5', at: '2026-12-20T05:00:00Z', direction: 'outbound', actor: 'Nova (ServiceM8)', job: { ...job, uuid: 'j2' }, text: 'Friday works.' },
  ]
  const ai = { enabled: () => true, explainCorrection: async () => ({ why: 'Jobs start at 10am', rule: 'Offer 10am starts', clear: true }) }
  const r = await createLearning({ db, ai }).sweep('biz', { feed: async () => ({ items }) })
  assert.equal(r.followUps, 1); assert.equal(db.saved[0].source_ref, 'sm8e:2'); assert.equal(db.saved[0].rule, 'Offer 10am starts')
})

test('a ServiceM8 line at the package-discounted price is not a price correction', async () => {
  const db = fakeDb({ ai_approval_items: [], ai_lessons: [], ai_journeys: [{ id: 'j', data: { handoff: { quote: { url: 'https://go.servicem8.com/OpenJob/0123abcd-0000-4000-8000-000000000001' } }, quote: { packageDiscountRate: 0.1, lines: [{ service: 'gutter', priceInclGst: 235 }, { service: 'fence', priceInclGst: 150 }] } } }] })
  const readList = async () => [{ name: 'Gutter clean', price: 211.5 / 1.15, quantity: 1 }, { name: 'Fence wash', price: 200 / 1.15, quantity: 1 }]
  const r = await createLearning({ db, readList, classifyLine: (n) => (/gutter/i.test(n) ? 'gutter' : 'fence') }).sweep('biz')
  assert.equal(r.prices, 1); assert.equal(db.saved[0].service, 'fence')
})
