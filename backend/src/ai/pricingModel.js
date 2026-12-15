// Historical price estimate: "what Nova would typically quote".
//
// Training records (dataset 'pricing') are individual quote/invoice lines:
//   features: { service, quantity|null, unit, storeys, access, serviceCount, discounted }
//   target:   { priceExGst, accepted: true|false|null, marginExGst?: number }
//
// Method, per service:
//  - Recency weight with a 180-day half-life.
//  - Exclude flagged lines (discounted, known underquotes, review-required).
//  - Exclude lines whose known margin is below the floor, so historical
//    underquoting is not replicated.
//  - If at least 8 lines have measured quantities: weighted least squares
//    price = base + rate * quantity, robust to outliers (2-pass MAD trim).
//  - Otherwise: weighted median flat price with an interquartile range.
// Comparables are the nearest historical lines by service, size and recency.

import { weightedQuantile, median, mad, ridge, wilson, round, quantile } from './stats.js'

const HALF_LIFE_DAYS = 180
const MIN_LINES = 5

const ageWeight = (occurredAt, now) => 0.5 ** ((now - Date.parse(occurredAt)) / 86400000 / HALF_LIFE_DAYS)

export function usableForPricing(r, { marginFloor = null } = {}) {
  if (r.reliability === 'excluded') return false
  if (r.review_status === 'needs_review' || r.reviewStatus === 'needs_review') return false
  const flags = r.quality_flags || r.qualityFlags || []
  if (flags.includes('discounted') || flags.includes('underquoted') || flags.includes('price_outlier')) return false
  if (marginFloor != null && Number.isFinite(r.target?.marginExGst) && r.target.marginExGst < marginFloor) return false
  return r.target?.priceExGst > 0
}

export function fitPricing(records, { now = Date.now(), marginFloor = null } = {}) {
  const byService = {}
  for (const r of records) if (usableForPricing(r, { marginFloor })) (byService[r.service || r.features.service] ||= []).push(r)
  const services = {}
  for (const [s, rs] of Object.entries(byService)) {
    if (rs.length < MIN_LINES) { services[s] = { method: 'insufficient', n: rs.length }; continue }
    const w = rs.map((r) => ageWeight(r.occurredAt, now))
    const prices = rs.map((r) => r.target.priceExGst)
    const flat = {
      median: weightedQuantile(prices, w, 0.5), p25: weightedQuantile(prices, w, 0.25), p75: weightedQuantile(prices, w, 0.75),
      min: Math.min(...prices),
    }
    const measured = rs.map((r, i) => ({ r, w: w[i] })).filter((x) => x.r.features.quantity > 0)
    let linear = null
    if (measured.length >= 8) {
      let rows = measured
      for (let pass = 0; pass < 2; pass++) {
        const fit = ridge(rows.map((x) => [x.r.features.quantity]), rows.map((x) => x.r.target.priceExGst), { lambda: 1e-6, weights: rows.map((x) => x.w) })
        const res = rows.map((x) => x.r.target.priceExGst - (fit.intercept + fit.coef[0] * x.r.features.quantity))
        const m = mad(res) || 1
        linear = { base: fit.intercept, rate: fit.coef[0], residualMad: m, n: rows.length }
        rows = rows.filter((_, i) => Math.abs(res[i]) <= 2.5 * 1.4826 * m)
        if (rows.length < 8) break
      }
      if (!(linear.rate > 0)) linear = null
    }
    const dispersion = flat.median > 0 ? (flat.p75 - flat.p25) / flat.median : 1
    services[s] = {
      method: linear ? 'linear' : 'flat', n: rs.length, flat: mapRound(flat), linear: linear && mapRound(linear, 4),
      minimumCharge: round(quantile(prices, 0.1), 2),
      confidence: rs.length >= 30 && dispersion < 0.35 ? 'high' : rs.length >= 12 ? 'medium' : 'low',
    }
  }
  return { algorithm: 'weighted_service_pricing', fittedAt: new Date(now).toISOString(), halfLifeDays: HALF_LIFE_DAYS, services }
}

