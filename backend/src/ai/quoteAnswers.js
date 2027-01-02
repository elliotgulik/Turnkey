// Answer a customer's question about a ServiceM8 quote from the quote itself.
//
// Facts come only from the record: the job's quoted lines and total, the
// property measurements Duet already holds for that address (if any) priced
// with the business's effort rates for services not yet on the quote, and the
// fixed company terms. Claude writes the reply from those facts (aiProvider
// 'compose', only when DUET_AI_PROVIDER=anthropic and DUET_AI_COMPOSE=llm);
// verifyDraftFacts then rejects any dollar figure or time the facts do not
// contain. A question the facts cannot answer honestly goes to a person.
import { planQuoteChange, freeTimes } from './quoteChanges.js'
import { SERVICES } from './serviceTaxonomy.js'
import { effortRates, effortLine } from './effortPricing.js'
import { quantityFor } from './propertyAssessment.js'
import { knowledgeFacts, SCOPE_RULES } from './novaKnowledge.js'

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null }
const ADDON_SERVICES = ['house_wash', 'roof_treatment', 'gutter', 'windows', 'spider', 'driveway', 'deck', 'fence']

/** Quoted lines and total, incl. GST, from ServiceM8 job materials. Pure. */
export function quoteFacts(job, materials = [], { gstRate = 0.15 } = {}) {
  const lines = []
  for (const m of materials) {
    if (!m || ['0', 0, false].includes(m.active)) continue
    const qty = num(m.quantity) ?? 1
    const ex = num(m.price)
    const inclFlag = !['0', 0, 'false', false].includes(m.displayed_amount_is_tax_inclusive)
    const shown = num(m.displayed_amount)
    const lineIncl = ex != null ? Math.round(ex * qty * (1 + gstRate)) : shown != null ? Math.round(inclFlag ? shown : shown * (1 + gstRate)) : null
    lines.push({ item: String(m.name || '').trim().slice(0, 120), quantity: qty, price_incl_gst: lineIncl })
  }
  const total = num(job?.total_invoice_amount)
  return { job_number: job?.generated_job_id ?? null, property_address: String(job?.job_address || '').replace(/\s+/g, ' ').trim() || null, quoted_lines: lines, quote_total_incl_gst: total != null ? Math.round(total) : lines.every((l) => l.price_incl_gst != null) && lines.length ? lines.reduce((t, l) => t + l.price_incl_gst, 0) : null, quote_status: job?.status || null }
}

/** Services on the quote, by taxonomy key, from the line names. */
export function quotedServices(lines, classifyLine) {
  return [...new Set(lines.map((l) => { const c = classifyLine(l.item); return typeof c === 'string' ? c : c?.service }).filter((s) => s && s !== 'other'))]
}

/**
 * Prices for services NOT on the quote, from Duet's measurements of the property.
 * Returns {} when the property has never been measured: then no add-on price exists.
 */
export function addOnPrices({ assessment, rates, quoted = [], storeys = null }) {
  if (!assessment?.attributes) return {}
  const a = assessment.attributes
  const st = storeys || a.storeys?.value || 1
  const out = {}
  for (const svc of ADDON_SERVICES) {
    if (quoted.includes(svc)) continue
    const q = quantityFor(svc, a, {})
    if (!q || q.status === 'unknown' || !(q.quantity > 0)) continue
    const e = effortLine(rates, { service: svc, quantity: q.quantity, unit: q.unit, storeys: st })
    if (e) out[svc] = { service: SERVICES[svc]?.label || svc, price_incl_gst: e.priceInclGst, measured: q.status === 'measured', basis: `${q.quantity} ${q.unit}${st > 1 ? `, ${st} storeys` : ''}` }
  }
  return out
}

/**
 * When the property was never measured, size it from the house-wash line on the quote by
 * inverting the effort formula (price = setup + rate × perimeter × storeyFactor^(storeys−1)).
 * Single storey unless the job says otherwise. Marked estimated: the owner checks it.
 */
