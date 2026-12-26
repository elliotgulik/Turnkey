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
  const sent = [], approvals = [], logs = [], bookings = [], handoffs = [], acceptances = []
  const handoffStatuses = opts.handoffStatuses || {}
  let clock = Date.parse('2026-12-14T20:00:00Z') // 09:00 NZDT Monday 15 Dec
  const triages = opts.triages || {}
  const quantities = opts.quantities || { house_wash: { quantity: 62, unit: 'm', status: 'measured', uncertaintyPct: 6 }, driveway: { quantity: 80, unit: 'm2', status: 'measured', uncertaintyPct: 8 } }
  let slotTakenOnce = opts.slotTakenOnce || false
  let bookingFailures = opts.bookingFailures || 0
  const deps = {
    store, now: () => clock,
    // Most of these tests cover TurnKey's own quote email; production defaults to ServiceM8 delivery (see the ServiceM8 delivery tests).
    quoteDelivery: opts.quoteDelivery || 'email', handoffWaitMs: 0, sleep: async () => {},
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
      return { assessmentId: 'pm1', attributes: { storeys: { value: 2, status: 'customer_reported',source:'customer_answer',evidence:{answer:'two storeys on every side'} }, access: { value: 'standard', status: 'inferred' } }, quantities: Object.fromEntries(requested.map((s) => [s, quantities[s] || { quantity: null, status: 'unknown' }])), unknowns: [], lat: -36.8, lng: 174.77, propertyMatch: { ambiguous: false }, sources: ['linz_outline'] }
    } },
    quote: { build: async ({ lines }) => ({ ok: true, fingerprint: 'fp' + lines.length, lines: lines.map((l) => ({ ...l, label: l.service, priceInclGst: 400 })), recommendedExGst: 695.65, gst: 104.35, customerTotalInclGst: 800, belowMinimum: false, uncertaintyPct: 9, confidenceScore: 0.9, duration: { elapsedMin: 240, recommendedBookingMin: 300, crew: 2 } }) },
    records: { createQuote: async () => ({ jobId: 'job1', quoteId: 'quote1', publicUrl: 'https://turnkey/quote.html?t=tok' }), markQuoteSent: async () => {}, quoteStatus: async () => opts.quoteStatus || 'sent',
      recordAcceptance: async (p) => { acceptances.push(p); return opts.acceptanceResult || { recorded: true, status: 'accepted' } } },
    // TurnKey's ServiceM8 handoff service, as a fake: queue returns a key; status is driven per key by the test.
    handoff: opts.handoff === null ? undefined : {
      queue: async (p) => { handoffs.push(p); return opts.handoffQueue ? opts.handoffQueue(p) : { queued: true, key: `${p.jobId}:gen:${p.mode}:fp:cf` } },
      status: async ({ key }) => handoffStatuses[key] || { state: 'pending', done: false, failed: false, url: null, message: null },
    },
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
  return { engine, store, sent, approvals, logs, bookings, handoffs, acceptances, handoffStatuses, deps, tick: (ms) => { clock += ms }, email: (id, extra = {}) => ({ id, thread_id: 'thr1', from_address: 'Sarah <sarah@example.com>', sent_at: new Date(clock).toISOString(), ...extra }) }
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

