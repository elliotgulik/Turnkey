// A full dry run of the Duet AI journey: enquiry → questions → assessment →
// quote → acceptance → times → ServiceM8 work order + booking → confirmation.
//
//   node backend/src/ai/journey.demo.js
//
// Real code under test: journey engine, property assessment and quantity rules,
// cost/quote engine, duration prior, booking writer (reservation, live re-check,
// jobactivity writes). Faked: Gmail, Claude, LINZ responses, ServiceM8 HTTP,
// Supabase. Nothing leaves this machine.
import { createJourneyEngine } from './journey.js'
import { createAssessor } from './propertyAssessment.js'
import { createBookingWriter } from './sm8Booking.js'
import { resolveCostSettings, estimateJobCost, buildQuote } from './quoteEngine.js'
import { priorModel, predictJob } from './durationModel.js'
import { measureRing, samplePoints, parseNzAddress } from './linz.js'
import { formatNz } from './scheduling.js'

const out = []
const say = (s = '') => { out.push(s); console.log(s) }
const hr = (t) => say(`\n${'─'.repeat(8)} ${t} ${'─'.repeat(Math.max(0, 70 - t.length))}`)
let clock = Date.parse('2026-12-14T20:03:00Z') // Mon 15 Dec 2026, 09:03 NZDT
const now = () => clock
const nz = (ms) => new Date(ms).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })

// ---------- the property: 14 m × 9 m two-storey house in Takapuna ----------
const LAT = -36.7905, LNG = 174.7720
const dLat = 9 / 111195, dLng = 14 / (111195 * Math.cos(LAT * Math.PI / 180))
const RING = [[LNG, LAT], [LNG + dLng, LAT], [LNG + dLng, LAT + dLat], [LNG, LAT + dLat], [LNG, LAT]]
const linz = {
  configured: () => true, attribution: 'LINZ CC BY 4.0',
  async findAddress(text) { const parsed = parseNzAddress(text); say(`  LINZ addresses: "${text}" → 1 match (address_id 2034118)`); return { parsed, candidates: [{ addressId: '2034118', full: '12 Example Street, Takapuna, Auckland 0622', lat: LAT + dLat / 2, lng: LNG + dLng / 2 }] } },
  async parcelAt() { say('  LINZ primary parcels: Lot 2 DP 51234, 612 m²'); return { parcelId: '5512345', appellation: 'Lot 2 DP 51234', areaM2: 612, geometry: { type: 'Polygon', coordinates: [RING] } } },
  async buildingsIn() { const m = measureRing(RING); say(`  LINZ building outlines: 1 outline, ${m.areaM2} m², perimeter ${m.perimeterM} m (captured 2017-03)`); return [{ buildingId: 'b-1', ring: RING, footprintM2: m.areaM2, perimeterM: m.perimeterM, centroid: m.centroid, captureDate: '2017-03-01' }] },
  async heightProfile(ring) { const pts = samplePoints(ring, 7); const hs = [6.9, 7.1, 6.6, 7.0, 6.8, 6.4, 6.9]; say(`  LINZ LiDAR DSM−DEM at ${pts.length} points: max ${Math.max(...hs)} m`); return { samples: pts.map((p, i) => ({ ...p, dsm: 31 + hs[i], dem: 31 + (i % 2) * 0.3, height: hs[i] })), maxHeight: Math.max(...hs), minHeight: Math.min(...hs), medianHeight: 6.9, coverage: 1 } },
  async aerialTile() { return null },
}

