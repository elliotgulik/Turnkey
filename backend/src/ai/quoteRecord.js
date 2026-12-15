// Creates the same TurnKey customer / job / quote rows the frontend writes, so
// everything downstream works unchanged: the public quote page (quote.html?t=),
// immutable quote_versions (DB trigger), the ServiceM8 handoff (queued by the
// journey through the sales platform's handoff service; see
// docs/duet-ai/SERVICEM8_HANDOFF.md), follow-ups and reporting.
import { ENGINE_SVC } from './sharedEngines.js'

const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }
const LABELS = { house_wash: 'House Wash', roof_treatment: 'Roof Treatment', driveway: 'Driveway Cleaning', deck: 'Deck Wash', fence: 'Fence Wash', gutter: 'Gutter Clean', windows: 'Exterior Windows', commercial: 'Commercial Exterior Clean', spider: 'Spider Treatment', solar: 'Solar Panel Clean', other: 'Service' }

export function createRecords({ db, frontendOrigin = 'https://turnkeycrm.net', now = () => Date.now() }) {
  const iso = () => new Date(now()).toISOString()

  /** Find the customer by email, or create a minimal record from the enquiry. */
  async function resolveCustomer({ businessId, email, name, phone, address }) {
    if (!email) throw Object.assign(new Error('Enquiry has no sender address'), { permanent: true })
    const existing = await unwrap(db.from('customers').select('id,name,email,phone,address').eq('business_id', businessId).ilike('email', email.replace(/[%_]/g, '\\$&')).limit(1))
    if (existing[0]) return { customerId: existing[0].id, created: false, customer: existing[0] }
    const row = { business_id: businessId, name: (name || email.split('@')[0]).slice(0, 120), email, phone: phone || null, address: address || null }
    const created = await unwrap(db.from('customers').insert(row).select('id,name,email,phone,address').single())
    return { customerId: created.id, created: true, customer: created }
  }

  /** Lines in the shape pricing-engine / handoff expect. Never internal cost per line. */
  function serviceLines(quote, storeys) {
    return (quote.lines || []).map((l) => ({
      svc: ENGINE_SVC[l.service] || 'custom', label: l.label || LABELS[l.service] || l.service, qty: l.quantity ?? 1, unit: l.unit || null,
      priceSnapshot: Number(l.priceInclGst), ...(l.service === 'house_wash' ? { storeys: Number(storeys) || 1 } : {}),
      ...(ENGINE_SVC[l.service] ? {} : { pricingMode: 'fixed', fixedPrice: Number(l.priceInclGst) }),
    }))
  }

  /**
   * @param {{businessId, journeyId, customerId, quote, facts, assessment, replaces?:{jobId,quoteId}}} p
   * @returns {Promise<{jobId, quoteId, publicToken, publicUrl}>}
   */
  async function createQuote(p) {
    const q = p.quote
    const biz = await unwrap(db.from('businesses').select('pricing_config').eq('id', p.businessId).maybeSingle())
    const gstRegistered = biz?.pricing_config?.costInputs?.gstRegistered !== false
    const storeys = p.assessment?.attributes?.storeys?.value ?? p.facts?.storeys ?? 1
    const details = {
      services: serviceLines(q, storeys), total: Number(q.customerTotalInclGst), gstRegistered,
      estimatedCost: q.estimatedCost ?? null, estimatedMarginPct: q.operatingMargin != null ? Math.round(q.operatingMargin * 1000) / 10 : null, targetMargin: q.targetMargin ?? null,
      duetPricingEvidence: q.pricingEvidence || [],
      source: 'duet_ai', duetJourneyId: p.journeyId, propertyAssessmentId: p.assessment?.id || null,
      jobNotes: [p.facts?.special_instructions, p.facts?.access_requirements ? `Access: ${p.facts.access_requirements}` : null].filter(Boolean).join('\n') || undefined,
      salesNotes: `Duet AI quote. Measurement: ${(q.lines || []).map((l) => `${l.service} ${l.quantity ?? '?'}${l.unit || ''} (${l.status || 'unknown'}${l.uncertaintyPct != null ? ` ±${l.uncertaintyPct}%` : ''})`).join('; ')}. Price uncertainty ±${q.uncertaintyPct ?? '?'}%.`,
      requestedServices: (q.lines || []).map((l) => ({ name: l.label || LABELS[l.service] || l.service })),
      stage: 'quoted',
    }
    if (p.replaces?.quoteId) {
      const updated = await unwrap(db.from('quotes').update({ amount: details.total, status: 'sent' }).eq('id', p.replaces.quoteId).eq('business_id', p.businessId).neq('status', 'accepted').select('id,public_token'))
      if (updated.length) {
        await unwrap(db.from('jobs').update({ details, status: 'quoted', updated_at: iso() }).eq('id', p.replaces.jobId).eq('business_id', p.businessId))
        return { jobId: p.replaces.jobId, quoteId: updated[0].id, publicToken: updated[0].public_token, publicUrl: `${frontendOrigin}/quote.html?t=${updated[0].public_token}`, replaced: true }
      }
      // Accepted meanwhile: a new quote for the extra work, never a silent change.
    }
    if (p.existingJobId) {
      // A web lead already has a jobs row (status 'new'): quote that job, so the
      // Leads view shows one record moving from new to quoted, not a duplicate.
      const existing = await unwrap(db.from('jobs').select('id,customer_id,details').eq('id', p.existingJobId).eq('business_id', p.businessId).maybeSingle())
      if (existing) {
        const quote = await unwrap(db.from('quotes').insert({ business_id: p.businessId, lead_id: p.customerId || existing.customer_id, amount: details.total, status: 'sent' }).select('id,public_token').single())
        const prev = existing.details || {}
        const merged = { ...prev, ...details, leadSource: prev.source || prev.importedFrom || null, requestedServices: Array.isArray(prev.requestedServices) && prev.requestedServices.length ? prev.requestedServices : details.requestedServices }
        await unwrap(db.from('jobs').update({ details: merged, quote_id: quote.id, status: 'quoted', updated_at: iso(), ...(p.customerId && !existing.customer_id ? { customer_id: p.customerId } : {}) }).eq('id', existing.id).eq('business_id', p.businessId))
        return { jobId: existing.id, quoteId: quote.id, publicToken: quote.public_token, publicUrl: `${frontendOrigin}/quote.html?t=${quote.public_token}`, quotedLead: true }
      }
    }
    const quote = await unwrap(db.from('quotes').insert({ business_id: p.businessId, lead_id: p.customerId, amount: details.total, status: 'sent' }).select('id,public_token').single())
    const job = await unwrap(db.from('jobs').insert({ business_id: p.businessId, customer_id: p.customerId, quote_id: quote.id, status: 'quoted', details }).select('id').single())
    return { jobId: job.id, quoteId: quote.id, publicToken: quote.public_token, publicUrl: `${frontendOrigin}/quote.html?t=${quote.public_token}` }
  }

  async function markQuoteSent({ businessId, jobId }) {
    const job = await unwrap(db.from('jobs').select('details').eq('business_id', businessId).eq('id', jobId).maybeSingle())
    if (!job) return
    await unwrap(db.from('jobs').update({ details: { ...(job.details || {}), quoteSentAt: iso(), quoteSentBy: 'duet_ai' } }).eq('business_id', businessId).eq('id', jobId))
  }

  async function quoteStatus({ businessId, quoteId }) {
    return (await unwrap(db.from('quotes').select('status').eq('business_id', businessId).eq('id', quoteId).maybeSingle()))?.status || null
  }

  /**
   * Record an acceptance the customer gave by email, the same way the public
   * quote page's respond_to_public_quote does: quote → accepted (the quotes
   * trigger freezes the accepted quote_versions snapshot), job → won unless it
   * has already progressed, plus the activity_log entry staff see. Nothing is
   * marked won without this; the ServiceM8 "approved" transfer keys off it.
   */
  async function recordAcceptance({ businessId, quoteId, jobId, via = 'email' }) {
    const q = await unwrap(db.from('quotes').select('id,status,lead_id,created_at').eq('business_id', businessId).eq('id', quoteId).maybeSingle())
    if (!q) return { recorded: false, reason: 'quote_missing' }
    if (q.status === 'accepted') return { recorded: false, already: true, status: 'accepted' }
    if (q.created_at && Date.parse(q.created_at) + 30 * 86400000 < now()) return { recorded: false, reason: 'expired', status: q.status }
    const updated = await unwrap(db.from('quotes').update({ status: 'accepted' }).eq('business_id', businessId).eq('id', quoteId).neq('status', 'accepted').select('id'))
    if (!updated.length) return { recorded: false, already: true, status: 'accepted' }
    if (jobId) {
      await unwrap(db.from('jobs').update({ status: 'won', updated_at: iso() }).eq('business_id', businessId).eq('id', jobId)
        .not('status', 'in', '("won","scheduled","completed","paid")'))
    }
    if (q.lead_id) {
      const { error } = await db.from('activity_log').insert({ business_id: businessId, customer_id: q.lead_id, job_id: jobId || null, type: 'quote_accepted',
        summary: via === 'email' ? 'Customer approved their quote by email (recorded by Duet AI).' : 'Customer approved their quote.', detail: { via, recordedBy: 'duet_ai' } })
      if (error) console.warn('[Duet] acceptance activity not logged', error.code || error.message)
    }
    return { recorded: true, status: 'accepted' }
  }

  return { resolveCustomer, createQuote, markQuoteSent, quoteStatus, recordAcceptance, serviceLines }
}
