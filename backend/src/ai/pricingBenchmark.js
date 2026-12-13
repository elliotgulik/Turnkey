// Scores a pricing_config against Nova's real quotes.
//
// The benchmark rows live in docs/duet-ai/quote-benchmark.json: every priced
// line item from ServiceM8 (won, lost and open quotes) with the mapped
// ground-floor perimeter and footprint of the quoted building. The score
// answers one question: if Duet priced these jobs with this config, how far
// would it land from what Nova actually quoted?
//
// Measured services (house wash by perimeter, roof treatment by footprint)
// run through the real pricing engine via loadEngines(), exactly as the Quote
// Builder and Duet's rate card do. Flat services (windows, gutters, decks ...)
// have no measurement in ServiceM8, so the config's per-visit minimum (or
// base) is scored as a flat price against the quoted amounts.
//
// Nothing here learns or predicts: it reports error against the quotes, so a
// proposed rate card can be checked before it is entered in the Pricing tab.
//
//   node backend/src/ai/pricingBenchmark.js            # engine defaults
//   node backend/src/ai/pricingBenchmark.js cfg.json   # a pricing_config

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEngines } from './sharedEngines.js'

const here = path.dirname(fileURLToPath(import.meta.url))
export const BENCHMARK_PATH = path.resolve(here, '../../../docs/duet-ai/quote-benchmark.json')

/** Engine quantity for a benchmark row, or null when the row has no usable measurement. */
export const MEASURED = Object.freeze({
  housewash: (r) => (r.perimeterM > 0 ? r.perimeterM : null),
  rooftreatment: (r) => (r.footprintM2 > 0 ? r.footprintM2 : null),
})

export function loadBenchmark(file = BENCHMARK_PATH) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(data.rows)) throw new Error('benchmark file has no rows')
  return data
}

const quantile = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b)
  if (!s.length) return NaN
  const i = (s.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i)
  return s[lo] + (s[hi] - s[lo]) * (i - lo)
}
const round = (x, d = 0) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null)

function summarise(errors) {
  const abs = errors.map(Math.abs)
  return {
    n: errors.length,
    medianAbsError: round(quantile(abs, 0.5)),
    p75AbsError: round(quantile(abs, 0.75)),
    within50: round(abs.filter((e) => e <= 50).length / (abs.length || 1), 2),
    // median (quoted - modelled): positive means the config prices below Nova's quotes
    bias: round(quantile(errors, 0.5)),
  }
}

/**
 * Score one pricing_config against benchmark rows.
 * @param {object} pricingConfig  businesses.pricing_config shape ({rates, lineCharges, ...})
 * @param {object} [opts]
 * @param {object[]} [opts.rows]   benchmark rows (default: the repo file)
 * @param {string} [opts.since]    ISO date; only rows dated on/after it
 * @param {string[]} [opts.outcomes] default ['won','lost','open']
 */
export function scoreConfig(pricingConfig = {}, opts = {}) {
  const rows = (opts.rows || loadBenchmark().rows).filter((r) =>
    (!opts.since || (r.date && r.date >= opts.since)) &&
    (opts.outcomes || ['won', 'lost', 'open']).includes(r.outcome) && !r.note)
  const { pricing } = loadEngines(pricingConfig)
  const byService = {}
  for (const r of rows) {
    const svc = r.service
    if (!pricing.SERVICES[svc]) continue
    let modelled
    if (MEASURED[svc]) {
      const qty = MEASURED[svc](r)
      if (qty == null) continue
      modelled = pricing.lineTotal({ svc, qty, storeys: svc === 'housewash' ? 1 : undefined })
    } else {
      const { base, min } = pricing.lineCharges(svc)
      modelled = min > 0 ? min : base > 0 ? base : null
      if (modelled == null) continue
    }
    const s = (byService[svc] = byService[svc] || { errors: [], quoted: [] })
    s.errors.push(r.price - modelled)
    s.quoted.push(r.price)
  }
  const out = {}
  for (const [svc, s] of Object.entries(byService)) {
    out[svc] = {
      ...summarise(s.errors),
      medianQuoted: round(quantile(s.quoted, 0.5)),
      method: MEASURED[svc] ? 'engine lineTotal on mapped size' : 'flat: configured minimum or base',
    }
  }
  return { rows: rows.length, services: out }
}

export function formatScore(score) {
  const lines = [`rows considered: ${score.rows}`]
  for (const [svc, s] of Object.entries(score.services)) {
    lines.push(`${svc.padEnd(14)} n=${String(s.n).padEnd(4)} median |err| $${s.medianAbsError}  p75 $${s.p75AbsError}  within $50: ${Math.round(s.within50 * 100)}%  bias ${s.bias >= 0 ? '+' : ''}${s.bias}  (quoted median $${s.medianQuoted}; ${s.method})`)
  }
  return lines.join('\n')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cfg = process.argv[2] ? JSON.parse(fs.readFileSync(process.argv[2], 'utf8')) : {}
  const since = process.argv[3] || undefined
  console.log(formatScore(scoreConfig(cfg, { since })))
}