// ---------- Supabase + ServiceM8 fakes used by the real booking writer ----------
const tables = { external_object_mappings: [], jobs: [], ai_bookings: [] }
function fakeDb() {
  function q(table) {
    const f = { filters: [], op: null }
    const api = {
      select() { return api }, maybeSingle() { f.single = true; return api }, single() { f.single = true; return api },
      eq(k, v) { f.filters.push((r) => String(r[k]) === String(v)); return api }, in(k, vs) { f.filters.push((r) => vs.includes(r[k])); return api }, like(k, pat) { const p = pat.replace('%', ''); f.filters.push((r) => String(r[k]).startsWith(p)); return api },
      insert(row) { f.op = ['insert', row]; return api }, update(patch) { f.op = ['update', patch]; return api },
      then(res, rej) { return Promise.resolve().then(run).then(res, rej) },
    }
    function run() {
      const rows = tables[table] ||= []
      if (f.op?.[0] === 'insert') {
        const row = { id: `${table}-${rows.length + 1}`, ...f.op[1] }
        if (table === 'ai_bookings' && rows.some((r) => r.staff_key === row.staff_key && r.start_utc === row.start_utc && ['reserved', 'written', 'confirmed'].includes(r.status))) return { data: null, error: { code: '23505', message: 'double booking' } }
        rows.push(row); return { data: f.single ? row : [row], error: null }
      }
      const matched = rows.filter((r) => f.filters.every((fn) => fn(r)))
      if (f.op?.[0] === 'update') { matched.forEach((r) => Object.assign(r, f.op[1])); return { data: matched, error: null } }
      return { data: f.single ? matched[0] || null : matched, error: null }
    }
    return api
  }
  return { from: q }
}
const ELLIOT = '69407a18-470c-4fb6-aee0-23c32976ec2a', LUCA = '1cf36b80-da56-43f3-ba40-23c3c5488deb'
const sm8 = {
  jobs: [], activities: [],
  async connection() { return { generation: 1 } },
  async request(biz, path, opts = {}) {
    if (path.startsWith('/vendor.json')) return { data: [{ timezone_name: 'Pacific/Auckland' }] }
    if (path.startsWith('/jobactivity.json?')) { say(`  ServiceM8 GET ${decodeURIComponent(path).slice(0, 96)}…`); return { data: sm8.activities.filter((a) => decodeURIComponent(path).includes(a.staff_uuid)) } }
    if (path === '/jobactivity.json' && opts.method === 'POST') { const uuid = `act-${sm8.activities.length + 1}`; sm8.activities.push({ uuid, ...opts.body }); say(`  ServiceM8 POST /jobactivity.json ${JSON.stringify(opts.body)} → ${uuid}`); return { data: {}, recordUuid: uuid } }
    throw new Error('unexpected ' + path)
  },
}
const db = fakeDb()

