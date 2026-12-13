import test from 'node:test'
import assert from 'node:assert/strict'
import { createJourneyEngine, parsePreferences, normaliseEmail } from './journey.js'

// ---------- fakes ----------
function memoryStore() {
  const rows = new Map()
  let n = 0
  return {
    rows,
    async createJourney(j) { const row = { id: `j${++n}`, created_at: new Date().toISOString(), ...j }; rows.set(row.id, row); return row },
    async saveJourney(j) { rows.set(j.id, j) },
    async getJourney(id) { return rows.get(id) || null },
    async findJourneyByThread(biz, threadId) { return [...rows.values()].find((r) => r.business_id === biz && r.thread_id === threadId) || null },
    async findOpenJourneyByEmail(biz, email) { return [...rows.values()].find((r) => r.business_id === biz && r.email_address === email && !['closed', 'declined'].includes(r.state)) || null },
    async dueJourneys(biz, nowIso, limit) { return [...rows.values()].filter((r) => r.business_id === biz && r.next_action_at && r.next_action_at <= nowIso && r.waiting_on !== 'approval').slice(0, limit) },
  }
}

function harness(opts = {}) {
  const store = memoryStore()
  const sent = [], approvals = [], logs = [], bookings = []
  let clock = Date.parse('2026-12-14T20:00:00Z') // 09:00 NZDT Monday 15 Dec
  const triages = opts.triages || {}
  const quantities = opts.quantities || { house_wash: { quantity: 62, unit: 'm', status: 'measured', uncertaintyPct: 6 }, driveway: { quantity: 80, unit: 'm2', status: 'measured', uncertaintyPct: 8 } }
  let slotTakenOnce = opts.slotTakenOnce || false
  let bookingFailures = opts.bookingFailures || 0
  const deps = {
    store, now: () => clock,
    log: async (biz, e) => { logs.push(e) },
    gate: opts.gate || (async ({ step }) => ({ action: 'execute', reasons: [] })),
    approvals: { request: async (a) => { approvals.push(a); return { id: `a${approvals.length}` } } },
    triage: async (j, email) => {
      const t = triages[email.id] || { category: 'quote_request', confidence: 0.92, summary: 'Wants a house wash and driveway', escalations: [], extracted: { customer: { name: 'Sarah Kay', phone: null }, property_address: opts.noAddress && email.id === 'e1' ? null : '12 Example Street, Takapuna, Auckland', services: ['house_wash', 'driveway'], preferred_times: ['weekday mornings'] } }
      return { injectionSuspected: false, escalations: [], extracted: {}, ...t }
    },
    compose: async (j, kind, ctx) => ({ subject: `[${kind}]`, body: kind === 'quote' ? `Quote $${ctx.quote.customerTotalInclGst}. View: {{quote_link}}` : `${kind} body`, needsHuman: false }),
    identity: { resolveCustomer: async ({ email }) => ({ customerId: 'c-' + email, created: true }) },
    assess: { run: async ({ address, requested }) => {
      if (opts.unassessable) return { attributes: {}, quantities: {}, unknowns: [{ attribute: 'roof_pitch', why: 'imagery too old', ask: null }], lat: -36.8, lng: 174.77, propertyMatch: { ambiguous: false } }
      if (opts.askStoreys && !opts._storeysAnswered) { opts._storeysAnswered = true; return { attributes: {}, quantities, unknowns: [{ attribute: 'storeys', why: 'height unavailable', ask: 'question', question: 'Is the house single or two storey?' }], lat: -36.8, lng: 174.77, propertyMatch: { ambiguous: false } } }
      return { assessmentId: 'pm1', attributes: { storeys: { value: 2, status: 'inferred' }, access: { value: 'standard', status: 'inferred' } }, quantities: Object.fromEntries(requested.map((s) => [s, quantities[s] || { quantity: null, status: 'unknown' }])), unknowns: [], lat: -36.8, lng: 174.77, propertyMatch: { ambiguous: false }, sources: ['linz_outline'] }
    } },
    quote: { build: async ({ lines }) => ({ ok: true, fingerprint: 'fp' + lines.length, lines: lines.map((l) => ({ ...l, label: l.service, priceInclGst: 400 })), recommendedExGst: 695.65, gst: 104.35, customerTotalInclGst: 800, belowMinimum: false, uncertaintyPct: 9, confidenceScore: 0.9, duration: { elapsedMin: 240, recommendedBookingMin: 300, crew: 2 } }) },
    records: { createQuote: async () => ({ jobId: 'job1', quoteId: 'quote1', publicUrl: 'https://turnkey/quote.html?t=tok' }), markQuoteSent: async () => {}, quoteStatus: async () => opts.quoteStatus || 'sent' },
    email: { send: async (m) => { sent.push(m); return { id: `m${sent.length}`, threadId: m.threadId || 'thr1' } } },
    slots: { find: async () => (opts.noSlots ? { slots: [], rejected: { weather: 10, crew: 2 }, horizonDays: 14 } : { slots: [1, 2, 3].map((i) => ({ startUtc: `2026-12-1${6 + i}T20:00:00.000Z`, endUtc: `2026-12-1${6 + i}T23:00:00.000Z`, staffIds: ['s1', 's2'], label: `Option ${i}`, score: 1 })) }) },
    booking: {
      create: async ({ slot }) => {
        if (bookingFailures > 0) { bookingFailures--; throw Object.assign(new Error('ServiceM8 unavailable'), { code: 'SM8_DOWN' }) }
        if (slotTakenOnce) { slotTakenOnce = false; return { ok: false, reason: 'slot_taken' } }
        bookings.push(slot); return { ok: true, activityUuid: 'act-' + bookings.length, jobUuid: 'sm8job' }
      },
      cancel: async () => ({ ok: true }),
    },
  }
  const engine = createJourneyEngine(deps)
  return { engine, store, sent, approvals, logs, bookings, deps, tick: (ms) => { clock += ms }, email: (id, extra = {}) => ({ id, thread_id: 'thr1', from_address: 'Sarah <sarah@example.com>', sent_at: new Date(clock).toISOString(), ...extra }) }
}

