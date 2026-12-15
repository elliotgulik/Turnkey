import test from 'node:test'
import assert from 'node:assert/strict'
import { createQuoteWorkflow } from './quoteWorkflow.js'
import { createPropertyCache, propertyKey, evidenceHash } from './propertyCache.js'
import { createAssessor } from './propertyAssessment.js'
import { createTracedFetch, createTrace, createLimiter, createRateLimiter } from './concurrency.js'
import { createArcgisOutlines, createOverpassOutlines, createNominatimGeocoder } from './outlineProviders.js'
import { runContext } from './quoteWorkflow.js'

// ---------- a small query-builder fake for the tables the workflow touches ----------
function fakeDb(tables = {}) {
  let seq = 0
  function q(table) {
    const f = { filters: [], op: null, order: null, limit: null, single: false }
    const api = {
      select() { return api }, maybeSingle() { f.single = true; return api }, single() { f.single = true; return api },
      eq(k, v) { f.filters.push((r) => String(get(r, k)) === String(v)); return api }, neq(k, v) { f.filters.push((r) => String(get(r, k)) !== String(v)); return api },
      in(k, vs) { f.filters.push((r) => vs.includes(get(r, k))); return api }, is(k, v) { f.filters.push((r) => (get(r, k) ?? null) === v); return api },
      not(k, op, v) { const vals = String(v).replace(/[()"]/g, '').split(','); f.filters.push((r) => !vals.includes(String(get(r, k)))); return api },
      ilike(k, v) { f.filters.push((r) => String(get(r, k) || '').toLowerCase() === String(v).toLowerCase()); return api },
      order(k, o) { f.order = { k, asc: o?.ascending !== false }; return api }, limit(n) { f.limit = n; return api },
      insert(row) { f.op = ['insert', row]; return api }, update(patch) { f.op = ['update', patch]; return api },
      then(res, rej) { return Promise.resolve().then(run).then(res, rej) },
    }
    const get = (r, k) => k.includes('->') ? r.details?.[k.split('->')[1]] : r[k]
    function run() {
      const rows = tables[table] ||= []
      if (f.op?.[0] === 'insert') {
        const list = Array.isArray(f.op[1]) ? f.op[1] : [f.op[1]]
        const made = list.map((x) => ({ id: `${table}-${++seq}`, created_at: new Date(Date.now() - 60000 + seq * 1000).toISOString(), public_token: 'tok' + seq, ...x }))
        if (table === 'ai_quote_runs') { const liveDup = made.some((m) => rows.some((r) => r.job_id === m.job_id && r.business_id === m.business_id && ['running', 'needs_input'].includes(r.status))); if (liveDup) return { data: null, error: { code: '23505', message: 'duplicate live run' } } }
        rows.push(...made); return { data: f.single ? made[0] : made, error: null }
      }
      let matched = rows.filter((r) => f.filters.every((fn) => fn(r)))
      if (f.order) matched = matched.slice().sort((a, b) => (a[f.order.k] > b[f.order.k] ? 1 : -1) * (f.order.asc ? 1 : -1))
      if (f.limit) matched = matched.slice(0, f.limit)
      if (f.op?.[0] === 'update') { matched.forEach((r) => Object.assign(r, f.op[1])); return { data: f.single ? matched[0] : matched, error: null } }
      if (table === 'jobs' && f.single && matched[0]) { const j = matched[0]; return { data: { ...j, customer: (tables.customers || []).find((c) => c.id === j.customer_id) || null }, error: null } }
      return { data: f.single ? matched[0] || null : matched, error: null }
    }
    return api
  }
  return { from: q, tables }
}

const RECT = [[174.7, -36.8], [174.7002, -36.8], [174.7002, -36.8001], [174.7, -36.8001], [174.7, -36.8]]
const LAT = -36.80005, LNG = 174.7001

function fakeProviders({ outline = RECT, levels = null, geocodeHits = 1, latency = 0, fail = {} } = {}) {
  const calls = []
  const delay = (ms) => new Promise((r) => setTimeout(r, ms))
  const fetchImpl = async (url, opts) => {
    const u = String(url)
    calls.push(u.slice(0, 60))
    await delay(latency)
    const host = new URL(u).host
    if (fail[host]) return { ok: false, status: 502, text: async () => '# 502' }
    if (host === 'nominatim.openstreetmap.org') return { ok: true, status: 200, text: async () => JSON.stringify(Array.from({ length: geocodeHits }, () => ({ lat: LAT, lon: LNG, display_name: '1 Test Road, Suburb, Auckland', type: 'house', address: { house_number: '1', road: 'Test Road' } }))) }
    if (host === 'services.arcgis.com') return { ok: true, status: 200, text: async () => JSON.stringify({ type: 'FeatureCollection', features: outline ? [{ id: 1, properties: { building_id: 777, capture_source_from: '2024-02-01' }, geometry: { type: 'Polygon', coordinates: [outline] } }] : [] }) }
    if (host === 'overpass-api.de') return { ok: true, status: 200, text: async () => JSON.stringify({ elements: outline ? [{ type: 'way', id: 5, tags: { building: 'house', ...(levels ? { 'building:levels': String(levels) } : {}) }, geometry: outline.map(([lon, lat]) => ({ lon, lat })) }] : [] }) }
    throw new Error('unexpected ' + u)
  }
  return { fetchImpl, calls }
}

function harness(opts = {}) {
  const tables = {
    customers: [{ id: 'cust1', business_id: 'biz', name: 'Oliver Test', email: 'o@example.com', phone: '021', address: '1 Test Road, Suburb, Auckland' }],
    jobs: [{ id: 'job1', business_id: 'biz', customer_id: 'cust1', status: 'new', quote_id: null, details: { requestedServices: opts.services || [{ service_id: 'housewash' }], notes: 'Two storey house please', mapCenter: opts.pin ? { lat: LAT, lng: LNG } : undefined }, created_at: '2026-12-13T00:00:00Z' }],
    businesses: [{ id: 'biz', pricing_config: { costInputs: { gstRegistered: true } } }],
    quotes: [], ai_quote_runs: [], ai_property_assessments: [], ...(opts.tables || {}),
  }
  const db = fakeDb(tables)
  const prov = fakeProviders(opts.providers || {})
  const fetchImpl = createTracedFetch(prov.fetchImpl, () => runContext.getStore())
  const assess = createAssessor({ linz: { configured: () => false }, outlines: [createArcgisOutlines({ fetchImpl }), createOverpassOutlines({ fetchImpl })], geocoder: createNominatimGeocoder({ fetchImpl }) })
  const cache = createPropertyCache({ db })
  const builds = []
  const quote = { async build(p) { builds.push(p); if (opts.priceFails) return { ok: false, reason: 'no config' }; const lines = p.lines.map((l) => ({ ...l, label: l.service, priceInclGst: l.service === 'house_wash' ? 470 : 200 })); return { ok: true, fingerprint: 'fp:' + p.storeys, lines, customerTotalInclGst: lines.reduce((t, l) => t + l.priceInclGst, 0), recommendedExGst: 582.6, gst: 87.4, uncertaintyPct: 8, reliable: true, assumptions: [] } } }
  const creates = []
  const records = { async createQuote(p) { creates.push(p); if (opts.saveFailsOnce && creates.length === 1) throw new Error('db hiccup'); tables.quotes.push({ id: 'q' + creates.length, amount: p.quote.customerTotalInclGst, lines: p.quote.lines.length }); const j = tables.jobs.find((x) => x.id === p.existingJobId); j.quote_id = 'q' + creates.length; j.status = 'quoted'; j.details = { ...j.details, source: 'duet_ai' }; return { jobId: p.existingJobId, quoteId: 'q' + creates.length, publicUrl: 'https://turnkey/quote.html?t=tok' } } }
  const queued = []
  let polls = 0
  const handoff = {
    async queue(p) { queued.push(p); if (opts.sm8 === 'disconnected') return { queued: false, reason: 'servicem8_not_connected', status: 409, retry: false }; if (opts.sm8 === 'down') return { queued: false, reason: 'servicem8_unavailable', status: 503, retry: true }; return { queued: true, key: 'key:' + p.jobId } },
    async status() { polls++; if (opts.transferFails) return { state: 'failed', done: false, failed: true, url: null, message: 'ServiceM8 POST company request failed (400).' }; return polls >= (opts.pollsToDone ?? 2) ? { state: 'succeeded', done: true, failed: false, url: 'https://go.servicem8.com/OpenJob/f6d9f887-9f40-564e-8edd-8466c7c5995c', message: null } : { state: 'running', done: false, failed: false, url: null, message: null } },
  }
  const reads = []
  const readList = async (biz, path) => { reads.push(path); const last = tables.quotes.at(-1); if (path.startsWith('/job.json')) return [{ uuid: 'f6d9f887-9f40-564e-8edd-8466c7c5995c', status: 'Quote', total_invoice_amount: opts.remoteTotal ?? String(last?.amount ?? 0) }]; return Array.from({ length: last?.lines || 0 }, () => ({})) }
  const wf = createQuoteWorkflow({ db, assess, cache, quote, records, handoff, readList, pollMs: 1, pollMaxMs: 200, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) })
  return { wf, db, tables, prov, builds, creates, queued, reads, pollCount: () => polls }
}

test('cold run: one call measures, prices, saves, transfers and verifies; progress is returned before completion', async () => {
  const h = harness({ providers: { levels: 2 } })
  const first = await h.wf.start({ businessId: 'biz', jobId: 'job1' })
  assert.equal(first.status, 'running', 'start answers before the stages finish')
  assert.ok(first.runId)
  const out = await h.wf.start({ businessId: 'biz', jobId: 'job1', wait: true })
  assert.equal(out.status, 'succeeded', out.error)
  assert.deepEqual(out.result, { quoteSaved: true, transferQueued: true, transferVerified: true, customerMessageSent: false })
  assert.deepEqual(out.completed, ['load', 'assess', 'price', 'save', 'transfer', 'verify'])
  assert.equal(out.assessment.reused, false)
  assert.equal(out.assessment.source, 'arcgis_linz_outlines', 'LINZ-mirror outline outranks OSM')
  assert.equal(out.assessment.storeys, 2, 'storeys from the OSM building:levels tag, labelled as such')
  assert.ok(out.assessment.perimeterM > 50 && out.assessment.perimeterM < 60)
  assert.equal(h.builds.length, 1); assert.equal(h.creates.length, 1); assert.equal(h.queued.length, 1)
  assert.equal(h.creates[0].existingJobId, 'job1', 'the lead job is quoted, never a second job')
  assert.equal(out.transfer.verified, true); assert.deepEqual(out.transfer.checks.problems, [])
  assert.equal(h.reads.length, 2, 'read-back: the job and its billing lines')
  // request accounting: geocoder + two outline providers, all concurrent
  assert.equal(out.timings.totalRequests, 3, JSON.stringify(out.timings.requests))
  assert.ok(out.timings.stages.assess.requests === 3)
  assert.equal(h.tables.ai_property_assessments.length, 1, 'assessment cached for the property')
  assert.equal(h.tables.ai_property_assessments[0].measurement_source, 'arcgis_linz_outlines')
  assert.equal(h.tables.ai_property_assessments[0].imagery_date, '2024-02-01')
  assert.ok(!JSON.stringify(h.tables.ai_property_assessments[0].quantities).includes('price'), 'no prices in the cache')
})

test('cached-property run: a suitable saved assessment is reused with zero external requests, and pricing still runs fresh', async () => {
  const h = harness({ providers: { levels: 2 } })
  await h.wf.start({ businessId: 'biz', jobId: 'job1', wait: true })
  // second lead, same property, different customer/job
  h.tables.jobs.push({ id: 'job2', business_id: 'biz', customer_id: 'cust1', status: 'new', quote_id: null, details: { requestedServices: [{ service_id: 'housewash' }] }, created_at: '2026-12-14T00:00:00Z' })
  const before = h.prov.calls.length
  const out = await h.wf.start({ businessId: 'biz', jobId: 'job2', wait: true })
  assert.equal(out.status, 'succeeded', out.error)
  assert.equal(out.assessment.reused, true)
  assert.equal(h.prov.calls.length, before, 'no provider requests on a cache hit')
  assert.equal(out.timings.totalRequests, 0)
  assert.equal(h.builds.length, 2, 'pricing engine ran again for the new quote')
  assert.equal(h.builds[1].storeys, 2)
  // scope the cache does not cover forces a measurement
  h.tables.jobs.push({ id: 'job3', business_id: 'biz', customer_id: 'cust1', status: 'new', quote_id: null, details: { requestedServices: [{ service_id: 'driveway' }] }, created_at: '2026-12-15T00:00:00Z' })
  const miss = await h.wf.start({ businessId: 'biz', jobId: 'job3', inputs: { estimate: false }, wait: true })
  assert.equal(miss.status, 'needs_input', 'driveway has no measured quantity: asks when estimating is off')
  assert.ok(h.prov.calls.length > before, 'a cache miss measures again')
})

test('needs_input: unknown storeys stops with one assessment pass of views; resume applies the answer without re-measuring', async () => {
  const h = harness()
  const out = await h.wf.start({ businessId: 'biz', jobId: 'job1', inputs: { estimate: false }, wait: true })
  assert.equal(out.status, 'needs_input')
  assert.equal(out.needs.items[0].attribute, 'storeys')
  assert.equal(out.needs.assessmentPass.length, 5, 'top-down plus four elevations in one pass')
  assert.match(out.needs.assessmentPass[1].url, /earth\.google\.com\/web\/@-36\.80/)
  assert.equal(h.builds.length, 0, 'nothing priced before the storeys are known')
  const requestsBefore = h.prov.calls.length
  const done = await h.wf.resume({ businessId: 'biz', runId: out.runId, inputs: { storeys: 2, storeys_source: 'visual_check', verified_by: 'elliot' }, wait: true })
  assert.equal(done.status, 'succeeded', done.error)
  assert.equal(h.prov.calls.length, requestsBefore, 'resume used the saved partial assessment: no second measurement pass')
  assert.equal(done.assessment.storeys, 2)
  assert.equal(h.builds[0].storeys, 2)
  const cached = h.tables.ai_property_assessments[0]
  assert.ok(cached.verified_at, 'a visual check records a verification date')
  assert.equal(cached.attributes.storeys.source, 'google_earth_visual')
  assert.equal(done.attempts, 2)
})

test('retry after a failed save resumes from the checkpoint: one assessment, one quote, one transfer', async () => {
  const h = harness({ providers: { levels: 1 }, saveFailsOnce: true })
  const failed = await h.wf.start({ businessId: 'biz', jobId: 'job1', wait: true })
  assert.equal(failed.status, 'failed'); assert.equal(failed.stage, 'save'); assert.match(failed.error, /db hiccup/)
  assert.deepEqual(failed.completed, ['load', 'assess', 'price'])
  assert.equal(failed.result.quoteSaved, false)
  const calls = h.prov.calls.length
  const retry = await h.wf.start({ businessId: 'biz', jobId: 'job1', wait: true })
  assert.equal(retry.runId, failed.runId, 'the same run resumes')
  assert.equal(retry.status, 'succeeded', retry.error)
  assert.equal(h.prov.calls.length, calls, 'no re-measurement on retry')
  assert.equal(h.builds.length, 1, 'price checkpoint reused')
  assert.equal(h.creates.length, 2, 'one failed attempt, one success')
  assert.equal(h.tables.quotes.length, 1, 'exactly one quote row')
  assert.equal(h.queued.length, 1)
  // a later run for the same job never creates a second quote
  const again = await h.wf.start({ businessId: 'biz', jobId: 'job1', fresh: true, wait: true })
  assert.equal(again.status, 'succeeded', again.error)
  assert.equal(h.tables.quotes.length, 1, 'existing Duet quote reused, not duplicated')
  assert.equal(h.creates.length, 2)
})

test('partial failures are reported as what they are: queued is not verified, disconnected is not transferred', async () => {
  const down = harness({ providers: { levels: 1 }, sm8: 'down' })
  const d = await down.wf.start({ businessId: 'biz', jobId: 'job1', wait: true })
  assert.equal(d.status, 'failed'); assert.equal(d.stage, 'transfer')
  assert.deepEqual(d.result, { quoteSaved: true, transferQueued: false, transferVerified: false, customerMessageSent: false })

  const off = harness({ providers: { levels: 1 }, sm8: 'disconnected' })
  const o = await off.wf.start({ businessId: 'biz', jobId: 'job1', wait: true })
  assert.equal(o.status, 'succeeded')
  assert.equal(o.result.quoteSaved, true); assert.equal(o.result.transferQueued, false); assert.equal(o.result.transferSkipped, 'servicem8_not_connected')

  const worker = harness({ providers: { levels: 1 }, transferFails: true })
  const w = await worker.wf.start({ businessId: 'biz', jobId: 'job1', wait: true })
  assert.equal(w.status, 'failed'); assert.equal(w.stage, 'verify'); assert.match(w.error, /company request failed/)
  assert.equal(w.result.transferQueued, true); assert.equal(w.result.transferVerified, false)

  const mismatch = harness({ providers: { levels: 1 }, remoteTotal: '600.00' })
  const m = await mismatch.wf.start({ businessId: 'biz', jobId: 'job1', wait: true })
  assert.equal(m.status, 'failed'); assert.match(m.error, /total 600 != 470/)
  assert.equal(m.transfer.verified, false)
})

test('default accuracy mode quotes windows as an estimate from wall length (owner decision 15 Dec 2026) and takes a count when given', async () => {
  const h = harness({ providers: { levels: 2 }, services: [{ service_id: 'housewash' }, { name: 'Exterior Window Clean' }] })
  const out = await h.wf.start({ businessId: 'biz', jobId: 'job1', wait: true })
  assert.equal(out.status, 'succeeded', out.error)
  const win = h.builds[0].lines.find((l) => l.service === 'windows')
  assert.equal(win.status, 'estimated')
  assert.equal(win.unit, 'm')
  assert.ok(win.quantity > 0, 'window line priced from the measured wall length')
  const counted = await h.wf.start({ businessId: 'biz', jobId: 'job1', inputs: { windows_count: 18 }, wait: true })
  assert.equal(counted.status, 'succeeded', counted.error)
  assert.equal(h.builds.at(-1).lines.find((l) => l.service === 'windows').quantity, 18)
})

test('explicit rough-estimate mode labels guesses and never caches them as measurements', async () => {
  const h = harness({ services: [{ service_id: 'housewash' }, { name: 'Exterior Window Clean' }] })
  const out = await h.wf.start({ businessId: 'biz', jobId: 'job1', inputs:{estimate:true}, wait: true })
  assert.equal(out.status, 'succeeded', out.error)
  assert.equal(out.assessment.storeys, 2, 'storeys read from the enquiry text')
  assert.equal(h.builds[0].lines.find((l) => l.service === 'windows').quantity, 20)
  assert.equal(h.builds[0].lines.find((l) => l.service === 'windows').status, 'estimated')
  assert.match(h.creates[0].facts.special_instructions, /^ROUGH ESTIMATE: .*confirmed on the day/)
  assert.ok(h.creates[0].quote.assumptions.some((a) => /ROUGH ESTIMATE/.test(a)))
  assert.equal(h.tables.ai_property_assessments.length, 0, 'guesses are never cached as measurements')
})

test('a missing or unusable address is never estimated: the run stops with a drafted message asking the customer, and resumes on their answer', async () => {
  const h = harness({ providers: { levels: 1 } })
  h.tables.customers[0].address = 'Drury'
  const out = await h.wf.start({ businessId: 'biz', jobId: 'job1', wait: true })
  assert.equal(out.status, 'needs_input')
  assert.equal(out.needs.items[0].attribute, 'address'); assert.equal(out.needs.items[0].ask, 'customer')
  assert.match(out.needs.customerMessage, /^Hi Oliver, Elliot from Nova Exterior/)
  assert.equal(h.builds.length, 0, 'nothing priced without an address')
  assert.equal(h.prov.calls.length, 0, 'no provider calls for a suburb-only address')
  const done = await h.wf.resume({ businessId: 'biz', runId: out.runId, inputs: { address: '1 Test Road, Suburb, Auckland' }, wait: true })
  assert.equal(done.status, 'succeeded', done.error)
  assert.ok(h.prov.calls.length > 0, 'the new address was measured')
})

test('provider failure degrades to the next outline source; a dead geocoder with a lead pin still measures', async () => {
  const h = harness({ providers: { levels: 2, fail: { 'services.arcgis.com': true } } })
  const out = await h.wf.start({ businessId: 'biz', jobId: 'job1', wait: true })
  assert.equal(out.status, 'succeeded', out.error)
  assert.equal(out.assessment.source, 'osm_overpass')
  const pinned = harness({ pin: true, providers: { levels: 2, fail: { 'nominatim.openstreetmap.org': true } } })
  const p = await pinned.wf.start({ businessId: 'biz', jobId: 'job1', wait: true })
  assert.equal(p.status, 'succeeded', p.error)
  assert.ok(!pinned.prov.calls.some((c) => c.includes('nominatim')), 'the lead map pin saves the geocoder request')
})

test('property cache: canonical keys, suitability rules and invalidation', async () => {
  assert.equal(propertyKey({ address: '1 Kearns Dr, Hobsonville, Auckland 0616' }), propertyKey({ address: '1 Kearns Drive, Hobsonville' }))
  assert.notEqual(propertyKey({ address: '1/40 Eversleigh Road, Belmont' }), propertyKey({ address: '2/40 Eversleigh Road, Belmont' }))
  assert.equal(propertyKey({ linzAddressId: '123', address: 'x' }), 'linz:123')
  const db = fakeDb({ ai_property_assessments: [] })
  let t = Date.parse('2026-12-13T00:00:00Z')
  const cache = createPropertyCache({ db, now: () => t })
  const assessment = { lat: 1, lng: 2, attributes: { storeys: { value: 2, status: 'inferred' }, perimeter_m: { value: 50, status: 'measured' } }, quantities: { house_wash: { quantity: 50, status: 'measured', uncertaintyPct: 5, priceInclGst: 999 } }, sources: ['x'] }
  const saved = await cache.save({ businessId: 'b', key: 'k', address: 'a', assessment, measurementSource: 'osm_overpass', imageryDate: '2024-01-01', evidenceHash: 'h1', confidence: 0.9, scope: ['house_wash'] })
  assert.equal(saved.quantities.house_wash.priceInclGst, undefined, 'prices are stripped before caching')
  assert.equal((await cache.findReusable({ businessId: 'b', key: 'k', requested: ['house_wash'] })).hit, true)
  assert.equal(cache.unsuitable({ ...saved, quantities: { house_wash: { quantity: 60, status: 'estimated' } } }, { requested: ['house_wash'] }), 'no measured quantity for house_wash')
  assert.equal((await cache.findReusable({ businessId: 'b', key: 'k', requested: ['house_wash', 'driveway'] })).reason, 'no measured quantity for driveway')
  assert.equal((await cache.findReusable({ businessId: 'b', key: 'k', requested: ['house_wash'], evidenceHash: 'h2' })).reason, 'evidence changed')
  t += 400 * 86400000
  assert.equal((await cache.findReusable({ businessId: 'b', key: 'k', requested: ['house_wash'] })).reason, 'older than 365 days')
  await cache.markVerified({ businessId: 'b', key: 'k' })
  assert.equal((await cache.findReusable({ businessId: 'b', key: 'k', requested: ['house_wash'] })).hit, true, 'a verified assessment lives longer')
  assert.equal(await cache.supersede({ businessId: 'b', key: 'k', reason: 'scope changed' }), 1)
  assert.equal((await cache.findReusable({ businessId: 'b', key: 'k', requested: ['house_wash'] })).reason, 'none')
  assert.equal(evidenceHash({ ring: [[1.0000001, 2]] }), evidenceHash({ ring: [[1.0000002, 2]] }), 'hash ignores sub-micro-degree jitter')
})

test('bounded concurrency and rate limits are honoured', async () => {
  let active = 0, peak = 0
  const limit = createLimiter(2)
  await Promise.all(Array.from({ length: 6 }, () => limit(async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 5)); active-- })))
  assert.equal(peak, 2)
  let t = 0
  const starts = []
  const rl = createRateLimiter({ perSecond: 2, concurrent: 2, now: () => t, sleep: async (ms) => { t += ms } })
  await Promise.all([1, 2, 3].map(() => rl(async () => { starts.push(t) })))
  assert.deepEqual(starts, [0, 500, 1000])
  const trace = createTrace(() => t)
  await trace.span('s', async () => { trace.request('h', 10); t += 100 })
  assert.equal(trace.snapshot().stages.s.requests, 1); assert.equal(trace.snapshot().stages.s.ms, 100)
})