// ---------- journey deps ----------
const store = (() => { const rows = new Map(); let n = 0; return {
  async createJourney(j) { const r = { id: `jny-${++n}`, created_at: new Date(now()).toISOString(), ...j }; rows.set(r.id, r); return r },
  async saveJourney(j) { rows.set(j.id, j) }, async getJourney(id) { return rows.get(id) || null },
  async findJourneyByThread(b, t) { return [...rows.values()].find((r) => r.thread_id === t) || null },
  async findOpenJourneyByEmail(b, e) { return [...rows.values()].find((r) => r.email_address === e && !['closed', 'declined'].includes(r.state)) || null },
  async dueJourneys(b, iso, limit) { return [...rows.values()].filter((r) => r.next_action_at && r.next_action_at <= iso && r.waiting_on !== 'approval').slice(0, limit) },
} })()
const sent = []
const assessor = createAssessor({ linz, now })
const booking = createBookingWriter({ db, sm8, now })
const settings = resolveCostSettings({})
const scripts = {} // what the "customer" writes next, keyed by email id
const TRIAGE = {
  e1: { category: 'quote_request', confidence: 0.93, summary: 'Wants a house wash and the driveway done before Christmas', extracted: { customer: { name: 'Sarah Kay', phone: '021 555 0101' }, property_address: '12 Example Street, Takapuna', services: ['house_wash', 'driveway'], preferred_times: ['weekday mornings'] } },
  e2: { category: 'general', confidence: 0.9, summary: 'Driveway is about 70 m², two storey', extracted: {}, answers: { driveway_m2: '70', storeys: 'two storey' } },
  e3: { category: 'quote_acceptance', confidence: 0.95, summary: 'Yes please, go ahead', extracted: {}, acceptance: 'accepted' },
  e4: { category: 'booking_request', confidence: 0.92, summary: 'Option 2 works', extracted: {}, selectedSlot: 2 },
}
const deps = {
  store, now,
  log: async (b, e) => say(`  log ▸ ${e.stage} (${e.outcome}): ${e.summary}`),
  gate: async ({ step, confidence, valueInclGst, uncertaintyPct }) => { say(`  gate ▸ ${step}: confidence ${confidence.toFixed(2)}${valueInclGst ? `, value $${valueInclGst}` : ''}${uncertaintyPct != null ? `, uncertainty ±${uncertaintyPct}%` : ''} → execute (autonomous, live, validated)`); return { action: 'execute', reasons: [] } },
  approvals: { request: async (a) => { say(`  APPROVAL ITEM ▸ ${a.title}: ${a.reason}`); return { id: 'ap' } } },
  triage: async (j, email) => ({ injectionSuspected: false, escalations: [], extracted: {}, ...TRIAGE[email.id] }),
  compose: async (j, kind, ctx) => {
    const name = j.data.facts.name?.split(' ')[0] || 'there'
    const body = ({
      questions: () => `Hi ${name},\n\nThanks for getting in touch, we'd love to help. To put a quote together:\n${ctx.items.map((i, k) => `${k + 1}. ${i.question || i.key}`).join('\n')}\n\nCheers,\nElliot\nNova Exterior\n022 091 1825`,
      quote: () => `Hi ${name},\n\nHere's your quote for 12 Example Street:\n${ctx.quote.lines.map((l) => `- ${l.label}: $${l.priceInclGst} incl. GST (${l.quantity} ${l.unit})`).join('\n')}\nTotal: $${ctx.quote.customerTotalInclGst} incl. GST (10% off for two services).\n\nBased on the house outline and a two-storey home. Approve it online here:\n{{quote_link}}\nor just reply "yes" and we'll offer you some times.\n\nCheers,\nElliot`,
      slots: () => `Hi ${name},\n\nGreat, thanks! Here are some times:\n${ctx.slots.map((s) => `${s.option}. ${s.label}`).join('\n')}\nReply with the number that suits. Times are weather dependent and we confirm the day before.\n\nCheers,\nElliot`,
      confirmation: () => `Hi ${name},\n\nYou're booked for ${ctx.booking.slot.label}. Before we arrive:\n- Leave an outside tap available\n- Close windows and doors\n- Move cars off the driveway\n\nIf the weather turns we'll text to reschedule. Payment is due within 7 days of the job.\n\nCheers,\nElliot`,
    })[kind]?.() || `${kind} body`
    return { subject: kind === 'questions' ? 'Re: House wash quote' : 'Re: House wash quote', body, needsHuman: false }
  },
  identity: { resolveCustomer: async ({ email, name }) => { say(`  customers ▸ no match for ${email}; created "${name}" (cust-1)`); return { customerId: 'cust-1', created: true } } },
  assess: { run: async (p) => { const r = await assessor.run(p); for (const [k, a] of Object.entries(r.attributes)) if (a.status !== 'unknown') say(`  attribute ▸ ${k} = ${JSON.stringify(a.value)}${a.unit && !['class', 'flag', 'note'].includes(a.unit) ? ' ' + a.unit : ''} [${a.status}, ${a.source}${a.uncertainty?.pct ? `, ±${a.uncertainty.pct}%` : ''}]`); for (const u of r.unknowns) say(`  unknown ▸ ${u.attribute}: ${u.why}${u.question ? ` → ask: "${u.question}"` : ''}`); return { ...r, validationBacked: true } } },
  quote: { build: async (p) => {
    const lines = p.lines.filter((l) => l.quantity != null)
    const d = predictJob(priorModel(), { lines, storeys: p.storeys, access: p.access, crew: 2 })
    const cost = estimateJobCost({ lines, labourMinutes: d.labourMin, crew: 2, ownerCrew: 1, travelKm: 14 }, settings)
    // Historical line prices: Nova's recent range ($5/m house wash, $4/m² driveway ex GST)
    const hist = { house_wash: 5.0, driveway: 4.0 }
    const q = buildQuote({ lines: lines.map((l) => ({ ...l, historicalExGst: Math.round(l.quantity * hist[l.service] * 100) / 100 })), cost, targetMargin: 0.55 }, settings)
    const unc = Math.round(Math.sqrt(lines.reduce((t, l) => t + ((l.quantity * hist[l.service]) / q.subtotalExGst * (l.uncertaintyPct || 0)) ** 2, 0)) * 10) / 10
    const priced = lines.map((l) => ({ ...l, label: l.service === 'house_wash' ? 'House wash' : 'Driveway and paths', priceInclGst: Math.round(l.quantity * hist[l.service] * (1 - q.packageDiscountRate) * 1.15) }))
    say(`  cost engine ▸ labour ${d.labourMin} min, crew 2, on site ${d.elapsedMin} min; delivery cost $${cost.totalCost} → minimum at 55% margin $${q.minimumExGst} ex GST`)
    say(`  quote engine ▸ historical $${q.subtotalExGst} − ${Math.round(q.packageDiscountRate * 100)}% package = $${q.recommendedExGst} ex GST, $${q.customerTotalInclGst} incl. GST, margin ${Math.round(q.operatingMargin * 100)}%, uncertainty ±${unc}%`)
    return { ok: true, fingerprint: lines.map((l) => l.quantity).join(':'), lines: priced, recommendedExGst: q.recommendedExGst, gst: q.gst, customerTotalInclGst: q.customerTotalInclGst, belowMinimum: false, uncertaintyPct: unc, confidenceScore: 0.9, estimatedCost: cost.totalCost, operatingMargin: q.operatingMargin, targetMargin: 0.55, packageDiscountRate: q.packageDiscountRate, duration: { ...d, uncertaintyPct: unc } }
  } },
  records: {
    createQuote: async ({ quote }) => { tables.jobs.push({ id: 'job-1', business_id: 'nova', status: 'quoted', details: { total: quote.customerTotalInclGst } }); say(`  TurnKey ▸ quotes row quote-1 ($${quote.customerTotalInclGst}, token tok-7f3a) + jobs row job-1 (stage quoted) → quote_versions snapshot by trigger`); return { jobId: 'job-1', quoteId: 'quote-1', publicUrl: 'https://turnkeycrm.net/quote.html?t=tok-7f3a' } },
    markQuoteSent: async () => say('  TurnKey ▸ job-1.details.quoteSentAt set'),
    quoteStatus: async () => 'sent',
  },
  email: { send: async (m) => { sent.push(m); say(`\n  ✉ SENT to ${m.to} — ${m.subject}\n${m.bodyText.split('\n').map((l) => '    │ ' + l).join('\n')}`); return { id: `gm-${sent.length}`, threadId: 'thr-1' } } },
  slots: { find: async (p) => {
    say(`  scheduler ▸ job ${p.job.elapsedMin} min, crew ${p.job.crew}, prefs ${JSON.stringify(p.preferences.days || 'any')} ${p.preferences.timeOfDay || ''}; existing: Thu 17 Dec Elliot+Luca 08:00–12:30 (Milford roof); weather: Wed 16 Dec rain → rejected`)
    const mk = (iso, label) => ({ startUtc: iso, endUtc: new Date(Date.parse(iso) + p.job.elapsedMin * 60000).toISOString(), staffIds: [`servicem8:${ELLIOT}`, `servicem8:${LUCA}`], label, score: 1 })
    return { slots: [mk('2026-12-17T00:30:00.000Z', formatNz(new Date('2026-12-17T00:30:00Z'))), mk('2026-12-17T20:30:00.000Z', formatNz(new Date('2026-12-17T20:30:00Z'))), mk('2026-12-18T20:00:00.000Z', formatNz(new Date('2026-12-18T20:00:00Z')))], rejected: { weather: 1, crew: 0, capacity: 0 } }
  } },
  booking: {
    create: async (p) => {
      // Acceptance → TurnKey handoff creates the ServiceM8 job as a Work Order (existing salesPlatform transfer), mapped in external_object_mappings.
      if (!sm8.jobs.length) { sm8.jobs.push({ uuid: 'sm8-job-9c1', status: 'Work Order', job_address: '12 Example Street, Takapuna', generated_job_id: '1187' }); tables.external_object_mappings.push({ business_id: 'nova', connection_generation: 1, object_type: 'job', local_id: 'job-1', external_uuid: 'sm8-job-9c1', synced_at: new Date(now()).toISOString() }); say('  handoff ▸ ServiceM8 job #1187 created as Work Order (company + 2 jobmaterial lines + quote PDF)') }
      const r = await booking.create(p)
      say(`  booking writer ▸ ${r.ok ? `ok: ${r.activityUuids.length} activities on ${r.jobUuid}` : `refused: ${r.reason}`}`)
      return r
    },
    cancel: async () => ({ ok: true }),
  },
}
const engine = createJourneyEngine(deps)
const email = (id, text) => ({ id, thread_id: 'thr-1', from_address: 'Sarah Kay <sarah.kay@example.com>', sent_at: new Date(now()).toISOString(), subject: 'House wash quote', body_text: text })
const inbound = async (id, text) => { hr(`${nz(now())}  inbound email ${id}`); say(`  ✉ FROM sarah.kay@example.com:\n${text.split('\n').map((l) => '    │ ' + l).join('\n')}`); const { journey } = await engine.onInboundEmail('nova', email(id, text)); say(`  state ▸ ${journey.state}${journey.waiting_on ? ` (waiting on ${journey.waiting_on})` : ''}`); return journey }

