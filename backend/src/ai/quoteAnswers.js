// Answer a customer's question about a ServiceM8 quote from the quote itself.
//
// Facts come only from the record: the job's quoted lines and total, the
// property measurements Duet already holds for that address (if any) priced
// with the business's effort rates for services not yet on the quote, and the
// fixed company terms. Claude writes the reply from those facts (aiProvider
// 'compose', only when DUET_AI_PROVIDER=anthropic and DUET_AI_COMPOSE=llm);
// verifyDraftFacts then rejects any dollar figure or time the facts do not
// contain. A question the facts cannot answer honestly goes to a person.
import { SERVICES } from './serviceTaxonomy.js'
import { effortRates, effortLine } from './effortPricing.js'
import { quantityFor } from './propertyAssessment.js'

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
export function createQuoteAnswerer({ ai, readList, db, cache, classifyLine }) {
  const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }

  async function facts(businessId, job) {
    const materials = await readList(businessId, `/jobmaterial.json?$filter=${encodeURIComponent(`job_uuid eq '${job.uuid}' and active eq 1`)}`).catch(() => [])
    const f = quoteFacts(job, materials)
    const quoted = quotedServices(f.quoted_lines, classifyLine)
    let addOns = {}, measured = false
    if (f.property_address && cache?.latest) {
      const row = await cache.latest(businessId, cache.key({ address: f.property_address })).catch(() => null)
      if (row) {
        measured = true
        const config = db ? await unwrap(db.from('businesses').select('pricing_config').eq('id', businessId).maybeSingle()).catch(() => null) : null
        addOns = addOnPrices({ assessment: row, rates: effortRates(config?.pricing_config), quoted })
      }
    }
    return { business: 'Nova Exterior', phone: '022 091 1825', ...f, services_on_quote: quoted.map((s) => SERVICES[s]?.label || s), add_on_prices_incl_gst: Object.keys(addOns).length ? Object.values(addOns) : 'none available: this property has not been measured, so any extra service must be priced by a team member', property_measured_by_duet: measured, terms: TERMS }
  }

  /**
   * Draft an answer. Returns { body, subject, needsHuman, needsHumanReason, facts } or null when
   * paid composing is off.
   */
  async function answer(businessId, { job, email, firstName, senderName }) {
    if (!ai?.enabled?.('compose')) return null
    const f = await facts(businessId, job)
    const r = await ai.compose({
      kind: 'quote_question', senderName, customerFirstName: firstName || null, subject: email.subject || null, customerText: email.text || '', facts: f,
      instructions: `The customer has replied to our quote #${f.job_number} with a question or comment. Answer it directly and briefly from FACTS: whether something is included (check quoted_lines and services_on_quote), what an extra service would cost (only if it is in add_on_prices_incl_gst, quoting the exact figure and noting the package discount if it would then apply), or the terms. If they ask for something FACTS cannot answer (a price not listed, availability, a discount, scope outside the quote), say a team member will confirm and set needs_human true. Do not resend the whole quote. Do not use the word "quote" more than twice. Two short paragraphs at most, then offer to lock in a day.`,
    })
    return { subject: r.subject, body: r.body, needsHuman: !!r.needsHuman, needsHumanReason: r.needsHumanReason || null, unsupported: r.unsupportedClaims || [], model: r.model || null, facts: f }
  }

  return { answer, facts }
}
