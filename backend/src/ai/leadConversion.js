// Server-side lead conversion: a `leads` row (booking page, Wix, Meta) becomes a
// customer and a `jobs` row with status 'new', with the same details shape the
// CRM's ingestQuoteRequest() writes, so the Leads view shows one record whether
// a tab or the worker did the work. Idempotent on the intake identity
// (externalSource + externalId), and it acks the lead so a tab never converts
// it a second time.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { requestedServicesFromLead } from './leadIntake.js'
import { classifyLine } from './serviceTaxonomy.js'
import { ENGINE_SVC } from './sharedEngines.js'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const identity = require(path.join(ROOT, 'lead-identity.js'))
const answers = require(path.join(ROOT, 'lead-answer-utils.js'))

const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }
const str = (v) => { const s = String(v ?? '').trim(); return s || '' }

/** The CRM's own intake identity for a leads row. */
export function intakeIdentity(leadRow) {
  const p = leadRow.payload || {}
  return { externalId: p.external_id || `intake:${leadRow.id}`, externalSource: p.source || p.customer?.source || 'website' }
}

function normalizeReqSvc(x) {
  const name = str(x && typeof x === 'object' ? x.name || x.label : x).replace(/_/g, ' ')
  const id = str(x?.service_id)
  if (id) return { name, service_id: id }
  const c = classifyLine(name)
  return { name, service_id: c.service !== 'unknown' && ENGINE_SVC[c.service] ? ENGINE_SVC[c.service] : null }
}

/**
 * Pure: the `details` object (and customer fields) for a leads payload, mirroring
 * index.html ingestQuoteRequest(). Nothing here is priced.
 */
export function recordFromLeadPayload(payload, { leadId, now = () => Date.now() } = {}) {
  const c = payload.customer || {}
  const sid = payload.submittedAt || null
  const isWix = String(payload.source || c.source || '').toLowerCase() === 'wix'
  const address = str(c.address)
  const windowsNote = payload.windowsRequested ? 'Customer requested a separate window cleaning quote.' : ''
  const services = (payload.areas || []).map((a) => ({ svc: a.service, qty: a.size, storeys: a.storeys || null })).filter((s) => s.svc)
  const total = (payload.areas || []).reduce((s, a) => s + (Number(a.price) || 0), 0)
  const rec = {
    externalId: payload.external_id || (leadId != null ? `intake:${leadId}` : null), externalSource: payload.source || c.source || 'website',
    name: str(c.name) || 'Website enquiry', phone: str(c.phone), email: str(c.email),
    address: isWix ? address : address.split(',')[0].trim(), suburb: isWix ? '' : (address.split(',').slice(-1)[0] || '').trim(),
    source: c.source || payload.source || 'Website', urgency: payload.urgency || c.urgency || c.timing || '',
    notes: [c.notes, windowsNote, 'Submitted via online quote tool' + (c.timing ? ' · timing: ' + c.timing : '')].filter(Boolean).join(' · '),
    services, total, stage: 'new', createdAt: now(),
    selfPriced: payload.requestType === 'map' && total > 0, windowsRequested: !!payload.windowsRequested,
    requestedServices: (Array.isArray(payload.requestedServices) ? payload.requestedServices : []).map(normalizeReqSvc),
    formAnswers: (answers.answersFromSubmission?.(payload.formAnswers) || []).map(({ label, answer }) => ({ label, answer })),
    areaPolys: (payload.areas || []).filter((a) => a.points?.length).map((a, i) => ({ id: `a${now()}_${i}`, service: a.service, size: a.size, unit: a.unit, points: a.points, geoPts: a.geoPts || null, notes: '', photoPaths: [] })),
    mapCenter: payload.mapCenter || null, preferredDate: payload.preferredDate || null, preferredWindow: payload.preferredWindow || null,
    pendingPhotos: (payload.photos || []).slice(),
    propertyDetails: payload.propertyDetails && typeof payload.propertyDetails === 'object' ? payload.propertyDetails : null,
    requestSubmittedAt: sid, historicalImport: !!payload.historicalImport,
    duetConverted: true, // tells the jobs trigger this row is the evented lead, not a second enquiry
  }
  if (payload.historicalImport && sid) rec.createdAt = sid
  if (payload.source === 'meta') { if (payload.ad_id) rec.metaAdId = String(payload.ad_id); if (payload.form_id) rec.metaFormId = String(payload.form_id); if (payload.campaign_id) rec.metaCampaignId = String(payload.campaign_id) }
  if (address.toLowerCase().includes('auckland') === false && rec.suburb && rec.suburb === rec.address) rec.suburb = ''
  return rec
}

