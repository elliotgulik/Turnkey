// Production dependencies for the journey engine: the real Supabase store,
// Claude triage/compose, LINZ assessment, the shared pricing engines, Gmail
// sending, ServiceM8 booking, staff profiles and the autonomy gate.
// journey.js never imports any of this; tests inject fakes instead.
import { belowMarginFloor } from './quoteEngine.js'
import { gateAction } from './automationPolicy.js'
import { createSm8Messaging, createEmailRouter } from './sm8Messaging.js'
import { createOutbound } from './outbound.js'
import { createRecords } from './quoteRecord.js'
import { createBookingWriter } from './sm8Booking.js'
import { createHandoffSync } from './handoffSync.js'
import { createLinz } from './linz.js'
import { createAssessor, SERVICE_TOLERANCE_PCT } from './propertyAssessment.js'
import { createArcgisOutlines, createOverpassOutlines, createNominatimGeocoder } from './outlineProviders.js'
import { createPropertyCache, propertyKey } from './propertyCache.js'
import { createStoreyAssessor, createStreetViewProvider } from './storeys.js'
import { createAiProvider } from './aiProvider.js'
import { createTemplateComposer } from './templates.js'
import { deterministicTriage } from './deterministicTriage.js'
import { detectObjection } from './objections.js'
import { createCorrections } from './corrections.js'
import { createLearning, adjustRates } from './learning.js'
import { createClarifications } from './clarifications.js'
import { createQuoteWorkflow, runContext } from './quoteWorkflow.js'
import { createTracedFetch, createRateLimiter } from './concurrency.js'
import { createValidation } from './validation.js'
import { findSlots, formatNz, nzDateString, DEFAULT_SCHEDULING_RULES } from './scheduling.js'
import { createWeatherProvider, weatherSettingsFor } from './weatherProvider.js'
import { SERVICES } from './serviceTaxonomy.js'
import { equipmentRules, kitsFor, createEquipmentCheck } from './sharedEquipment.js'
import { wallClock } from './sm8Booking.js'
import { effortRates, effortQuote } from './effortPricing.js'

const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }
const LABEL = Object.fromEntries(Object.entries(SERVICES || {}).map(([k, v]) => [k, v.label || k]))

/**
 * @param {object} o
 * @param {object} o.db            service-role Supabase client
 * @param {object} o.assistant     createEmailAssistant()
 * @param {Function} o.recommend   aiRoutes.recommend(businessId, body) – the quoting pipeline
 * @param {Function} o.globalControls, o.settingsMap, o.log, o.enqueueApproval  aiRoutes helpers
 * @param {Function} o.getValidAccessToken
 * @param {object} o.gmail         providers/gmail.js
 * @param {object} o.salesPlatform { request, connection, readList, queueHandoff, handoffStatus }
 */