// ---------- scenarios ----------
test('straightforward enquiry runs to a confirmed booking without approvals', async () => {
  const h = harness()
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  assert.equal(journey.state, 'quote_sent')
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0].bodyText, /quote\.html\?t=tok/)
  assert.equal(journey.job_id, 'job1')
  // customer accepts on the public page
  await h.engine.onQuoteAccepted(journey.id)
  assert.equal(journey.state, 'slots_offered')
  assert.equal(h.sent[1].kind, 'slots')
  // picks option 2 by email
  h.deps.triage = async () => ({ category: 'booking_request', confidence: 0.9, summary: 'Option 2 please', escalations: [], extracted: {}, selectedSlot: 2 })
  await h.engine.onInboundEmail('biz', h.email('e2'))
  assert.equal(journey.state, 'confirmed')
  assert.equal(h.bookings.length, 1)
  assert.equal(h.bookings[0].option, 2)
  assert.equal(h.sent.at(-1).kind, 'confirmation')
  assert.equal(h.approvals.length, 0)
  assert.ok(h.logs.some((l) => l.stage === 'journey_complete'))
})

test('missing address: asks the customer, resumes on reply, then quotes', async () => {
  const h = harness({ noAddress: true, triages: { e2: { category: 'general', confidence: 0.9, summary: 'Gave address', escalations: [], extracted: { property_address: '12 Example Street, Takapuna' }, answers: {} } } })
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  assert.equal(journey.state, 'awaiting_info')
  assert.equal(h.sent[0].kind, 'questions')
  assert.deepEqual(h.sent[0].subject, '[questions]')
  await h.engine.onInboundEmail('biz', h.email('e2'))
  assert.equal(journey.state, 'quote_sent')
  assert.equal(journey.data.questions.rounds, 1)
})

test('assessment gap: asks a specific question, reply answers it', async () => {
  const h = harness({ askStoreys: true, triages: { e2: { category: 'general', confidence: 0.9, summary: 'two storey', escalations: [], extracted: {}, answers: { storeys: 2 } } } })
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  assert.equal(journey.state, 'awaiting_info')
  assert.equal(journey.data.questions.asked[0].key, 'storeys')
  await h.engine.onInboundEmail('biz', h.email('e2'))
  assert.equal(journey.state, 'quote_sent')
  assert.equal(journey.data.facts.storeys, 2)
})

test('unassessable property escalates instead of guessing', async () => {
  const h = harness({ unassessable: true })
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  assert.equal(journey.state, 'escalated')
  assert.equal(h.sent.length, 0, 'no quote sent')
  assert.match(h.approvals[0].reason, /cannot be assessed reliably/)
})

test('duplicate delivery of the same email is a no-op', async () => {
  const h = harness()
  await h.engine.onInboundEmail('biz', h.email('e1'))
  const second = await h.engine.onInboundEmail('biz', h.email('e1'))
  assert.equal(second.duplicate, true)
  assert.equal(h.sent.length, 1)
  assert.equal(h.store.rows.size, 1, 'one journey, not two')
})