export function estimateFromQuote({ lines, rates, storeys = 1, classifyLine, description = '' }) {
  const known = sizeFromDescription(description)
  const st = known?.storeys || storeys
  if (known?.perimeter) return { attributes: { perimeter_m: { value: known.perimeter, status: 'measured', source: 'job_description' }, storeys: { value: st, status: known.storeys ? 'measured' : 'inferred' } }, basis: `perimeter ${known.perimeter} m as recorded on the job, ${st} storey${st > 1 ? 's' : ''}` }
  const hw = rates.house_wash
  const line = lines.find((l) => { const c = classifyLine(l.item); return (typeof c === 'string' ? c : c?.service) === 'house_wash' })
  if (!line || !(line.price_incl_gst > hw.setup)) return null
  // Multi-service quotes carry the package discount on each line: gross the line up before inverting.
  const distinct = new Set(lines.map((l) => { const c = classifyLine(l.item); return typeof c === 'string' ? c : c?.service }).filter((x) => x && x !== 'other')).size
  const discount = distinct >= 3 ? 0.15 : distinct === 2 ? 0.10 : 0
  const full = line.price_incl_gst / (1 - discount)
  const sf = hw.storeyFactor ** Math.max(0, st - 1)
  const perimeter = Math.round((full - hw.setup) / (hw.rate * sf))
  if (!(perimeter >= 20 && perimeter <= 200)) return null
  return { attributes: { perimeter_m: { value: perimeter, status: 'inferred', source: 'house_wash_price' }, storeys: { value: st, status: known?.storeys ? 'measured' : 'inferred' } }, basis: `perimeter about ${perimeter} m worked back from the house-wash price${discount ? ` (after the ${Math.round(discount * 100)}% package discount)` : ''}, ${st} storey${st > 1 ? 's' : ''} ${known?.storeys ? 'as recorded on the job' : 'assumed'}` }
}

/**
 * Duet writes what it measured into the ServiceM8 job description ("perimeter about 50 m",
 * "Two-storey house"). Read it back rather than guessing from prices.
 */
export function sizeFromDescription(text = '') {
  const t = String(text || '')
  const per = t.match(/perimeter (?:of |is |about |around |approx\.? |~)?(\d{2,3})\s?m\b/i)
  const storeys = /\b(three|3)[- ]?store/i.test(t) ? 3 : /\b(two|2|double)[- ]?store/i.test(t) ? 2 : /\b(single|one|1)[- ]?store/i.test(t) ? 1 : null
  if (!per && !storeys) return null
  return { perimeter: per ? Number(per[1]) : null, storeys }
}

export const TERMS = Object.freeze({
  payment: 'within 7 days of the invoice',
  package_discount: '10% off when two services are booked together, 15% off three or more',
  roof_treatment_note: 'tank downpipes must be disconnected 3+ days before a roof treatment',
  public_liability: '$1M public liability insurance',
})

/**
 * @param {object} d
 * @param {{compose:Function, enabled:Function}} d.ai       aiProvider
 * @param {(businessId:string, path:string) => Promise<Array>} d.readList
 * @param {object} d.db
 * @param {{latest:Function, key:Function}} d.cache          property cache (latest(businessId, key))
 * @param {(text:string) => string|null} d.classifyLine
 */