const j = await inbound('e1', 'Hi there,\n\nCould I get a quote for a house wash and the driveway at 12 Example Street, Takapuna? Ideally before Christmas, weekday mornings suit.\n\nThanks, Sarah\n021 555 0101')
clock += 3 * 3600000
await inbound('e2', 'Hi Elliot, it\'s two storey and the driveway is roughly 70 square metres (two cars side by side plus the path).\nSarah')
clock += 26 * 3600000
await inbound('e3', 'Yes please, go ahead with that.\nSarah')
clock += 2 * 3600000
await inbound('e4', 'Option 2 works for us, thanks!')

hr('end state')
say(`  journey ${j.id}: ${j.state}`)
say(`  ServiceM8 job: #${sm8.jobs[0].generated_job_id} ${sm8.jobs[0].status} at ${sm8.jobs[0].job_address}`)
for (const a of sm8.activities) say(`  ServiceM8 activity ${a.uuid}: staff ${a.staff_uuid === ELLIOT ? 'Elliot' : 'Luca'} ${a.start_date} → ${a.end_date} (scheduled)`)
say(`  ai_bookings: ${tables.ai_bookings.map((b) => `${b.staff_key.slice(10, 18)}… ${b.status}`).join(', ')}`)
say(`  TurnKey job-1: ${tables.jobs[0].status}, scheduled ${tables.jobs[0].scheduled_date}`)
say(`  emails sent: ${sent.map((s) => s.kind).join(' → ')}; approval items: 0; steps recorded: ${Object.keys(j.data.steps).length}`)