test('a second enquiry from the same address joins the open journey', async () => {
  const h = harness()
  await h.engine.onInboundEmail('biz', h.email('e1', { thread_id: 'thrA' }))
  await h.engine.onInboundEmail('biz', h.email('e2', { thread_id: 'thrB' }))
  assert.equal(h.store.rows.size, 1)
})

test('question after the quote is answered; scope change re-quotes', async () => {
  const h = harness({ triages: {
    e2: { category: 'service_question', confidence: 0.85, summary: 'Do you do gutters too?', escalations: [], extracted: {} },
    e3: { category: 'quote_request', confidence: 0.9, summary: 'Add gutters', escalations: [], extracted: {}, scopeChange: ['gutter'] },
  } })
  const createCalls = []
  const orig = h.deps.records.createQuote
  h.deps.records.createQuote = async (a) => { createCalls.push(a); return orig(a) }
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  await h.engine.onInboundEmail('biz', h.email('e2'))
  assert.equal(h.sent.at(-1).kind, 'answer')
  assert.equal(journey.state, 'quote_sent')
  await h.engine.onInboundEmail('biz', h.email('e3'))
  assert.deepEqual(journey.data.requested, ['house_wash', 'driveway', 'gutter'])
  assert.equal(journey.state, 'quote_sent')
  assert.equal(h.sent.filter((s) => s.kind === 'quote').length, 2, 'a new quote went out')
  assert.equal(createCalls.at(-1).replaces.quoteId, 'quote1', 'the unaccepted quote is replaced, not duplicated')
})

test('slot taken while the customer decided: new times offered, nothing confirmed', async () => {
  const h = harness({ slotTakenOnce: true })
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  await h.engine.onQuoteAccepted(journey.id)
  h.deps.triage = async () => ({ category: 'booking_request', confidence: 0.9, summary: 'Option 1', escalations: [], extracted: {}, selectedSlot: 1 })
  await h.engine.onInboundEmail('biz', h.email('e2'))
  assert.equal(journey.state, 'slots_offered', 're-offered')
  assert.equal(h.sent.filter((s) => s.kind === 'slots').length, 2)
  assert.equal(h.sent.filter((s) => s.kind === 'confirmation').length, 0)
  assert.equal(h.bookings.length, 0)
})

test('ServiceM8 failure keeps a recoverable state and never tells the customer it is booked', async () => {
  const h = harness({ bookingFailures: 1 })
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  await h.engine.onQuoteAccepted(journey.id)
  h.deps.triage = async () => ({ category: 'booking_request', confidence: 0.9, summary: 'Option 1', escalations: [], extracted: {}, selectedSlot: 1 })
  await h.engine.onInboundEmail('biz', h.email('e2'))
  assert.equal(journey.state, 'failed')
  assert.equal(journey.data.resumeState, 'booking')
  assert.equal(h.sent.filter((s) => s.kind === 'confirmation').length, 0)
  // worker retries later and succeeds
  h.tick(11 * 60000)
  await h.engine.tick('biz')
  assert.equal(journey.state, 'confirmed')
  assert.equal(h.bookings.length, 1)
})

test('no feasible slot (weather and crew) escalates as a scheduling conflict', async () => {
  const h = harness({ noSlots: true })
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  await h.engine.onQuoteAccepted(journey.id)
  assert.equal(journey.state, 'escalated')
  assert.equal(h.approvals.at(-1).kind, 'schedule_conflict')
  assert.match(h.approvals.at(-1).reason, /weather: 10/)
})

test('draft mode parks every outward step for approval and resumes when approved', async () => {
  const h = harness({ gate: async () => ({ action: 'approve', reasons: ['Draft Only mode'], priority: 'normal' }) })
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  assert.equal(journey.state, 'quoting')
  assert.equal(journey.waiting_on, 'approval')
  assert.equal(h.sent.length, 0)
  assert.equal(h.approvals[0].step, 'send_quote')
  assert.ok(!JSON.stringify(h.approvals[0].payload).includes('estimatedCost'), 'no internal cost in the approval payload')
  await h.engine.onApprovalDecision(journey.id, { status: 'approved', editedPayload: { bodyText: 'Edited by Luca. {{quote_link}}' }, actor: 'luca' })
  assert.equal(journey.state, 'quote_sent')
  assert.match(h.sent[0].bodyText, /Edited by Luca\. https/)
  await h.engine.onApprovalDecision(journey.id, { status: 'rejected', actor: 'luca' })
  assert.equal(journey.state, 'escalated')
})

