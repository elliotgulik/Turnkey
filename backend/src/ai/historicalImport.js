// Turn ServiceM8 jobs, line items and activities (plus Duet work logs) into
// de-identified training records with explicit reliability.
//
// Duration reliability
//  verified    real start/finish evidence: ServiceM8 recorded check-in/out
//              (activity_was_recorded = 1) or Duet job_work_logs.
//  unverified  only scheduled bookings or the invoice/completion stamp.
//              Stored for reference, never used for training.
//  excluded    impossible or inconsistent times.
//
// Personal data: features hold service, size, storeys, month and a coarse
// location (about 1 km grid). No names, emails, phones or street addresses.
// `siteKey` is a truncated one-way hash of the customer id, used only to keep
// repeat visits to one property together when splitting train/holdout data.
import { createHash } from 'node:crypto'
const siteKey = (id) => (id ? createHash('sha256').update('duet-site:' + String(id)).digest('hex').slice(0, 16) : null)

import { classifyLine } from './serviceTaxonomy.js'
import { nzDateString } from './scheduling.js'

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)
const ts = (v) => {
  if (!v || String(v).startsWith('0000')) return null
  const t = Date.parse(String(v).replace(' ', 'T') + (String(v).includes('Z') || /[+-]\d\d:?\d\d$/.test(v) ? '' : '+13:00'))
  return Number.isFinite(t) ? t : null
}
const coarse = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null)

export function acceptanceFromStatus(job) {
  if (job.status === 'Work Order' || job.status === 'Completed') return true
  if (job.status === 'Unsuccessful') return false
  return null
}

/** Pricing records: one per priced line item. */
export function pricingRecordsForJob(job, materials) {
  const records = []
  const lines = (materials || []).filter((m) => m.active === undefined || Number(m.active) === 1)
  const hasDiscount = lines.some((m) => n(m.price) < 0 || /discount|% off|promo/i.test(m.name || ''))
  const serviceCount = new Set(lines.map((m) => classifyLine(`${m.name} ${m.description || ''}`).service)).size
  const occurredAt = ts(job.quote_date) || ts(job.date) || ts(job.work_order_date)
  if (!occurredAt) return records
  for (const m of lines) {
    const text = `${m.name || ''} ${m.description || ''}`.trim()
    const cls = classifyLine(text)
    const qty = n(m.quantity) ?? 1
    const unitExGst = n(m.price)
    if (unitExGst == null || unitExGst <= 0 || !(qty > 0)) continue
    // ServiceM8 jobmaterial.price is the unit price EXCLUDING tax.
    // displayed_amount may include tax; it must not change the price field basis.
    const priceExGst = Math.round(unitExGst * qty * 100) / 100
    const flags = []
    if (hasDiscount) flags.push('discounted')
    if (cls.needsReview) flags.push('service_unclear')
    // A quantity of 1 on a lump-sum line is not a measurement.
    const measured = qty > 1 && /m2|m²|sqm|metre|meter|lm|panes?|windows?/i.test(text)
    records.push({
      dataset: 'pricing', source: 'servicem8', source_ref: `${job.uuid}:${m.uuid || records.length}`,
      occurred_at: new Date(occurredAt).toISOString(), service: cls.service === 'unknown' ? 'other' : cls.service,
      features: {
        priceBasis: 'servicem8_price_ex_tax_v2', quantityVerified: false,
        service: cls.service, quantity: measured ? qty : null, unit: measured ? null : 'lump', serviceCount,
        siteKey: siteKey(job.company_uuid || job.uuid),
        month: new Date(occurredAt).getUTCMonth() + 1, lat: coarse(n(job.lat)), lng: coarse(n(job.lng)),
      },
      target: { priceExGst, accepted: acceptanceFromStatus(job) },
      reliability: cls.service === 'unknown' ? 'excluded' : 'verified',
      quality_flags: flags,
      review_status: cls.needsReview ? 'needs_review' : 'none',
    })
  }
  return records
}