export function createJourneyDeps(o) {
  const { db, assistant, recommend, globalControls, settingsMap, log, enqueueApproval, now = () => Date.now() } = o
  // Every external property lookup goes through one traced fetch: per-run
  // request counts for the workflow, and conservative pacing for the shared
  // public providers (Nominatim 1/s, Overpass 1 at a time).
  const fetchImpl = createTracedFetch(o.fetchImpl || globalThis.fetch, () => runContext.getStore(), { limiters: {
    'nominatim.openstreetmap.org': createRateLimiter({ perSecond: 1, concurrent: 1, now }),
    'overpass-api.de': createRateLimiter({ perSecond: 1, concurrent: 1, now }),
    'services.arcgis.com': createRateLimiter({ perSecond: 4, concurrent: 2, now }),
    'data.linz.govt.nz': createRateLimiter({ perSecond: 8, concurrent: 4, now }),
  } })
  const linz = o.linz || createLinz({ fetchImpl })
  // Paid inference is opt-in (DUET_AI_PROVIDER). Off means every routine step runs on deterministic code and templates.
  const ai = o.ai || createAiProvider({ assistant: assistant || null, now })
  const vision = o.vision !== undefined ? o.vision : (ai.enabled('imagery') ? { describeProperty: ai.describeProperty } : null)
  const validation = createValidation({ db, assessor: null, now })
  const outlines = o.outlines || [createArcgisOutlines({ fetchImpl }), createOverpassOutlines({ fetchImpl })]
  const geocoder = o.geocoder === undefined ? createNominatimGeocoder({ fetchImpl }) : o.geocoder
  const assessor = createAssessor({ db, linz, vision, now, validation, outlines, geocoder })
  const cache = { ...createPropertyCache({ db, now }), key: propertyKey }
  const corrections = createCorrections({ db })
  const learning = createLearning({ db })
  const streetView = o.streetView === undefined ? createStreetViewProvider({ fetchImpl }) : o.streetView
  const storeys = o.storeys || createStoreyAssessor({ streetView, vision: ai.enabled('imagery') ? ai : null, now })
  validation.assessor = assessor
  const records = createRecords({ db, frontendOrigin: o.frontendOrigin, now })
  const clarify = o.clarify || createClarifications({ db, now, publicOrigin: o.frontendOrigin })
  const gmailOutbound = o.outbound || createOutbound({ db, getValidAccessToken: o.getValidAccessToken, gmail: o.gmail, now })
  // Customer email goes through ServiceM8 (on the job diary) whenever the connection may send; Gmail plus a diary copy otherwise.
  const sm8Messaging = o.sm8Messaging !== undefined ? o.sm8Messaging : (o.salesPlatform?.request ? createSm8Messaging({ db, request: o.salesPlatform.request, connection: o.salesPlatform.connection, now }) : null)
  const outbound = o.outbound && o.sm8Messaging === undefined ? o.outbound : createEmailRouter({ messaging: sm8Messaging, outbound: gmailOutbound })
  const booking = o.booking || createBookingWriter({ db, sm8: o.salesPlatform, now })
  // TurnKey's own ServiceM8 transfer (queueHandoff/handoffStatus on the sales platform), never a parallel export.
  const handoff = o.handoff || createHandoffSync({ sm8: o.salesPlatform })
  const weatherProviders = new Map()
  async function weatherFor(businessId) {
    if (!weatherProviders.has(businessId)) weatherProviders.set(businessId, createWeatherProvider({ settings: await weatherSettingsFor(db, businessId), fetchImpl: o.weatherFetch, now }))
    return weatherProviders.get(businessId)
  }
  // Who Radar signs customer emails as: the business's chosen assistant name (pricing_config.assistant.signOff), else the Gmail sender's owner.
  async function senderName(businessId) {
    const biz = await unwrap(db.from('businesses').select('pricing_config').eq('id', businessId).maybeSingle()).catch(() => null)
    const chosen = String(biz?.pricing_config?.assistant?.signOff || '').trim()
    if (chosen) return chosen.slice(0, 40)
    try { const s = await gmailOutbound.sender(businessId); return /luca/i.test(s.auth.account.email_address || '') ? 'Luca' : 'Elliot' } catch { return 'Elliot' }
  }
  async function monthSpend(businessId) {
    const from = new Date(now()); from.setUTCDate(1); from.setUTCHours(0, 0, 0, 0)
    const rows = await unwrap(db.from('ai_spend_log').select('est_nzd').eq('business_id', businessId).gte('created_at', from.toISOString()))
    return rows.reduce((t, r) => t + Number(r.est_nzd || 0), 0)
  }
  async function recordSpend(businessId, purpose, usage, model, journeyId) {
    if (!usage) return
    const inTok = Number(usage.input_tokens || 0), outTok = Number(usage.output_tokens || 0)
    const usd = (inTok * (o.pricePerMTokIn ?? 4) + outTok * (o.pricePerMTokOut ?? 20)) / 1e6
    await db.from('ai_spend_log').insert({ business_id: businessId, purpose, model, input_tokens: inTok, output_tokens: outTok, est_nzd: Math.round(usd * (o.usdToNzd ?? 1.7) * 10000) / 10000, journey_id: journeyId || null })
  }

  // ---------- store ----------
  const store = {
    async createJourney(j) { return unwrap(db.from('ai_journeys').insert(j).select('*').single()) },
    async saveJourney(j) { const { id, created_at, ...rest } = j; await unwrap(db.from('ai_journeys').update(rest).eq('id', id).eq('business_id', j.business_id)) },
    async getJourney(id) { return unwrap(db.from('ai_journeys').select('*').eq('id', id).maybeSingle()) },
    async findJourneyByThread(businessId, threadId) { return (await unwrap(db.from('ai_journeys').select('*').eq('business_id', businessId).eq('thread_id', threadId).order('created_at', { ascending: false }).limit(1)))[0] || null },
    async findOpenJourneyByEmail(businessId, email) { return (await unwrap(db.from('ai_journeys').select('*').eq('business_id', businessId).eq('email_address', email).not('state', 'in', '("closed","declined")').order('created_at', { ascending: false }).limit(1)))[0] || null },
    async dueJourneys(businessId, nowIso, limit) { return unwrap(db.from('ai_journeys').select('*').eq('business_id', businessId).lte('next_action_at', nowIso).neq('waiting_on', 'approval').order('next_action_at').limit(limit)) },
  }

  // ---------- gate ----------
  async function gate(p) {
    const [g, settings] = await Promise.all([globalControls(p.businessId), settingsMap(p.businessId)])
    // Quote follow-ups use their own automation once an owner switches it on (so they can go autonomous
    // alone); until then they follow the email assistant, whose Draft mode parks them for approval.
    const key = ['create_booking', 'offer_slots', 'cancel_booking', 'release_booking', 'booking_reminder'].includes(p.step) ? 'auto_booking' : p.step === 'send_quote' ? 'quote_generation' : p.step === 'quote_followup' && settings.quote_followups?.enabled ? 'quote_followups' : 'email_assistant'
    const setting = settings[key]
    const measurement = p.step === 'send_quote' || p.step === 'create_booking' ? { validationBacked: !!p.journey?.data?.assessment?.validationBacked, reliable: p.journey?.data?.quote?.reliable !== false } : null
    return gateAction({ global: g, setting, confidence: p.confidence, escalations: p.escalations, category: p.category, valueInclGst: p.valueInclGst, kind: p.kind || (key === 'auto_booking' ? 'booking' : 'email'), step: p.step, uncertaintyPct: p.uncertaintyPct, measurement, spend: { monthNzd: await monthSpend(p.businessId) }, env: { liveLock: process.env.AI_LIVE_ACTIONS_LOCK === '1' } })
  }

  // ---------- approvals ----------
  const approvals = {
    async request(a) {
      return enqueueApproval(a.businessId, { kind: a.kind, automation: a.step === 'send_quote' ? 'quote_generation' : /booking|slots/.test(a.step) ? 'auto_booking' : 'email_assistant', idempotency_key: a.idempotencyKey, priority: a.priority, title: a.title, reason: a.reason, confidence: a.confidence ?? null, customer_id: a.customerId || null, job_id: a.jobId || null, journey_id: a.journeyId, payload: a.payload })
    },
    /** An approval that failed on the ServiceM8 transfer and was then sent on retry: show it as done. */
    async settle({ businessId, journeyId, idempotencyKey, result }) {
      const r = result && typeof result === 'object' ? result : {}
      const { error } = await db.from('ai_approval_items').update({ status: 'executed', executed_at: new Date(now()).toISOString(), execution_result: { ok: true, by: 'journey_retry', delivery: r.delivery || null, servicem8Url: r.servicem8Url || null, servicem8State: r.servicem8State || null, jobId: r.jobId || null } })
        .eq('business_id', businessId).eq('journey_id', journeyId).eq('idempotency_key', idempotencyKey).eq('status', 'failed')
      if (error) throw error
    },
  }

  // ---------- triage ----------
  async function triage(j, email) {
    const d = j.data || {}
    const customer = j.customer_id ? await unwrap(db.from('customers').select('id,name,address').eq('business_id', j.business_id).eq('id', j.customer_id).maybeSingle()) : null
    const thread = email.thread_id ? await unwrap(db.from('emails').select('direction,sent_at,body_text,snippet').eq('business_id', j.business_id).eq('thread_id', email.thread_id).lt('sent_at', email.sent_at).order('sent_at').limit(10)) : []
    const t = !ai.enabled('triage') ? deterministicTriage({ subject: email.subject || '', bodyText: email.body_text || email.snippet || '', journey: { state: j.state } }) : await ai.triage({
      subject: email.subject || '', from: email.from_address || '', bodyText: email.body_text || email.snippet || '',
      thread: thread.map((m) => ({ direction: m.direction, sentAt: m.sent_at, text: m.body_text || m.snippet || '' })), customer,
      journey: { state: j.state, askedQuestions: (d.questions?.asked || []).map((q) => q.question || q.key), offeredSlots: (d.slots?.offered || []).map((s) => ({ option: s.option, label: s.label })), quoteTotalInclGst: d.quote?.customerTotalInclGst, requestedServices: d.requested || [] },
    })
    // Pushback on a quote is read by fixed rules whichever triage ran, so Nova's objection replies apply in both modes.
    if (['quote_sent', 'quoting'].includes(j.state) && !['quote_acceptance', 'cancellation', 'booking_request'].includes(t.category)) {
      const ob = detectObjection(email.body_text || email.snippet || '')
      if (ob) { t.category = 'objection'; t.objection = ob; t.escalations = (t.escalations || []).filter((e) => !['complaint', 'discount', 'negotiation'].includes(e)) }
    }
    await db.from('ai_email_triage').upsert({ business_id: j.business_id, email_id: email.id, category: t.category, confidence: t.confidence, extracted: t.extracted, missing_fields: t.missingFields, escalation_reasons: t.escalations, injection_suspected: t.injectionSuspected, model: t.model, prompt_version: t.promptVersion }, { onConflict: 'business_id,email_id' })
    const r = t.reply || {}
    return { ...t, selectedSlot: r.selectedOption ?? null, acceptance: r.acceptance ?? null, answers: r.answers || {}, scopeChange: r.additionalServices || [], photos: r.photosAttached ? [{ emailId: email.id }] : [], preferredTimes: t.extracted?.preferred_times || [] }
  }

  // ---------- compose ----------
  const templates = o.templates || createTemplateComposer({ db, senderName, labels: LABEL, prepInstructions })
  // Appointment offers and booking confirmations carry only times the scheduler found, so they are
  // fixed wording: no model writes a date, and a reached AI limit can never strand an accepted quote.
  const FIXED_KINDS = new Set(['slots', 'confirmation', 'reschedule'])
  async function compose(j, kind, ctx) {
    if (!ai.enabled('compose') || FIXED_KINDS.has(kind)) return templates.compose(j, kind, ctx)
    const d = j.data || {}
    const first = (d.facts?.name || '').split(' ')[0] || null
    const sender = await senderName(j.business_id)
    const base = { business: 'Nova Exterior', phone: '022 091 1825', property_address: d.facts?.property_address || null, services: (d.requested || []).map((s) => LABEL[s] || s) }
    let facts, instructions
    switch (kind) {
      case 'questions':
        facts = { ...base, questions_to_ask: ctx.items.map((i) => i.question || defaultQuestion(i.key)), round: ctx.round }
        instructions = 'Thank them for the enquiry, say we would love to help, and ask ONLY the listed questions (numbered if more than one). If a question asks for photos, explain two or three phone photos (front, back, one side) are enough. No prices.'
        break
      case 'nudge':
        facts = { ...base, questions_still_open: ctx.items.map((i) => i.question || defaultQuestion(i.key)) }
        instructions = 'A short, friendly follow-up: we are still keen to quote and just need the listed details. No prices.'
        break
      case 'quote': {
        const q = ctx.quote
        facts = { ...base, quote: { lines: q.lines.map((l) => ({ service: LABEL[l.service] || l.service, measurement: l.quantity != null ? `${l.quantity} ${l.unit || ''}`.trim() : 'as discussed', price_incl_gst: l.priceInclGst })), total_incl_gst: q.customerTotalInclGst, valid_days: 30, package_discount_pct: q.packageDiscountRate ? Math.round(q.packageDiscountRate * 100) : 0 }, quote_link: '{{quote_link}}', payment_terms: '7 days', assumptions: q.assumptions || [] }
        instructions = 'Present the quote: one line per service with its price incl. GST and the total. State the measurement basis in plain words (e.g. "based on the house outline and a two-storey home"). Say they can approve it online at {{quote_link}} or just reply "yes". Mention the assumptions briefly if any. Do not add services or discounts.'
        break
      }
      case 'answer':
        facts = { ...base, quote_total_incl_gst: ctx.quote?.customerTotalInclGst ?? null, quote_lines: ctx.quote?.lines?.map((l) => ({ service: LABEL[l.service] || l.service, price_incl_gst: l.priceInclGst })) ?? null, offered_times: ctx.slots?.map((s) => s.label) ?? null, booking: ctx.booking?.slot?.label ?? null, policies: { cancellation: '10% fee for cancellations under 24 hours', payment: 'payment within 7 days', roof_treatment_prep: 'disconnect tank downpipes at least 3 days before a roof treatment', no_cedar: 'we do not wash cedar houses' } }
        instructions = `Answer the customer's question using only the facts. The question (from the newest email): ${ctx.question}. If the facts do not cover it, set needs_human=true.`
        break
      case 'slots':
        facts = { ...base, appointment_options: ctx.slots.map((s) => ({ option: s.option, when: s.label, time_hhmm: s.hhmm || null })), job_total_incl_gst: ctx.quote?.customerTotalInclGst, how_long: ctx.quote?.duration?.recommendedBookingMin ? `about ${Math.round(ctx.quote.duration.recommendedBookingMin / 30) / 2} hours` : null }
        instructions = 'Thank them for approving the quote and offer the numbered appointment options exactly as given. Ask them to reply with the option number, or suggest other days if none suit. Say the time is weather-dependent and we will confirm the day before. Do not say the booking is confirmed.'
        break
      case 'confirmation':
        facts = { ...base, booking: { when: ctx.booking?.slot?.label || ctx.booking?.label, services: (ctx.services || []).map((s) => LABEL[s] || s), total_incl_gst: ctx.quote?.customerTotalInclGst }, preparation: prepInstructions(ctx.services || []), reminders: 'An SMS reminder is sent the evening before; payment is due within 7 days of the job.' }
        instructions = 'Confirm the booking (it is now in our schedule), restate the time and services, list the preparation steps as bullet points, and say what happens if the weather turns (we will text to reschedule). Warm and brief.'
        break
      default:
        facts = base; instructions = String(ctx.instructions || 'Reply helpfully using only the facts.')
    }
    const styleExamples = await o.styleExamples?.(j.business_id).catch(() => []) || []
    const lessons = await corrections.lessons(j.business_id).catch(() => [])
    let r
    try { r = await ai.compose({ kind, senderName: sender, customerFirstName: first, facts: lessons.length ? { ...facts, owner_corrections: lessons } : facts, instructions, subject: d.subject || null, styleExamples }) } catch (e) { if (e?.code === 'AI_LIMIT') return templates.compose(j, kind, ctx); throw e } // limit reached mid-step: fixed wording, never a stalled customer
    await recordSpend(j.business_id, 'compose', r.usage, r.model, j.id).catch(() => {})
    return r
  }

  // ---------- quote ----------
  const quote = {
    async build(p) {
      const measured = p.lines.filter((l) => l.quantity != null)
      if (!measured.length) return { ok: false, reason: 'No measured quantity for any requested service' }
      const config = await unwrap(db.from('businesses').select('pricing_config,home_lat,home_lng').eq('id', p.businessId).maybeSingle())
      const home = config?.home_lat != null ? { lat: config.home_lat, lng: config.home_lng } : DEFAULT_SCHEDULING_RULES.homeBase
      const travelKm = p.lat != null ? haversineKm(home, { lat: p.lat, lng: p.lng }) * 1.35 : undefined
      const r = await recommend(p.businessId, { lines: measured.map(l => ({ service: l.service, quantity: l.quantity, unit: l.unit, sides: l.sides })), storeys: p.storeys, access: p.access, travelKm, ownerCrew: 1 })
      // Keep the owner's recent effort calibration. Each line's recommendation is
      // either that baseline, its unit-compatible rate card, or validated history.
      // Owner price corrections nudge a service's rates once there are three or more (bounded ±15%).
      const learnedFactors = await learning.factors(p.businessId).catch(() => ({}))
      const eq = effortQuote(adjustRates(effortRates(config?.pricing_config), learnedFactors), { lines: measured, storeys: p.storeys, access: p.access,
        priceLine: l => {
          const e = r.historical.estimates[measured.indexOf(l)]
          return e?.estimateExGst > 0 ? { priceInclGst: e.estimateExGst * 1.15, basis: e.basis } : null
        } })
      if (eq.unpriced.length) return { ok: false, reason: `No unit-compatible price for ${eq.unpriced.join(', ')}` }
      const q = { ...r.quote, ...eq }
      if (Object.keys(learnedFactors).length) q.learnedFactors = learnedFactors
      const unknownUncertainty = eq.lines.some(l => !Number.isFinite(l.uncertaintyPct))
      // Shared outline errors are correlated. Do not make several services look
      // more precise than their inputs; this is not a validated error interval.
      const uncertaintyPct = unknownUncertainty ? null : Math.round(eq.lines.reduce((t,l) => t + l.listInclGst*l.uncertaintyPct,0)/Math.max(1,eq.listTotalInclGst)*10)/10
      const lines = eq.lines.map(l => ({ ...l, label: LABEL[l.service] || l.service }))
      const costExGst = r.cost?.totalCost ?? q.estimatedCost
      const operatingMargin = costExGst > 0 ? 1-costExGst/eq.recommendedExGst : null
      // Below the floor only when the margin misses the target by more than the leeway.
      const belowMinimum = belowMarginFloor(operatingMargin, q.targetMargin)
      const escalations = [...r.escalations]
      // Flag the calibrated price for review instead of silently raising it or
      // claiming it meets the margin floor. Accepted customer prices stay saved.
      if (belowMinimum) escalations.push('below_minimum_margin')
      if (Number.isFinite(operatingMargin) && operatingMargin < 0) escalations.push('below_cost')
      if (unknownUncertainty) escalations.push('uncertain_pricing')
      const unmeasured = p.lines.filter(l => l.quantity == null).map(l => l.service)
      return {
        ok: true, fingerprint: `${measured.map(l => `${l.service}:${l.quantity}`).join('|')}:${eq.customerTotalInclGst}`,
        lines, recommendedExGst: q.recommendedExGst, gst: q.gst, customerTotalInclGst: q.customerTotalInclGst, minimumExGst: q.minimumExGst, packageDiscountRate: q.packageDiscountRate,
        belowMinimum, pricingMethod: 'evidence_based_effort', listTotalInclGst: eq.listTotalInclGst,
        estimatedCost: costExGst, operatingMargin, targetMargin: q.targetMargin,
        uncertaintyPct, confidenceScore: r.pricingConfidence === 'high' ? 1 : r.pricingConfidence === 'medium' ? 0.9 : 0.7, pricingConfidence: r.pricingConfidence,
        duration: { ...r.duration, uncertaintyPct },
        reliable: !unknownUncertainty && measured.length === p.lines.length && measured.every(l => ['measured','customer_reported'].includes(l.status)),
        pricingEvidence: r.historical.estimates.map((e,i) => ({ service: measured[i].service, selection:e.selection, basis:e.basis, validation:e.validation })),
        assumptions: [p.storeys > 1 ? `${p.storeys}-storey home` : 'single-storey home', ...unmeasured.map(s => `${LABEL[s] || s} not included: needs a measurement`), ...(belowMinimum ? ['Calibrated price is below the configured target-margin floor; staff review required'] : [])],
        escalations, acceptance: r.acceptance, comparables: r.comparables?.length || 0,

      }
    },
  }

  // ---------- slots ----------
  const slots = {
    /** Re-check the forecast for one chosen slot right before booking. unknown:true means it could not be checked. */
    async weatherForSlot({ businessId, lat, lng, slot }) {
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { unknown: true, reason: 'no coordinates' }
      const wx = await weatherFor(businessId)
      return wx.forDate(lat, lng, nzDateString(new Date(slot.startUtc)))
    },
    async find(p) {
      const staffRows = await unwrap(db.from('ai_staff_profiles').select('*').eq('business_id', p.businessId).eq('active', true))
      if (!staffRows.length) return { slots: [], rejected: { crew: 1 }, horizonDays: 14, reason: 'No crew profiles' }
      const cfgRow = await unwrap(db.from('businesses').select('pricing_config').eq('id', p.businessId).maybeSingle()).catch(() => null)
      // "No bookings before this day" (Elliot, 22 Dec 2026: nothing before 3 Jan): never offer or take an earlier one.
      const floor = /^\d{4}-\d{2}-\d{2}$/.test(String(cfgRow?.pricing_config?.schedulingRules?.noBookingsBefore || '')) ? cfgRow.pricing_config.schedulingRules.noBookingsBefore : null
      const tomorrow = nzDateString(new Date(now() + 86400000))
      const from = floor && floor > tomorrow ? floor : tomorrow
      if (floor && (!p.fromDate || p.fromDate < floor)) p = { ...p, fromDate: floor }
      // A later start (a customer asking for "late January") reads the calendar out to two weeks past that day.
      const later = /^\d{4}-\d{2}-\d{2}$/.test(String(p.fromDate || '')) && p.fromDate >= from && p.fromDate > tomorrow ? Date.parse(`${p.fromDate}T00:00:00Z`) : null
      const to = new Date((later && later < now() + 200 * 86400000 ? later : now()) + 16 * 86400000).toISOString()
      const [events, reserved] = await Promise.all([
        unwrap(db.from('calendar_events').select('start_time,end_time,details,title').eq('business_id', p.businessId).gte('start_time', new Date(now()).toISOString()).lte('start_time', to)),
        unwrap(db.from('ai_bookings').select('staff_key,start_utc,end_utc').eq('business_id', p.businessId).in('status', ['reserved', 'written', 'confirmed']).gte('start_utc', new Date(now()).toISOString())),
      ])
      const existing = [
        ...events.map((e) => ({ staffIds: e.details?.assignedStaffIds || staffRows.map((s) => s.staff_key), startUtc: e.start_time, endUtc: e.end_time, lat: e.details?.lat, lng: e.details?.lng, jobId: e.details?.jobUuid || e.details?.jobId || null })),
        ...reserved.map((b) => ({ staffIds: [b.staff_key], startUtc: b.start_utc, endUtc: b.end_utc })),
      ]
      const wx = await weatherFor(p.businessId)
      const gearKits = equipmentRules(cfgRow?.pricing_config?.schedulingRules)
      const gearNeeds = kitsFor({ services: p.job?.services || [] }, gearKits)
      const found = await findSlots({
        rules: cfgRow?.pricing_config?.schedulingRules || {},
        job: p.job, staff: staffRows.map((s) => ({ id: s.staff_key, name: s.display_name, skills: s.skills, independent: s.independent, unavailable: s.unavailable_days })),
        existing, preferences: p.preferences, fromDate: p.fromDate || from, horizonDays: 14,
        weather: p.job.lat != null ? (date) => wx.forDate(p.job.lat, p.job.lng, date) : undefined,
        limit: gearNeeds.length ? 15 : p.limit,
      })
      // Shared gear (one set of window cleaning equipment): drop times when it is already out on another job.
      // If ServiceM8 cannot be read here the times stay; the booking itself re-checks and re-offers.
      if (gearNeeds.length && o.salesPlatform?.readList && found.slots.length) {
        const check = createEquipmentCheck({ readList: o.salesPlatform.readList }), cacheMap = new Map(), kept = []
        let dropped = 0
        for (const sl of found.slots) {
          const gear = await check.clash(p.businessId, { needs: gearNeeds, startWall: wallClock(sl.startUtc), endWall: wallClock(sl.endUtc), kits: gearKits, cache: cacheMap }).catch(() => null)
          if (gear) dropped++; else kept.push(sl)
          if (kept.length >= (p.limit || 5)) break
        }
        found.slots = kept
        if (dropped) found.rejected = { ...found.rejected, equipment: dropped }
      } else if (gearNeeds.length) found.slots = found.slots.slice(0, p.limit || 5)
      return { ...found, slots: found.slots.map((s) => ({ ...s, staffIds: s.staffIds?.length ? s.staffIds : (s.crew?.ids || []), label: formatNz(new Date(s.startUtc)), hhmm: new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(s.startUtc)) })), horizonDays: 14 }
    },
  }

  const workflow = o.workflow || createQuoteWorkflow({ db, now, assess: assessor, cache, quote, records: { createQuote: records.createQuote }, handoff, readList: o.salesPlatform?.readList, settingsMap })

  return {
    store, log, gate, approvals, triage, compose, now, workflow, cache, storeys, streetView, ai, templates, clarify,
    identity: { resolveCustomer: records.resolveCustomer },
    assess: assessor, quote, records: { createQuote: records.createQuote, markQuoteSent: records.markQuoteSent, quoteStatus: records.quoteStatus, recordAcceptance: records.recordAcceptance }, handoff,
    email: outbound, sm8Messaging, slots, booking, validation, assessor, linz, outbound, senderName, weatherFor, geocoder, corrections,
    todayNz: () => nzDateString(new Date(now())),
    recordSpend, monthSpend,
  }
}