test('complaints and injection attempts go straight to a person', async () => {
  const h = harness({ triages: { e1: { category: 'complaint', confidence: 0.95, summary: 'Streaks', escalations: ['complaint'], extracted: {} } } })
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  assert.equal(journey.state, 'escalated')
  assert.equal(h.approvals[0].kind, 'complaint')
  const h2 = harness({ triages: { e1: { category: 'quote_request', confidence: 0.9, summary: 'x', escalations: ['prompt_injection'], injectionSuspected: true, extracted: {} } } })
  const r = await h2.engine.onInboundEmail('biz', h2.email('e1'))
  assert.equal(r.journey.state, 'escalated')
  assert.equal(h2.sent.length, 0)
})

test('cancellation after confirmation releases the booking', async () => {
  const h = harness()
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  await h.engine.onQuoteAccepted(journey.id)
  h.deps.triage = async () => ({ category: 'booking_request', confidence: 0.9, summary: 'Option 1', escalations: [], extracted: {}, selectedSlot: 1 })
  await h.engine.onInboundEmail('biz', h.email('e2'))
  assert.equal(journey.state, 'confirmed')
  let cancelled = 0
  h.deps.booking.cancel = async () => { cancelled++; return { ok: true } }
  h.deps.triage = async () => ({ category: 'cancellation', confidence: 0.9, summary: 'Please cancel', escalations: ['cancellation'], extracted: {} })
  await h.engine.onInboundEmail('biz', h.email('e3'))
  assert.equal(journey.state, 'closed')
  assert.equal(cancelled, 1)
})

test('silent customer is nudged once, then the journey closes', async () => {
  const h = harness({ noAddress: true })
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  assert.equal(journey.state, 'awaiting_info')
  h.tick(3.5 * 86400000)
  await h.engine.tick('biz')
  assert.equal(h.sent.at(-1).kind, 'nudge')
  h.tick(12 * 86400000)
  await h.engine.tick('biz')
  assert.equal(journey.state, 'closed')
})

test('helpers', () => {
  assert.equal(normaliseEmail('Sarah Kay <Sarah@Example.com>'), 'sarah@example.com')
  assert.deepEqual(parsePreferences(['Tuesday or Thursday mornings']).days, ['Tue', 'Thu'])
  assert.equal(parsePreferences(['any weekend']).days[0], 'Sat')
  assert.equal(parsePreferences(['after lunch']).timeOfDay, 'afternoon')
})

// ---------- web leads (booking page / Wix / Meta) ----------
const lead = (extra = {}) => ({ id: 'job-lead', customerId: null, name: 'Elliot Test', email: 'lead@example.com', phone: '021 000 0000', address: '40 Eversleigh Road, Belmont', requested: ['house_wash', 'driveway'], source: 'Wix', submittedAt: '2026-12-13T05:48:42.000Z', ...extra })

test('a web lead skips triage, is quoted onto its own job and reaches quote_sent', async () => {
  const h = harness()
  const calls = []
  const orig = h.deps.records.createQuote
  h.deps.records.createQuote = async (p) => { calls.push(p); return orig(p) }
  const { journey } = await h.engine.onInboundLead('biz', lead())
  assert.equal(journey.channel, 'web_lead')
  assert.equal(journey.state, 'quote_sent')
  assert.equal(h.sent.length, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].existingJobId, 'job-lead', 'the lead job is quoted, not a new one')
  assert.deepEqual(journey.data.requested, ['house_wash', 'driveway'])
  assert.equal(journey.data.facts.property_address, '40 Eversleigh Road, Belmont')
  assert.equal(journey.data.lastTriage.category, 'quote_request')
  // the trigger can redeliver: same job id is a no-op
  const again = await h.engine.onInboundLead('biz', lead())
  assert.equal(again.duplicate, true)
  assert.equal(h.sent.length, 1)
})

test('a web lead without an email address is escalated instead of quoted blind', async () => {
  const h = harness()
  const { journey } = await h.engine.onInboundLead('biz', lead({ email: null }))
  assert.equal(journey.state, 'escalated')
  assert.equal(h.sent.length, 0)
  assert.equal(h.approvals.length, 1)
  assert.match(h.approvals[0].reason, /no email/)
})

test('a web lead with no services asks the customer which services they want', async () => {
  const h = harness()
  const { journey } = await h.engine.onInboundLead('biz', lead({ requested: [] }))
  assert.equal(journey.state, 'awaiting_info')
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0].subject, /questions/)
})