test('assessment gap: estimated and flagged, not asked (Elliot, 16 Dec 2026)', async () => {
  const h = harness({ askStoreys: true })
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  assert.equal(journey.state, 'quote_sent')
  assert.equal(journey.data.questions.asked.length, 0)
  assert.equal(journey.data.assessment.attributes.storeys.status, 'estimated')
  assert.equal(journey.data.assessment.estimated, true)
  assert.ok(h.logs.some((e) => JSON.stringify(e).includes('assessment_estimated')))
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

test('a complaint gets a drafted reply parked at high priority (never sent unseen); an injection attempt goes to a person', async () => {
  const h = harness({ triages: { e1: { category: 'complaint', confidence: 0.95, summary: 'Streaks', escalations: ['complaint'], extracted: {} } } })
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  assert.equal(journey.waiting_on, 'approval')
  assert.equal(h.approvals[0].kind, 'email_draft'); assert.equal(h.approvals[0].priority, 'high'); assert.match(h.approvals[0].title, /complaint.*check before sending/)
  assert.equal(h.sent.length, 0)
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

// ---------- ServiceM8 transfer through TurnKey's handoff ----------
test('a saved Duet quote is queued as a ServiceM8 Quote through the handoff service and reported complete only when the status says so', async () => {
  const h = harness()
  const { journey } = await h.engine.onInboundLead('biz', lead())
  assert.equal(journey.state, 'quote_sent')
  assert.deepEqual(h.handoffs, [{ businessId: 'biz', jobId: 'job1', mode: 'quote' }], 'queued once, in quote mode, for the saved TurnKey job')
  assert.equal(journey.data.handoff.quote.state, 'queued')
  assert.ok(h.logs.some((l) => l.stage === 'servicem8_handoff_queued'))
  assert.ok(!h.logs.some((l) => l.stage === 'servicem8_handoff_complete'), 'a 202 is not completion')
  assert.doesNotMatch(h.sent[0].bodyText, /ServiceM8/i, 'the customer email never mentions the transfer')
  // the journey polls soon, not in a day
  assert.ok(Date.parse(journey.next_action_at) <= h.deps.now() + 2 * 60000)
  // still running: stays pending, keeps polling, no duplicate queue
  h.handoffStatuses['job1:gen:quote:fp:cf'] = { state: 'running', done: false, failed: false, url: null, message: null }
  h.tick(2 * 60000)
  await h.engine.tick('biz')
  assert.equal(journey.data.handoff.quote.state, 'running')
  assert.equal(h.handoffs.length, 1)
  // worker finished every step
  h.handoffStatuses['job1:gen:quote:fp:cf'] = { state: 'succeeded', done: true, failed: false, url: 'https://go.servicem8.com/OpenJob/abc', message: null }
  h.tick(2 * 60000)
  await h.engine.tick('biz')
  assert.equal(journey.data.handoff.quote.state, 'succeeded')
  assert.equal(journey.data.handoff.quote.url, 'https://go.servicem8.com/OpenJob/abc')
  const done = h.logs.filter((l) => l.stage === 'servicem8_handoff_complete')
  assert.equal(done.length, 1)
  assert.match(done[0].summary, /quote ready/)
  // later ticks do nothing more
  h.tick(2 * 60000)
  await h.engine.tick('biz')
  assert.equal(h.logs.filter((l) => l.stage === 'servicem8_handoff_complete').length, 1)
  assert.equal(h.handoffs.length, 1)
})

test('a failed transfer is reported once per message and never marks the quote as transferred', async () => {
  const h = harness()
  const { journey } = await h.engine.onInboundLead('biz', lead())
  h.handoffStatuses['job1:gen:quote:fp:cf'] = { state: 'failed', done: false, failed: true, url: null, message: 'ServiceM8 could not upload the quote PDF. Your quote is saved; retry the transfer.' }
  h.tick(2 * 60000); await h.engine.tick('biz')
  h.tick(2 * 60000); await h.engine.tick('biz')
  assert.equal(journey.data.handoff.quote.state, 'failed')
  assert.equal(h.logs.filter((l) => l.stage === 'servicem8_handoff_failed').length, 1)
  assert.equal(h.logs.filter((l) => l.stage === 'servicem8_handoff_complete').length, 0)
  assert.equal(journey.state, 'quote_sent', 'the customer journey is unaffected')
})

test('ServiceM8 not connected: the quote still goes to the customer and the skip is recorded, with no retry loop', async () => {
  const h = harness({ handoffQueue: () => ({ queued: false, reason: 'servicem8_not_connected', retry: false }) })
  const { journey } = await h.engine.onInboundLead('biz', lead())
  assert.equal(journey.state, 'quote_sent')
  assert.equal(h.sent.length, 1)
  assert.equal(journey.data.handoff.quote.state, 'skipped')
  assert.equal(h.logs.filter((l) => l.stage === 'servicem8_handoff_skipped').length, 1)
  h.tick(2 * 60000); await h.engine.tick('biz')
  assert.equal(h.handoffs.length, 1, 'a permanent skip is not retried')
})

test('a transient 409 (version not yet saved) is retried on the next tick and then queued', async () => {
  let first = true
  const h = harness({ handoffQueue: (p) => first ? (first = false, { queued: false, reason: 'Save the quote to create a version before transferring.', status: 409, retry: true }) : { queued: true, key: `${p.jobId}:gen:${p.mode}:fp:cf` } })
  const { journey } = await h.engine.onInboundLead('biz', lead())
  assert.equal(journey.data.handoff.quote.state, 'not_queued')
  h.tick(2 * 60000); await h.engine.tick('biz')
  assert.equal(journey.data.handoff.quote.state, 'queued')
  assert.equal(h.handoffs.length, 2)
})

test('acceptance on the public page queues the approved transfer; the quote transfer is left as it was', async () => {
  const h = harness()
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  h.handoffStatuses['job1:gen:quote:fp:cf'] = { state: 'succeeded', done: true, failed: false, url: 'https://go.servicem8.com/OpenJob/abc', message: null }
  h.tick(2 * 60000); await h.engine.tick('biz')
  await h.engine.onQuoteAccepted(journey.id)
  assert.equal(journey.state, 'slots_offered')
  assert.deepEqual(h.handoffs.map((x) => x.mode), ['quote', 'approved'])
  assert.equal(h.acceptances.length, 0, 'the public page already recorded the acceptance; Duet does not record it twice')
  assert.equal(journey.data.handoff.quote.state, 'succeeded')
  assert.equal(journey.data.handoff.approved.state, 'queued')
  h.handoffStatuses['job1:gen:approved:fp:cf'] = { state: 'succeeded', done: true, failed: false, url: 'https://go.servicem8.com/OpenJob/abc', message: null }
  h.tick(2 * 60000); await h.engine.tick('biz')
  assert.equal(journey.data.handoff.approved.state, 'succeeded')
  assert.match(h.logs.filter((l) => l.stage === 'servicem8_handoff_complete').at(-1).summary, /work order ready/)
})

test('acceptance by email is recorded on the TurnKey quote first, then the approved transfer is queued', async () => {
  const h = harness()
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  h.deps.triage = async () => ({ category: 'quote_acceptance', confidence: 0.95, summary: 'Yes please go ahead', escalations: [], extracted: {}, acceptance: 'accepted' })
  await h.engine.onInboundEmail('biz', h.email('e2'))
  assert.equal(journey.state, 'slots_offered')
  assert.deepEqual(h.acceptances, [{ businessId: 'biz', quoteId: 'quote1', jobId: 'job1', via: 'email' }])
  assert.deepEqual(h.handoffs.map((x) => x.mode), ['quote', 'approved'])
  assert.ok(h.logs.some((l) => l.stage === 'quote_accepted_recorded'))
})

test('an email acceptance that cannot be recorded (expired quote) escalates instead of transferring a work order', async () => {
  const h = harness({ acceptanceResult: { recorded: false, reason: 'expired', status: 'sent' } })
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  h.deps.triage = async () => ({ category: 'quote_acceptance', confidence: 0.95, summary: 'Yes', escalations: [], extracted: {}, acceptance: 'accepted' })
  await h.engine.onInboundEmail('biz', h.email('e2'))
  assert.equal(journey.state, 'escalated')
  assert.deepEqual(h.handoffs.map((x) => x.mode), ['quote'], 'no approved transfer without a recorded acceptance')
  assert.equal(h.sent.length, 1)
})

test('an enquiry that mentions a different bill payer flags the ServiceM8 contacts for review instead of claiming them', async () => {
  const h = harness()
  const { journey } = await h.engine.onInboundLead('biz', lead({ notes: 'I am the property manager, please invoice the owner' }))
  assert.equal(journey.state, 'quote_sent')
  assert.equal(journey.data.handoff.contactReview.reason, 'property manager')
  assert.ok(h.logs.some((l) => l.stage === 'servicem8_contact_review'))
})

// ---------- durable intake rules (13 Dec 2026) ----------
test('a lead whose address has no street number is asked for the full address immediately, before any measuring', async () => {
  const h = harness()
  let assessed = 0
  h.deps.assess.run = async () => { assessed++; return { attributes: {}, quantities: {}, unknowns: [], lat: null, lng: null, propertyMatch: { ambiguous: false } } }
  const { journey } = await h.engine.onInboundLead('biz', { id: 'job-d', email: 'murti@example.com', name: 'Murti Shah', address: 'Drury', requested: ['house_wash'], source: 'meta', leadEventId: 'ev1', leadSavedAt: '2026-12-13T07:40:06Z', processingStartedAt: '2026-12-13T07:40:08Z' })
  assert.equal(journey.state, 'awaiting_info')
  assert.equal(journey.data.questions.asked[0].key, 'property_address')
  assert.match(journey.data.questions.asked[0].question, /full street address/)
  assert.equal(assessed, 0, 'nothing measured without a street address')
  assert.equal(journey.data.metrics.leadSavedAt, '2026-12-13T07:40:06Z')
  assert.equal(journey.data.lead.eventId, 'ev1')
})

test('unknown storeys on a storey-priced service are estimated, flagged on the approval card and in the email, never asked (Elliot, 16 Dec 2026)', async () => {
  const h = harness({ gate: async () => ({ action: 'approve', reasons: ['Draft Only mode'], priority: 'normal' }) })
  h.deps.assess.run = async () => ({ attributes: { footprint_m2: { value: 95, unit: 'm2', status: 'measured', source: 'linz_outline' }, perimeter_m: { value: 42, unit: 'm', status: 'measured', source: 'linz_outline' } }, quantities: { house_wash: { quantity: null, unit: 'm', status: 'unknown', ask: 'question', attribute: 'storeys', why: 'Storeys unknown' } }, unknowns: [{ attribute: 'storeys', why: 'height unavailable', ask: 'question', question: 'Is the house single or two storey?' }], lat: -36.9, lng: 174.9, propertyMatch: { ambiguous: false } })
  const built = []
  const origBuild = h.deps.quote.build
  h.deps.quote.build = async (p) => { built.push(p); return origBuild(p) }
  const { journey } = await h.engine.onInboundLead('biz', { id: 'job-s', email: 'a@example.com', name: 'Alesha', address: '106 Nelson Street, Howick', requested: ['house_wash'] })
  assert.equal(journey.state, 'quoting', 'priced straight away')
  assert.equal(journey.waiting_on, 'approval')
  assert.equal(journey.data.questions.asked.length, 0, 'the customer is not asked')
  assert.equal(h.sent.length, 0)
  assert.equal(built.at(-1).storeys, 2, 'small footprint: assumed two storeys')
  assert.equal(journey.data.assessment.attributes.storeys.status, 'estimated')
  assert.equal(journey.data.assessment.estimated, true)
  assert.match(journey.data.assessment.assumptions.join(' '), /assumed two storeys/)
  const ap = h.approvals.at(-1)
  assert.equal(ap.step, 'send_quote')
  assert.match(ap.title, /^Quote ready: \$800 for Alesha, 106 Nelson Street, Howick$/)
  assert.deepEqual(ap.payload.storeys, { value: 2, status: 'estimated' })
  assert.equal(ap.payload.property.address, '106 Nelson Street, Howick')
  assert.match(ap.payload.assumptions[0], /assumed two storeys/)
  assert.ok(!JSON.stringify(ap.payload).includes('estimatedCost'), 'no internal cost in the approval payload')
})

test('ServiceM8 delivery (production default): Send saves the quote to ServiceM8, hands back the job link and emails nothing from TurnKey', async () => {
  const h = harness({ quoteDelivery: 'servicem8', gate: async () => ({ action: 'approve', reasons: ['Draft Only mode'], priority: 'normal' }) })
  const { journey } = await h.engine.onInboundLead('biz', { id: 'job-m', email: 'm@example.com', name: 'Mo', address: '12 Example Street, Takapuna, Auckland', requested: ['house_wash', 'driveway'] })
  assert.equal(journey.waiting_on, 'approval')
  const ap = h.approvals.at(-1)
  assert.equal(ap.payload.delivery, 'servicem8')
  assert.equal(ap.payload.bodyText, undefined, 'no email draft on the card')
  assert.equal(ap.payload.quote.totalInclGst, 800)
  h.handoffStatuses['job1:gen:quote:fp:cf'] = { state: 'succeeded', done: true, failed: false, url: 'https://go.servicem8.com/OpenJob/abc', message: null }
  const j = await h.engine.onApprovalDecision(journey.id, { status: 'approved', actor: 'elliot' })
  assert.equal(journey.state, 'quote_sent')
  assert.equal(h.sent.length, 0, 'TurnKey sends no customer email; ServiceM8 Send Quote does')
  assert.deepEqual(h.handoffs, [{ businessId: 'biz', jobId: 'job1', mode: 'quote' }])
  assert.equal(j.lastActionResult.delivery, 'servicem8')
  assert.equal(j.lastActionResult.servicem8Url, 'https://go.servicem8.com/OpenJob/abc')
  assert.equal(journey.data.handoff.quote.state, 'succeeded')
  assert.ok(journey.data.metrics.quoteHandedOffAt)
  assert.ok(h.logs.some((e) => JSON.stringify(e).includes('quote_ready_in_servicem8')))
})

test('ServiceM8 delivery: a transfer still running hands back no link yet; a failed transfer fails the Send', async () => {
  const h = harness({ quoteDelivery: 'servicem8', gate: async () => ({ action: 'approve', reasons: ['Draft Only mode'], priority: 'normal' }) })
  const { journey } = await h.engine.onInboundLead('biz', { id: 'job-n', email: 'n@example.com', name: 'Nia', address: '12 Example Street, Takapuna, Auckland', requested: ['house_wash'] })
  const j = await h.engine.onApprovalDecision(journey.id, { status: 'approved', actor: 'elliot' })
  assert.equal(j.lastActionResult.servicem8Url, null)
  assert.equal(journey.state, 'quote_sent')
  const h2 = harness({ quoteDelivery: 'servicem8', gate: async () => ({ action: 'approve', reasons: ['Draft Only mode'], priority: 'normal' }) })
  const r2 = await h2.engine.onInboundLead('biz', { id: 'job-f', email: 'f@example.com', name: 'Fi', address: '12 Example Street, Takapuna, Auckland', requested: ['house_wash'] })
  h2.handoffStatuses['job1:gen:quote:fp:cf'] = { state: 'failed', done: false, failed: true, url: null, message: 'ServiceM8 rejected the company' }
  await assert.rejects(h2.engine.onApprovalDecision(r2.journey.id, { status: 'approved', actor: 'elliot' }), /ServiceM8 transfer failed: ServiceM8 rejected the company/)
  assert.equal(h2.sent.length, 0)
})

test('staff can change line prices on the quote card: the saved quote, ServiceM8 lines and the email all carry the edited figures', async () => {
  const h = harness({ gate: async () => ({ action: 'approve', reasons: ['Draft Only mode'], priority: 'normal' }) })
  const created = []
  h.deps.records.createQuote = async (p) => { created.push(p); return { jobId: 'job1', quoteId: 'quote1', publicUrl: 'https://turnkey/quote.html?t=tok' } }
  const { journey } = await h.engine.onInboundLead('biz', { id: 'job-e', email: 'e@example.com', name: 'Eve', address: '12 Example Street, Takapuna, Auckland', requested: ['house_wash', 'driveway'] })
  assert.equal(journey.waiting_on, 'approval')
  const ap = h.approvals.at(-1)
  assert.equal(ap.payload.quote.totalInclGst, 800)
  const edited = { quote: { ...ap.payload.quote, lines: ap.payload.quote.lines.map((l) => (l.service === 'house_wash' ? { ...l, priceInclGst: 450 } : l)) } }
  await h.engine.onApprovalDecision(journey.id, { status: 'edited', editedPayload: edited, actor: 'elliot' })
  assert.equal(journey.state, 'quote_sent')
  const q = journey.data.quote
  assert.equal(q.customerTotalInclGst, 850)
  assert.equal(q.lines.find((l) => l.service === 'house_wash').priceInclGst, 450)
  assert.equal(q.editedByStaff, true)
  assert.equal(q.gst, Math.round((850 - Math.round((850 / 1.15) * 100) / 100) * 100) / 100)
  assert.equal(created.at(-1).quote.customerTotalInclGst, 850, 'the TurnKey quote record uses the edited total')
  assert.equal(h.handoffs.length, 1, 'queued for ServiceM8 once')
  assert.match(h.sent[0].bodyText, /Quote \$850\. View: https/, 'email recomposed with the edited total')
  assert.ok(h.logs.some((e) => e.event === 'quote_edited' || e.kind === 'quote_edited' || JSON.stringify(e).includes('quote_edited')))
})

test('a driveway-only enquiry does not wait on storeys', async () => {
  const h = harness()
  h.deps.assess.run = async () => ({ attributes: {}, quantities: { driveway: { quantity: 80, unit: 'm2', status: 'measured', uncertaintyPct: 8 } }, unknowns: [], lat: -36.9, lng: 174.9, propertyMatch: { ambiguous: false } })
  const { journey } = await h.engine.onInboundLead('biz', { id: 'job-dw', email: 'd@example.com', name: 'Dee', address: '5 Test Road, Howick', requested: ['driveway'] })
  assert.equal(journey.state, 'quote_sent')
})

// ---------- no paid AI: templates, secure forms, deterministic reading (15 Dec 2026) ----------
import { createTemplateComposer as _tplComposer } from './templates.js'
import { deterministicTriage as _detTriage } from './deterministicTriage.js'
function noAi(h) {
  const tpl = _tplComposer({ db: null, senderName: async () => 'Elliot', labels: { house_wash: 'House wash', driveway: 'Driveway clean' }, prepInstructions: () => ['Leave a tap available.'] })
  h.deps.compose = (j, kind, ctx) => tpl.compose(j, kind, ctx)
  h.deps.triage = async (j, email) => ({ ..._detTriage({ subject: email.subject, bodyText: email.body_text, journey: { state: j.state } }), selectedSlot: null, acceptance: null, scopeChange: [], photos: [], preferredTimes: [] })
  h.forms = []
  h.deps.clarify = { create: async (p) => { const token = 'tok' + (h.forms.length + 1); h.forms.push({ token, ...p }); return { token, url: `https://turnkeycrm.net/clarify.html?t=${token}` } } }
  h.deps.ai = { enabled: () => false, usage: () => ({ paidCallsToday: 0 }) }
  return h
}
const measured = () => ({ attributes: {}, quantities: { house_wash: { quantity: 62, unit: 'm', status: 'measured', uncertaintyPct: 6 } }, unknowns: [], lat: -36.9, lng: 174.9, propertyMatch: { ambiguous: false } })

test('no paid AI: a complete structured lead reaches quote_sent on templates alone, zero inference calls', async () => {
  const h = noAi(harness())
  h.deps.assess.run = async () => measured()
  const { journey } = await h.engine.onInboundLead('biz', { id: 'job-t', email: 'a@example.com', name: 'Alesha Marnewick', address: '106 Nelson Street, Howick', requested: ['house_wash'], propertyDetails: { storeys: 'two', rear_lower_level: 'no', access: [] } })
  assert.equal(journey.state, 'quote_sent', journey.blocked_reason + ' ' + JSON.stringify(h.logs.filter((l) => l.outcome === 'failed').map((l) => l.summary)))
  const quoteMail = h.sent.find((m) => m.kind === 'quote')
  assert.ok(quoteMail); assert.match(quoteMail.bodyText, /Hi Alesha,/); assert.match(quoteMail.bodyText, /Total: \$800 incl\. GST/); assert.match(quoteMail.bodyText, /quote\.html\?t=tok/)
  assert.equal(journey.data.facts.storeys_source, 'customer')
  assert.equal(journey.data.assessment.attributes.storeys.status, 'customer_reported')
  assert.equal(h.forms.length, 0, 'nothing to ask')
})

test('no paid AI: a lead with no storey detail is priced on a flagged estimate; the email says what was assumed', async () => {
  const h = noAi(harness())
  h.deps.assess.run = async () => measured()
  const { journey } = await h.engine.onInboundLead('biz', { id: 'job-u', email: 'm@example.com', name: 'Murti', address: '5 Example Street, Drury', requested: ['house_wash'] })
  assert.equal(journey.state, 'quote_sent')
  assert.equal(h.forms.length, 0, 'no clarification form')
  assert.equal(h.sent.some((m) => m.kind === 'questions'), false)
  assert.equal(journey.data.assessment.attributes.storeys.value, 1)
  assert.equal(journey.data.assessment.attributes.storeys.status, 'estimated')
  const quoteMail = h.sent.find((m) => m.kind === 'quote')
  assert.match(quoteMail.bodyText, /we have assumed it \(assumed single storey/i)
  assert.match(quoteMail.bodyText, /confirm on the day/)
})
test('no paid AI: a free-text reply during a journey goes to a person instead of being interpreted', async () => {
  const h = noAi(harness())
  h.deps.assess.run = async () => measured()
  const { journey } = await h.engine.onInboundLead('biz', { id: 'job-r', email: 'r@example.com', name: 'Ria', address: '7 Example Street, Howick', requested: ['house_wash'] })
  assert.equal(journey.state, 'quote_sent')
  await h.engine.onInboundEmail('biz', { ...h.email('e-reply'), from_address: 'r@example.com', subject: 'Re: your quote', body_text: 'actually it is two storeys at the back, can you re-check' })
  assert.equal(journey.state, 'escalated')
  assert.match(journey.blocked_reason, /needs a person/)
  assert.ok(h.approvals.some((a) => a.kind === 'customer_reply'))
})
test('no paid AI: a brand-new email enquiry gets the intake link, not a guess', async () => {
  const h = noAi(harness())
  const { journey } = await h.engine.onInboundEmail('biz', { ...h.email('e-new'), from_address: 'New Person <n@example.com>', subject: 'quote?', body_text: 'hi can you do my place' })
  assert.equal(journey.state, 'awaiting_info')
  const q = h.sent.find((m) => m.kind === 'questions')
  assert.match(q.bodyText, /clarify\.html/); assert.match(q.bodyText, /full street address/)
})

test('slot choice comes from the secure form; an unknown forecast leaves the booking unconfirmed', async () => {
  const h = noAi(harness())
  h.deps.assess.run = async () => measured()
  const origFind = h.deps.slots.find
  h.deps.slots.find = async (p) => { const r = await origFind(p); r.slots = r.slots.map((s) => ({ ...s, reasons: ['weather not checked'] })); return r }
  h.deps.slots.weatherForSlot = async () => ({ unknown: true })
  const { journey } = await h.engine.onInboundLead('biz', { id: 'job-w', email: 'w@example.com', name: 'Wen', address: '9 Example Street, Howick', requested: ['house_wash'], propertyDetails: { storeys: 'one', rear_lower_level: 'no' } })
  assert.equal(journey.state, 'quote_sent')
  await h.engine.onQuoteAccepted(journey.id)
  assert.equal(journey.state, 'slots_offered')
  const slotForm = h.forms.find((f) => f.purpose === 'slots')
  assert.ok(slotForm); assert.equal(slotForm.slots.length, 3)
  assert.match(h.sent.find((m) => m.kind === 'slots').bodyText, /1\. Option 1/)
  await h.engine.onStructuredAnswers(journey.id, { purpose: 'slots', answers: { slot: 2 } })
  assert.equal(journey.state, 'booking'); assert.equal(journey.data.slots.selected, 2)
  await h.engine.advance(journey)
  assert.equal(journey.state, 'escalated'); assert.match(journey.blocked_reason, /Weather could not be checked/)
  assert.equal(h.bookings.length, 0, 'nothing written to ServiceM8')
  // once the forecast is available and fine, the same choice books
  h.deps.slots.weatherForSlot = async () => ({ suitable: true })
  journey.state = 'booking'; journey.waiting_on = null; await h.engine.advance(journey)
  assert.equal(journey.state, 'confirmed'); assert.equal(h.bookings.length, 1)
  assert.match(h.sent.find((m) => m.kind === 'confirmation').bodyText, /Leave a tap available/)
})

// ---------- objection handling in Nova's voice (16 Dec 2026) ----------
import { detectObjection, objectionReply, OBJECTION_REPLIES, servicem8EmailTemplates } from './objections.js'
test('objections: common pushback phrasings are recognised, and nothing else is', () => {
  const cases = [
    ['Thanks, we are just getting a few other quotes first', 'other_quotes'],
    ['Hmm that is a bit too expensive for us sorry', 'too_expensive'],
    ['Seems like a lot for what it is to be honest', 'expensive_service'],
    ['Another company quoted us $400 less', 'others_cheaper'],
    ['Could you do it for less? Any discount for cash?', 'do_it_for_less'],
    ['I need to talk to my wife about it first', 'talk_to_partner'],
    ['Do you have a card I can keep?', 'card'],
    ["We've already got a guy who does our place", 'already_got_a_guy'],
    ['Yeah pretty happy with him thanks', 'happy_with_current'],
    ["Honestly not that happy with our current guy, he's always late", 'unhappy_with_current'],
    ["Thanks, I'll get back to you", 'get_back_to_you'],
  ]
  for (const [text, key] of cases) assert.equal(detectObjection(text)?.key, key, text)
  assert.equal(detectObjection('actually it is two storeys at the back, can you re-check'), null)
  assert.equal(detectObjection('Yes go ahead and book us in'), null)
  assert.equal(detectObjection(''), null)
  assert.equal(detectObjection("not happy with our current guy").hot, true)
})
test('objections: every reply is personal, carries no price and uses only the name and sender', () => {
  for (const [key, t] of Object.entries(OBJECTION_REPLIES)) {
    const r = objectionReply(key, { firstName: 'Jo', sender: 'Elliot' })
    assert.match(r.body, /^Hi Jo,/, key); assert.match(r.body, /Cheers,\nElliot$/, key)
    assert.doesNotMatch(r.body, /\{\{/, key)
    assert.doesNotMatch(r.body, /\$\d+(?!M)/, `${key}: no dollar figures beyond the insurance cover`)
    assert.doesNotMatch(t.body, /99%|most expensive asset|No problem\. When do you think/, `${key}: not the Shark script`)
  }
  assert.equal(objectionReply('unhappy_with_current', { firstName: 'Jo' }), null, 'a hot lead is called, not emailed')
  const sm8 = servicem8EmailTemplates()
  assert.equal(sm8.length, Object.keys(OBJECTION_REPLIES).length)
  assert.match(sm8[0].body, /\{job\.contact_first\}/); assert.ok(sm8.every((t) => t.name.length <= 50), 'ServiceM8 caps names at 50 chars')
})
test('no paid AI: a quoted customer who says they are getting other quotes gets Nova\'s reply drafted, not an escalation', async () => {
  const h = noAi(harness({ gate: async ({ step }) => (step === 'answer_question' ? { action: 'approve', reasons: ['draft mode'] } : { action: 'execute', reasons: [] }) }))
  h.deps.assess.run = async () => measured()
  h.deps.senderName = async () => 'Elliot'
  const { journey } = await h.engine.onInboundLead('biz', { id: 'job-o', email: 'o@example.com', name: 'Olive Brown', address: '9 Example Street, Howick', requested: ['house_wash'] })
  assert.equal(journey.state, 'quote_sent')
  const before = h.approvals.length
  await h.engine.onInboundEmail('biz', { ...h.email('e-obj'), from_address: 'o@example.com', subject: 'Re: your quote', body_text: 'Thanks Elliot, we are getting a couple of other quotes before deciding.' })
  assert.notEqual(journey.state, 'escalated')
  const a = h.approvals.at(-1)
  assert.equal(h.approvals.length, before + 1)
  assert.equal(a.kind, 'email_draft'); assert.match(a.title, /getting other quotes/)
  assert.match(a.payload.bodyText, /^Hi Olive,/); assert.match(a.payload.bodyText, /smart to compare/); assert.match(a.payload.bodyText, /Cheers,\nElliot$/)
  assert.equal(a.payload.objection, 'other_quotes')
  assert.deepEqual(journey.data.objections.map((o) => o.key), ['other_quotes'])
})
test('no paid AI: a customer unhappy with their current cleaner is a hot lead for a call, no email drafted', async () => {
  const h = noAi(harness())
  h.deps.assess.run = async () => measured()
  const { journey } = await h.engine.onInboundLead('biz', { id: 'job-h', email: 'h@example.com', name: 'Hemi', address: '3 Example Street, Howick', requested: ['house_wash'] })
  assert.equal(journey.state, 'quote_sent')
  await h.engine.onInboundEmail('biz', { ...h.email('e-hot'), from_address: 'h@example.com', subject: 'Re: your quote', body_text: "We have a guy already but honestly not happy with him, he is always late and misses bits" })
  assert.equal(journey.state, 'escalated')
  assert.match(journey.blocked_reason, /Hot lead/)
  const a = h.approvals.at(-1)
  assert.equal(a.kind, 'customer_reply'); assert.equal(a.priority, 'high')
  assert.equal(h.sent.some((m) => m.kind === 'answer'), false)
})

test('a decline by email closes the journey and marks the ServiceM8 job Unsuccessful (Elliot, 21 Dec 2026)', async () => {
  const h = harness()
  const marked = []
  h.deps.markJobUnsuccessful = async (j) => { marked.push(j.id); return 'was Quote' }
  const { journey } = await h.engine.onInboundEmail('biz', h.email('e1'))
  h.deps.triage = async () => ({ category: 'quote_acceptance', confidence: 0.95, summary: 'No thanks, going elsewhere', escalations: [], extracted: {}, acceptance: 'declined' })
  await h.engine.onInboundEmail('biz', h.email('e2'))
  assert.equal(journey.state, 'declined')
  assert.deepEqual(marked, [journey.id])
  assert.ok(h.logs.some((l) => l.stage === 'quote_marked_unsuccessful' && l.outcome === 'success'))
})

test('an email whose first reading fails is read again on the next pass, and makes no customer record meanwhile', async () => {
  const h = harness()
  const triage = h.deps.triage
  let fail = true
  let customers = 0
  h.deps.identity.resolveCustomer = async ({ email }) => { customers++; return { customerId: 'c-' + email, created: true } }
  h.deps.triage = async (j, email) => { if (fail) throw new Error('model unavailable'); return triage(j, email) }
  await assert.rejects(h.engine.onInboundEmail('biz', h.email('e1')), /model unavailable/)
  const [j] = [...h.store.rows.values()]
  assert.equal(j.state, 'new'); assert.equal(customers, 0)
  await h.engine.tickOne(j); assert.equal(customers, 0, 'a tick on an unread enquiry creates nothing')
  fail = false
  const again = await h.engine.onInboundEmail('biz', h.email('e1'))
  assert.equal(again.duplicate, undefined, 'the retry is not treated as already handled')
  assert.notEqual(again.journey.state, 'new'); assert.ok(again.journey.data.lastTriage)
  assert.equal(again.journey.data.emails.filter((x) => x.id === 'e1').length, 1)
})

test('an email enquiry never read is closed after three days instead of being woken every pass', async () => {
  const h = harness()
  h.deps.triage = async () => { throw new Error('model unavailable') }
  await assert.rejects(h.engine.onInboundEmail('biz', h.email('e1')))
  const [j] = [...h.store.rows.values()]
  j.created_at = new Date(h.deps.now()).toISOString()
  h.tick(2 * 86400000); await h.engine.tickOne(j); assert.equal(j.state, 'new')
  h.tick(2 * 86400000); await h.engine.tickOne(j)
  assert.equal(j.state, 'closed'); assert.equal(j.blocked_reason, 'never read'); assert.equal(h.sent.length, 0)
})

test('an approved quote whose ServiceM8 transfer failed is retried by the worker and sent once the transfer lands', async () => {
  const settled = []
  const h = harness({ quoteDelivery: 'servicem8', gate: async () => ({ action: 'approve', reasons: ['Draft Only mode'], priority: 'normal' }) })
  h.deps.approvals.settle = async (a) => { settled.push(a) }
  const { journey } = await h.engine.onInboundLead('biz', { id: 'job-r', email: 'r@example.com', name: 'Ray', address: '12 Example Street, Takapuna, Auckland', requested: ['house_wash'] })
  const key = 'job1:gen:quote:fp:cf'
  h.handoffStatuses[key] = { state: 'failed', done: false, failed: true, url: null, message: 'ServiceM8 rate limit reached' }
  await assert.rejects(h.engine.onApprovalDecision(journey.id, { status: 'approved', actor: 'elliot' }), (e) => e.willRetry === true && /rate limit/.test(e.message))
  assert.equal(journey.state, 'quoting')
  assert.equal(journey.waiting_on, 'system', 'no longer parked on the approval, so the worker picks it up')
  assert.ok(journey.next_action_at)
  // Still failing on the first retry: it waits again, and nothing is marked sent.
  h.tick(3 * 60000)
  assert.deepEqual(await h.engine.tick('biz'), [])
  assert.equal(journey.state, 'quoting')
  assert.equal(journey.data.sendRetry.attempts, 1)
  // The transfer recovers: the next pass sends the quote and settles the approval.
  h.handoffStatuses[key] = { state: 'succeeded', done: true, failed: false, url: 'https://go.servicem8.com/OpenJob/abc', message: null }
  h.tick(6 * 60000)
  assert.deepEqual(await h.engine.tick('biz'), [journey.id])
  assert.equal(journey.state, 'quote_sent')
  assert.equal(journey.data.pendingAction, null)
  assert.equal(journey.data.sendRetry, null)
  assert.equal(settled.length, 1)
  assert.equal(settled[0].result.servicem8Url, 'https://go.servicem8.com/OpenJob/abc')
  assert.equal(h.handoffs.length, 1, 'the transfer is not queued a second time')
})

test('a transfer that never recovers goes to a person after the last retry', async () => {
  const h = harness({ quoteDelivery: 'servicem8', gate: async () => ({ action: 'approve', reasons: ['Draft Only mode'], priority: 'normal' }) })
  const { journey } = await h.engine.onInboundLead('biz', { id: 'job-s', email: 's@example.com', name: 'Sam', address: '12 Example Street, Takapuna, Auckland', requested: ['house_wash'] })
  h.handoffStatuses['job1:gen:quote:fp:cf'] = { state: 'failed', done: false, failed: true, url: null, message: 'ServiceM8 rejected the company' }
  await assert.rejects(h.engine.onApprovalDecision(journey.id, { status: 'approved', actor: 'elliot' }))
  for (let i = 0; i < 8 && journey.state === 'quoting'; i++) { h.tick(3 * 3600000); await h.engine.tick('biz') }
  assert.equal(journey.state, 'escalated')
  assert.match(journey.blocked_reason, /kept failing the transfer \(7 tries\)/)
  assert.equal(h.sent.length, 0)
})