export function createLeadConverter({ db, now = () => Date.now() }) {
  const iso = () => new Date(now()).toISOString()

  /** Jobs that already carry this intake identity (a tab converted it, or an earlier attempt did). */
  async function existingJob(businessId, leadRow) {
    const me = intakeIdentity(leadRow)
    const candidates = await unwrap(db.from('jobs').select('id,customer_id,status,details,created_at').eq('business_id', businessId)
      .eq('details->>externalId', me.externalId).limit(5))
    const match = candidates.find((j) => identity.sameIntake({ ...(j.details || {}), jobId: j.id, business_id: businessId }, { ...(leadRow.payload || {}), external_id: me.externalId, source: me.externalSource, business_id: businessId }, businessId))
    return match || candidates[0] || null
  }

  /**
   * Convert one leads row. Returns { jobId, customerId, created, deduped }.
   * Claims the lead the same way getPendingLeads does, so a tab and the worker
   * never both convert it; a tab that holds a fresh claim wins and we defer.
   */
  async function convert({ businessId, leadRow }) {
    const prior = await existingJob(businessId, leadRow)
    if (prior) { await ack(businessId, leadRow.id); return { jobId: prior.id, customerId: prior.customer_id, created: false, deduped: true } }
    if (leadRow.acked_at) return { jobId: null, customerId: null, created: false, deduped: true, acked: true }
    const cutoff = new Date(now() - 60000).toISOString()
    const claimed = await unwrap(db.from('leads').update({ claimed_at: iso() }).eq('id', leadRow.id).eq('business_id', businessId).is('acked_at', null)
      .or(`claimed_at.is.null,claimed_at.lt.${cutoff}`).select('id'))
    if (!claimed.length) throw Object.assign(new Error('Lead is being converted by a CRM tab; retrying shortly'), { code: 'LEAD_CLAIMED_ELSEWHERE', retryInMs: 90000 })
    const rec = recordFromLeadPayload(leadRow.payload || {}, { leadId: leadRow.id, now })
    const customer = await unwrap(db.from('customers').insert({ business_id: businessId, name: rec.name, email: rec.email, phone: rec.phone, address: rec.address, suburb: rec.suburb, notes: rec.notes, source: rec.source }).select('id').single())
    const details = { ...rec }
    for (const k of ['id', 'customerId', 'jobId', 'invoiceId', 'quoteId', 'assignedStaffId', 'stage', 'scheduledDate', 'scheduledDateISO', 'name', 'email', 'phone', 'address', 'suburb', 'notes', 'source']) delete details[k]
    let job
    try {
      job = await unwrap(db.from('jobs').insert({ business_id: businessId, customer_id: customer.id, quote_id: null, assigned_to: null, status: 'new', scheduled_date: null, details }).select('id').single())
    } catch (e) {
      // A tab converted it between our checks: adopt its job rather than leave two.
      const again = await existingJob(businessId, leadRow)
      if (again) { await db.from('customers').delete().eq('id', customer.id).eq('business_id', businessId); await ack(businessId, leadRow.id); return { jobId: again.id, customerId: again.customer_id, created: false, deduped: true } }
      throw e
    }
    await ack(businessId, leadRow.id)
    await db.from('activity_log').insert({ business_id: businessId, customer_id: customer.id, job_id: job.id, type: 'lead_created', summary: `New lead from ${rec.name}${rec.suburb ? ' — ' + rec.suburb : ''}` })
    return { jobId: job.id, customerId: customer.id, created: true, deduped: false, requested: requestedServicesFromLead(details) }
  }

  async function ack(businessId, leadId) {
    await unwrap(db.from('leads').update({ acked_at: iso() }).eq('id', leadId).eq('business_id', businessId).is('acked_at', null).select('id'))
  }

  return { convert, existingJob, ack }
}