export function createQuoteAnswerer({ ai, readList, db, cache, classifyLine, corrections = null, slots = null, assessor = null, now = () => Date.now() }) {
  const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }

  async function facts(businessId, job) { return (await gather(businessId, job)).f }

  async function gather(businessId, job) {
    const materials = await readList(businessId, `/jobmaterial.json?$filter=${encodeURIComponent(`job_uuid eq '${job.uuid}' and active eq 1`)}`).catch(() => [])
    const f = quoteFacts(job, materials)
    const quoted = quotedServices(f.quoted_lines, classifyLine)
    let addOns = {}, measured = false, estimateBasis = null
    const config = db ? await unwrap(db.from('businesses').select('pricing_config').eq('id', businessId).maybeSingle()).catch(() => null) : null
    const rates = effortRates(config?.pricing_config)
    if (f.property_address && cache?.latest) {
      const row = await cache.latest(businessId, cache.key({ address: f.property_address })).catch(() => null)
      if (row) { measured = true; addOns = addOnPrices({ assessment: row, rates, quoted }) }
    }
    if (!measured && f.property_address && assessor?.run) {
      // Elliot (18 Dec 2026): Radar's job is quoting. Nothing saved for this address, so measure it now
      // rather than handing an "add a roof treatment?" question to a person (#701).
      const hint = Number(job.lat) && Number(job.lng) ? { lat: Number(job.lat), lng: Number(job.lng) } : null
      const a = await assessor.run({ businessId, address: f.property_address, requested: [...ADDON_SERVICES], customerAnswers: {}, hint }).catch(() => null)
      if (a?.attributes && !a.propertyMatch?.ambiguous) { const got = addOnPrices({ assessment: a, rates, quoted }); if (Object.keys(got).length) { measured = true; addOns = got } }
    }
    if (!measured) {
      // Best effort from the quote itself; every figure is marked estimated for the owner.
      const storeys = /\b(two|2|double)[- ]?stor/i.test(f.quoted_lines.map((l) => l.item).join(' ')) ? 2 : 1
      const est = estimateFromQuote({ lines: f.quoted_lines, rates, storeys, classifyLine, description: job.job_description || '' })
      if (est) { addOns = addOnPrices({ assessment: est, rates, quoted }); for (const v of Object.values(addOns)) { v.measured = est.attributes.perimeter_m.status === 'measured'; v.estimated = !v.measured }; estimateBasis = est.basis }
    }
    // What the whole job would cost with one add-on: full prices less the package offer for the new service count.
    const distinct = quoted.length
    const currentDiscount = distinct >= 3 ? 0.15 : distinct === 2 ? 0.10 : 0
    const fullNow = f.quote_total_incl_gst != null ? f.quote_total_incl_gst / (1 - currentDiscount) : null
    for (const v of Object.values(addOns)) {
      const n = distinct + 1, d = n >= 3 ? 0.15 : n === 2 ? 0.10 : 0
      if (fullNow != null) v.whole_job_with_this_added_incl_gst = Math.round((fullNow + v.price_incl_gst) * (1 - d))
      v.package_offer_when_added = d ? `${Math.round(d * 100)}% off the whole job for ${n} services` : 'none'
    }
    const lessons = corrections ? await corrections.lessons(businessId).catch(() => []) : []
    const out = { business: 'Nova Exterior', phone: '022 091 1825', ...f, services_on_quote: quoted.map((s) => SERVICES[s]?.label || s), add_on_prices_incl_gst: Object.keys(addOns).length ? Object.values(addOns) : 'none available: a team member must price any extra service', add_on_pricing_basis: estimateBasis ? `estimated (${estimateBasis}). These are our prices to add the service and may be quoted to the customer as such.` : measured ? 'from Duet\'s measurement of this property' : null, property_measured_by_duet: measured, key_terms: TERMS, ...knowledgeFacts([...quoted, ...Object.keys(addOns), 'gutter', 'house_wash']), ...(lessons.length ? { owner_corrections: lessons } : {}) }
    return { f: out, materials, addOns, quoted }
  }

  /**
   * Draft an answer. Returns { body, subject, needsHuman, needsHumanReason, facts } or null when
   * paid composing is off.
   */
  async function answer(businessId, { job, email, firstName, senderName, conversation = [] }) {
    if (!ai?.enabled?.('compose')) return null
    const g = await gather(businessId, job)
    const f = g.f
    // What do they want changed, and do they want a day? Claude reads it; only services we priced can be added.
    let change = null, plan = null, times = []
    if (ai.enabled?.('triage') && ai.readQuoteChange) {
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland' }).format(new Date(now()))
      change = await ai.readQuoteChange({ customerText: email.text || '', today, quoted: g.quoted.map((k) => ({ key: k, label: SERVICES[k]?.label || k })), available: Object.entries(g.addOns).map(([k, v]) => ({ key: k, label: v.service, price: v.price_incl_gst })) }).catch(() => null)
      if (change?.add?.length) plan = planQuoteChange({ materials: g.materials, add: change.add, addOns: g.addOns, classifyLine })
      if (change?.asksAvailability) times = await freeTimes({ slots, businessId, job, services: [...g.quoted, ...(change.add || [])], totalInclGst: plan?.total ?? f.quote_total_incl_gst, beforeDay: change.beforeDay, afterDay: change.afterDay })
    }
    if (conversation.length) f.conversation_so_far = conversation
    if (plan) f.quote_change = { adding: plan.adds.map((a) => ({ service: a.name, price_incl_gst: a.priceInclGst })), new_total_incl_gst: plan.total, package_offer: plan.packageOffer, updated_quote_attached: true }
    if (change?.asksAvailability) f.free_times = times.length ? times.map((t) => t.label) : change.afterDay ? `none found in the two weeks from ${change.afterDay}` : 'none found in the next two weeks'
    const r = await ai.compose({
      kind: 'quote_question', senderName, customerFirstName: firstName || null, subject: email.subject || null, customerText: email.text || '', facts: f,
      instructions: `The customer has replied to our quote #${f.job_number} with a question or comment. ${conversation.length ? 'Read conversation_so_far first (oldest to newest, what we sent and what they said): their message answers the latest thing we sent, so read a short reply such as "yes" or "that works" against it. Never repeat something we have already told them, never offer days again that were already offered, and if a day is already agreed or booked in the conversation, keep to it and do not offer others. ' : ''}Answer it directly and briefly from FACTS, as a knowledgeable owner would: what is and is not included (quoted_lines, services_on_quote and service_scope: for example a house wash covers the outside of the gutters but not clearing inside them), what an extra service would cost (a figure from add_on_prices_incl_gst, stated plainly as the price to add it; an estimated figure is still our price and must be quoted plainly, never hedged and never a reason to set needs_human), how a service is done (service_process) or the terms. When you give an add-on price, also give whole_job_with_this_added_incl_gst and name the package offer (package_offer_when_added) in one plain sentence; those figures already include it. If FACTS has quote_change, confirm it plainly: what is being added, the new total incl. GST (new_total_incl_gst, which already includes the package offer) and that the updated quote is attached. If FACTS has free_times, offer two or three of them as days we currently have free, weather permitting, and say we will lock one in when they reply (never promise a day not listed); if free_times says none were found, say we will confirm the earliest day shortly. Always write a complete, helpful answer, even when FACTS do not settle it: for a service with no price in FACTS, give your best estimate worked from the quoted prices and the add-on prices and say it is an estimate we will confirm; for something we don't do, say so kindly and suggest what we can do; for a time or day not in FACTS, say we will confirm it. needs_human is only a flag for the owner to check the draft (set it with the reason when you estimated or were unsure); the draft is used either way. Do not list every quote line. Two or three short paragraphs at most.`,
    })
    return { subject: r.subject, body: r.body, needsHuman: !!r.needsHuman, needsHumanReason: r.needsHumanReason || null, unsupported: r.unsupportedClaims || [], model: r.model || null, facts: f, estimated: !!f.add_on_pricing_basis && !f.property_measured_by_duet, quoteChange: plan, freeTimes: times, readChange: change ? { add: change.add, reissue: change.reissue, asksAvailability: change.asksAvailability, beforeDay: change.beforeDay } : null }
  }

  return { answer, facts }
}