function mapRound(o, d = 2) { return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? round(v, d) : v])) }

export function estimateLine(model, { service, quantity }) {
  const m = model?.services?.[service]
  if (!m || m.method === 'insufficient') return { service, estimateExGst: null, low: null, high: null, confidence: 'none', basis: `fewer than ${MIN_LINES} reliable historical ${service} prices` }
  if (m.method === 'linear' && quantity > 0) {
    const est = Math.max(m.minimumCharge, m.linear.base + m.linear.rate * quantity)
    const spread = 1.4826 * m.linear.residualMad
    return { service, estimateExGst: round(est, 2), low: round(Math.max(m.minimumCharge, est - spread), 2), high: round(est + spread, 2), confidence: m.confidence, basis: `$${m.linear.base} + $${m.linear.rate}/unit from ${m.linear.n} measured jobs` }
  }
  return { service, estimateExGst: m.flat.median, low: m.flat.p25, high: m.flat.p75, confidence: m.confidence === 'high' ? 'medium' : m.confidence, basis: `typical ${service} price from ${m.n} jobs (no size data)` }
}

export function comparables(records, { service, quantity, storeys }, k = 5, now = Date.now()) {
  return records
    .filter((r) => (r.service || r.features.service) === service && usableForPricing(r))
    .map((r) => {
      const q = r.features.quantity
      const sizeGap = quantity > 0 && q > 0 ? Math.abs(Math.log(q / quantity)) : 1
      const storeyGap = storeys && r.features.storeys ? Math.abs(storeys - r.features.storeys) * 0.5 : 0
      const ageYears = (now - Date.parse(r.occurredAt)) / (365 * 86400000)
      return { r, score: sizeGap + storeyGap + ageYears }
    })
    .sort((a, b) => a.score - b.score)
    .slice(0, k)
    .map(({ r }) => ({
      ref: r.source_ref || r.sourceRef, date: r.occurredAt.slice(0, 10), service,
      quantity: r.features.quantity ?? null, unit: r.features.unit ?? null, storeys: r.features.storeys ?? null,
      priceExGst: r.target.priceExGst, accepted: r.target.accepted ?? null,
    }))
}

/**
 * Historical acceptance by price band, relative to the typical price. This is
 * an association in past data, not a prediction of how a specific customer
 * will respond to a different price.
 */
export function acceptanceByBand(records, model, { minDecided = 30 } = {}) {
  const decided = records.filter((r) => r.target?.accepted === true || r.target?.accepted === false)
  if (decided.length < minDecided) return { available: false, decided: decided.length, required: minDecided, bands: [] }
  const bands = [['<90% of typical', 0, 0.9], ['90–110%', 0.9, 1.1], ['>110% of typical', 1.1, Infinity]]
    .map(([label, lo, hi]) => {
      const inBand = decided.filter((r) => {
        const est = estimateLine(model, { service: r.features.service, quantity: r.features.quantity }).estimateExGst
        if (!est) return false
        const ratio = r.target.priceExGst / est
        return ratio >= lo && ratio < hi
      })
      const won = inBand.filter((r) => r.target.accepted).length
      const w = wilson(won, inBand.length)
      return { label, n: inBand.length, rate: round(w.p, 3), low: round(w.low, 3), high: round(w.high, 3) }
    })
  return { available: true, decided: decided.length, bands, caveat: 'Historical association only; not proof of how a customer will respond to a different price.' }
}

export function likelihoodFor(acceptance, ratio) {
  if (!acceptance?.available) return null
  const band = ratio < 0.9 ? acceptance.bands[0] : ratio < 1.1 ? acceptance.bands[1] : acceptance.bands[2]
  return band && band.n >= 10 ? band : null
}

export { median }
