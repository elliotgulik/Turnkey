// Measurement validation: runs the assessment pipeline over Nova properties
// whose measurements were verified independently (site tape/wheel, the Google
// Earth extension traces checked on site, or council plans) and reports error
// by attribute, by property type and the effect on price and duration.
//
// Rules
//  - development vs evaluation split is fixed per property and never changed by
//    the pipeline. Tuning happens on development; claims come from evaluation.
//  - "demonstrated" means an evaluation-set attribute with n >= MIN_N and a p90
//    absolute percentage error inside the service tolerance.
//  - Everything else is "estimated" (development only) or "unsupported" (no data).
import { SERVICE_TOLERANCE_PCT } from './propertyAssessment.js'

export const MIN_N = 8
export const ATTRIBUTE_SERVICE = Object.freeze({ perimeter_m: ['house_wash', 'gutter', 'spider'], footprint_m2: ['roof_treatment'], roof_footprint_m2: ['roof_treatment'], storeys: ['house_wash', 'windows'], driveway_m2: ['driveway'], deck_m2: ['deck'], fence_m: ['fence'], windows_count: ['windows'], building_count: [] })

/** Compare one assessment against verified truth. Pure. */
export function scoreProperty(truth, assessment) {
  const rows = []
  for (const [attribute, t] of Object.entries(truth || {})) {
    const tv = t?.value ?? t
    const a = assessment.attributes?.[attribute]
    if (!Number.isFinite(Number(tv))) continue
    if (!a || a.value == null || a.status === 'unknown') { rows.push({ attribute, truth: Number(tv), predicted: null, status: a?.status || 'unknown', missing: true }); continue }
    const pv = Number(a.value)
    const err = pv - Number(tv)
    const ape = Number(tv) !== 0 ? Math.abs(err) / Math.abs(Number(tv)) * 100 : null
    const inBand = a.uncertainty && a.uncertainty.low != null && a.uncertainty.high != null ? Number(tv) >= a.uncertainty.low && Number(tv) <= a.uncertainty.high : null
    rows.push({ attribute, truth: Number(tv), predicted: pv, error: r(err, 2), ape: ape == null ? null : r(ape, 1), status: a.status, source: a.source, inUncertaintyBand: inBand, missing: false })
  }
  return rows
}

/** Aggregate scored rows into the report. Pure. */
export function summarise(scored, { tolerances = SERVICE_TOLERANCE_PCT } = {}) {
  const byAttr = {}
  for (const { propertyType, rows } of scored) for (const row of rows) {
    const b = (byAttr[row.attribute] ||= { n: 0, missing: 0, apes: [], errors: [], inBand: 0, bandN: 0, byType: {} })
    if (row.missing) { b.missing++; continue }
    b.n++; b.apes.push(row.ape); b.errors.push(row.error)
    if (row.inUncertaintyBand != null) { b.bandN++; if (row.inUncertaintyBand) b.inBand++ }
    const t = (b.byType[propertyType || 'unknown'] ||= { n: 0, apes: [] }); t.n++; t.apes.push(row.ape)
  }
  const attributes = {}
  for (const [attribute, b] of Object.entries(byAttr)) {
    const apes = b.apes.filter((x) => x != null).sort((x, y) => x - y)
    const services = ATTRIBUTE_SERVICE[attribute] || []
    const tol = Math.min(...services.map((s) => tolerances[s] ?? Infinity), Infinity)
    const p90 = pct(apes, 0.9), mape = apes.length ? r(apes.reduce((t, x) => t + x, 0) / apes.length, 1) : null
    const bias = b.errors.length ? r(b.errors.reduce((t, x) => t + x, 0) / b.errors.length, 2) : null
    attributes[attribute] = {
      n: b.n, missing: b.missing, mape, medianApe: pct(apes, 0.5), p90Ape: p90, bias,
      bandCoverage: b.bandN ? r(b.inBand / b.bandN * 100, 0) : null,
      tolerancePct: Number.isFinite(tol) ? tol : null, services,
      verdict: b.n === 0 ? 'unsupported' : b.n < MIN_N ? 'insufficient' : Number.isFinite(tol) && p90 != null && p90 <= tol ? 'demonstrated' : 'outside_tolerance',
      byType: Object.fromEntries(Object.entries(b.byType).map(([k, v]) => [k, { n: v.n, mape: r(v.apes.filter((x) => x != null).reduce((t, x) => t + x, 0) / Math.max(1, v.apes.filter((x) => x != null).length), 1) }])),
    }
  }
  const services = {}
  for (const [svc, tol] of Object.entries(tolerances)) {
    const attrs = Object.entries(ATTRIBUTE_SERVICE).filter(([, s]) => s.includes(svc)).map(([a]) => a)
    const verdicts = attrs.map((a) => attributes[a]?.verdict || 'unsupported')
    services[svc] = { tolerancePct: tol, attributes: attrs, verdict: !attrs.length || verdicts.includes('unsupported') ? 'unsupported' : verdicts.every((v) => v === 'demonstrated') ? 'demonstrated' : verdicts.includes('outside_tolerance') ? 'outside_tolerance' : 'insufficient' }
  }
  return { sampleSize: scored.length, attributes, services }
}