/** Duration record for a job, from ServiceM8 activities. */
export function durationRecordForJob(job, materials, activities) {
  const services = [...new Set((materials || []).map((m) => classifyLine(`${m.name} ${m.description || ''}`).service))].filter((s) => s !== 'unknown')
  const lines = services.map((s) => ({ service: s, quantity: null }))
  const recorded = (activities || []).filter((a) => Number(a.activity_was_recorded) === 1 && Number(a.active ?? 1) === 1)
  const scheduled = (activities || []).filter((a) => Number(a.activity_was_scheduled) === 1 && Number(a.active ?? 1) === 1)
  const flags = []
  let reliability = 'unverified'
  let target = {}
  const span = (rows) => rows.map((a) => ({ s: ts(a.start_date), e: ts(a.end_date), staff: a.staff_uuid })).filter((x) => x.s && x.e)
  if (recorded.length) {
    const spans = span(recorded)
    const bad = spans.filter((x) => x.e <= x.s || x.e - x.s > 12 * 3600000)
    if (bad.length) flags.push('impossible_timesheet')
    const ok = spans.filter((x) => !bad.includes(x))
    if (ok.length) {
      const labourMin = ok.reduce((t, x) => t + (x.e - x.s) / 60000, 0)
      const elapsedMin = (Math.max(...ok.map((x) => x.e)) - Math.min(...ok.map((x) => x.s))) / 60000
      const crew = new Set(ok.map((x) => x.staff)).size
      target = { labourMin: Math.round(labourMin), elapsedMin: Math.round(elapsedMin) }
      reliability = bad.length ? 'excluded' : 'verified'
      if (elapsedMin > 10 * 60) { flags.push('multi_day_or_abnormal'); reliability = 'excluded' }
      return build(job, lines, crew, target, reliability, flags, 'servicem8_checkin')
    }
  }
  if (scheduled.length) {
    const spans = span(scheduled)
    if (spans.length) {
      target = { scheduledMin: Math.round(spans.reduce((t, x) => t + (x.e - x.s) / 60000, 0)) }
      flags.push('scheduled_only')
      if (spans.length > 1) flags.push('rescheduled_or_multi_visit')
    }
  }
  if (job.completion_date) flags.push('completion_stamp_is_invoice_time')
  return build(job, lines, new Set(scheduled.map((a) => a.staff_uuid)).size || null, target, reliability, flags, 'servicem8_schedule')

  function build(j, ls, crew, tgt, rel, fl, src) {
    const when = ts(j.completion_date) || ts(j.date)
    if (!when || !ls.length) return null
    return {
      dataset: 'duration', source: src, source_ref: j.uuid, occurred_at: new Date(when).toISOString(),
      service: ls.length > 1 ? 'combined' : ls[0].service,
      features: { lines: ls, crew, month: new Date(when).getUTCMonth() + 1, lat: coarse(n(j.lat)), lng: coarse(n(j.lng)), siteKey: siteKey(j.company_uuid) },
      target: tgt, reliability: rel, quality_flags: fl,
      review_status: rel === 'verified' && ls.some((l) => l.quantity == null) ? 'needs_review' : 'none',
    }
  }
}

/** Duration records from Duet's own work logs (actual submitted hours). */
export function durationRecordsFromWorkLogs(logs, jobsById) {
  const byJob = new Map()
  for (const l of logs) (byJob.get(l.job_id) || byJob.set(l.job_id, []).get(l.job_id)).push(l)
  const out = []
  for (const [jobId, rows] of byJob) {
    const job = jobsById.get(jobId)
    const services = (job?.details?.services || []).map((s) => ({ service: s.service || classifyLine(s.name || s.svc).service, quantity: n(s.qty ?? s.quantity) }))
    if (!services.length) continue
    const spans = rows.map((r) => ({ s: Date.parse(r.start_at), e: Date.parse(r.end_at), u: r.user_id })).filter((x) => x.e > x.s)
    if (!spans.length) continue
    const labourMin = spans.reduce((t, x) => t + (x.e - x.s) / 60000, 0)
    const elapsedMin = (Math.max(...spans.map((x) => x.e)) - Math.min(...spans.map((x) => x.s))) / 60000
    const flags = []
    let reliability = 'verified'
    if (elapsedMin > 10 * 60) { reliability = 'excluded'; flags.push('multi_day_or_abnormal') }
    if (services.some((s) => s.quantity == null)) flags.push('missing_measurement')
    const details = job?.details || {}
    out.push({
      dataset: 'duration', source: 'duet_work_log', source_ref: String(jobId),
      occurred_at: new Date(Math.min(...spans.map((x) => x.s))).toISOString(),
      service: services.length > 1 ? 'combined' : services[0].service,
      features: { lines: services, crew: new Set(spans.map((x) => x.u)).size, storeys: n(details.storeys), access: details.access || null, month: new Date(spans[0].s).getUTCMonth() + 1, siteKey: siteKey(job?.customer_id || details.customerId || details.companyUuid) },
      target: { labourMin: Math.round(labourMin), elapsedMin: Math.round(elapsedMin) },
      reliability, quality_flags: flags, review_status: flags.includes('missing_measurement') ? 'needs_review' : 'none',
    })
  }
  return out
}

/** Summarise data quality for the dashboard and the audit report. */
export function qualityReport(records) {
  const count = (pred) => records.filter(pred).length
  const pricing = records.filter((r) => r.dataset === 'pricing')
  const duration = records.filter((r) => r.dataset === 'duration')
  return {
    pricing: {
      lines: pricing.length, usable: count((r) => r.dataset === 'pricing' && r.reliability === 'verified' && !r.quality_flags.includes('discounted') && r.review_status !== 'needs_review'),
      needsReview: count((r) => r.dataset === 'pricing' && r.review_status === 'needs_review'),
      discounted: count((r) => r.dataset === 'pricing' && r.quality_flags.includes('discounted')),
      withMeasurements: count((r) => r.dataset === 'pricing' && r.features.quantity > 0),
      decided: count((r) => r.dataset === 'pricing' && r.target.accepted != null),
    },
    duration: {
      jobs: duration.length,
      verified: count((r) => r.dataset === 'duration' && r.reliability === 'verified'),
      scheduledOnly: count((r) => r.dataset === 'duration' && r.quality_flags.includes('scheduled_only')),
      excluded: count((r) => r.dataset === 'duration' && r.reliability === 'excluded'),
    },
    generatedOn: nzDateString(new Date()),
  }
}