function haversineKm(a, b) {
  const R = 6371, rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}
function defaultQuestion(key) {
  return {
    property_address: 'What is the full address of the property?', services: 'Which services would you like quoted (house wash, roof treatment, gutters, driveway, deck, fence, windows)?',
    storeys: 'Is the house single storey, two storey, or split level?', photos: 'Could you send two or three photos of the house (front, back and a side)?',
    name: 'Could we have your name for the quote?', phone: 'What is the best phone number to reach you on?', preferred_times: 'Are there days or times that suit you best?', access: 'Is there anything about access we should know (steep site, locked gates, dogs, water supply)?',
  }[key] || `Could you tell us about: ${String(key).replace(/_/g, ' ')}?`
}
function prepInstructions(services) {
  const out = ['Please leave an outside tap available and clear anything fragile (pots, furniture, toys) away from the work area.']
  if (services.includes('roof_treatment')) out.push('If you have a water tank, disconnect the downpipes at least 3 days before the roof treatment and leave them off for the first rain after.')
  if (services.includes('house_wash')) out.push('Close all windows and doors on the day, and let us know about any leaky windows or alarm sensors.')
  if (services.includes('driveway')) out.push('Please move cars off the driveway before we arrive.')
  if (services.includes('deck')) out.push('Clear furniture and plants from the deck.')
  if (services.includes('windows')) out.push('Remove fly screens if you can, or let us know and we will take them off.')
  return out
}
export { SERVICE_TOLERANCE_PCT }