/**
 * Translate measurement error into price and duration error for a service, using
 * the quote builder on truth vs predicted quantities. Pure given a quoteFn.
 */
export async function impactOnQuote(quoteFn, rows, requested) {
  const out = []
  for (const { truthQuantities, predictedQuantities, propertyType } of rows) {
    const [qt, qp] = await Promise.all([quoteFn(truthQuantities), quoteFn(predictedQuantities)])
    if (!qt?.ok || !qp?.ok) continue
    out.push({ propertyType, priceTruth: qt.customerTotalInclGst, pricePredicted: qp.customerTotalInclGst, priceErrPct: r((qp.customerTotalInclGst - qt.customerTotalInclGst) / qt.customerTotalInclGst * 100, 1), durationTruth: qt.duration?.elapsedMin, durationPredicted: qp.duration?.elapsedMin, durationErrPct: qt.duration?.elapsedMin ? r((qp.duration.elapsedMin - qt.duration.elapsedMin) / qt.duration.elapsedMin * 100, 1) : null })
  }
  const abs = (k) => out.map((o) => Math.abs(o[k])).filter(Number.isFinite).sort((a, b) => a - b)
  return { n: out.length, rows: out, priceP90AbsErrPct: pct(abs('priceErrPct'), 0.9), durationP90AbsErrPct: pct(abs('durationErrPct'), 0.9) }
}

/** DB-backed runner. */
export function createValidation({ db, assessor, quoteFn = null, now = () => Date.now(), pipelineVersion = 'assess-v1' }) {
  const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }
  async function run(businessId, { split = 'evaluation', createdBy = null } = {}) {
    const props = await unwrap(db.from('ai_validation_properties').select('*').eq('business_id', businessId).eq('split', split))
    const started = new Date(now()).toISOString()
    const scored = [], impacts = [], failures = []
    for (const prop of props) {
      try {
        const a = await assessor.run({ businessId, address: prop.address, requested: Object.keys(SERVICE_TOLERANCE_PCT), customerAnswers: {} })
        scored.push({ propertyId: prop.id, propertyType: prop.property_type, rows: scoreProperty(prop.truth, a) })
        if (quoteFn) impacts.push({ propertyType: prop.property_type, truthQuantities: prop.truth, predictedQuantities: Object.fromEntries(Object.entries(a.attributes).map(([k, v]) => [k, v.value])) })
      } catch (e) { failures.push({ propertyId: prop.id, error: e.code || e.message }) }
    }
    const report = { ...summarise(scored), failures, perProperty: scored, impact: quoteFn && impacts.length ? await impactOnQuote(quoteFn, impacts) : null, caveats: ['Truth values were verified independently of the pipeline (see ai_validation_properties.truth[*].source).', 'Only the evaluation split supports accuracy claims; the development split is for tuning.', split === 'evaluation' ? null : 'This is a development-split run: not evidence.'].filter(Boolean) }
    const row = await unwrap(db.from('ai_validation_runs').insert({ business_id: businessId, split, pipeline_version: pipelineVersion, started_at: started, finished_at: new Date(now()).toISOString(), sample_size: scored.length, report, created_by: createdBy }).select('id').single())
    return { id: row.id, report }
  }
  /** Latest evaluation run; used by the autonomy gate. */
  async function latest(businessId) {
    const rows = await unwrap(db.from('ai_validation_runs').select('*').eq('business_id', businessId).eq('split', 'evaluation').order('finished_at', { ascending: false }).limit(1))
    return rows[0] || null
  }
  async function backs(businessId, services) {
    if (!services.length) return false
    const run_ = await latest(businessId)
    if (!run_) return false
    return services.every((s) => run_.report?.services?.[s]?.verdict === 'demonstrated')
  }
  return { run, latest, backs }
}

const r = (x, d = 0) => { const m = 10 ** d; return Math.round(x * m) / m }
function pct(sorted, q) { if (!sorted.length) return null; const i = Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1) + 0.5)); return r(sorted[i], 1) }
