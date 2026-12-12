// Job duration prediction.
//
// Three model types, from simplest to most flexible:
//  1. planning_prior : cost-engine productivity rates. NOT learned; used only
//                      when there is no verified history. Always labelled.
//  2. service_rates  : robust per-service median minutes-per-unit learned from
//                      verified single-service jobs, plus a learned setup time.
//  3. ridge_log      : ridge regression on log(labour minutes) with per-service
//                      presence and log-quantity terms, so combined services
//                      share setup and larger jobs get economies of scale.
//
// Labour (person-minutes) and elapsed time are predicted separately:
//   elapsed = labour / crew^alpha   (alpha < 1: doubling the crew does not halve time)
//
// Only records with reliability 'verified' (real start/finish times) are used
// for training. Scheduled durations are never treated as actual times.

import { median, quantile, ridge, errorMetrics, groupedChronologicalSplit, round } from './stats.js'

export const MODEL_SERVICES = ['house_wash', 'roof_treatment', 'driveway', 'deck', 'fence', 'gutter', 'windows', 'commercial', 'spider', 'solar', 'other']

// Units per crew-hour, from cost-engine.js SVC_COST (crew of 2). Editable via settings.
export const PLANNING_RATES = Object.freeze({
  house_wash: 35, roof_treatment: 70, driveway: 55, deck: 40, fence: 55, gutter: 45, windows: 20,
  commercial: 50, spider: 4, solar: 12, other: 2,
})
const STOREY_MULT = { 1: 1, 2: 1.2, 3: 1.44, 4: 1.73 }
const ACCESS_MULT = { easy: 0.95, standard: 1, hard: 1.15 }
const DEFAULT_ALPHA = 0.8
const DEFAULT_SETUP_MIN = 25 // per job, elapsed

const clampCrew = (c) => Math.max(1, Math.min(6, Math.round(Number(c) || 1)))

/** @typedef {{service:string, quantity:number}} Line */
/** @typedef {{lines:Line[], storeys?:number, access?:string, roofComplexity?:string, crew?:number}} JobFeatures */

function multipliers(f) {
  return (STOREY_MULT[Number(f.storeys)] || 1) * (ACCESS_MULT[f.access] || 1)
}

// ---------- 1. planning prior ----------
function predictPrior(f, params) {
  const crew = clampCrew(f.crew || 2)
  const m = multipliers(f)
  const parts = f.lines.map((l) => {
    const rate = params.rates[l.service] || PLANNING_RATES.other
    const crewMinutes = (Math.max(0, Number(l.quantity) || 0) / rate) * 60 * (l.service === 'house_wash' ? m : (ACCESS_MULT[f.access] || 1))
    return { service: l.service, labourMin: crewMinutes * (params.baseCrew || 2) } // rates are crew rates (cost-engine.js)
  })
  const setupLabour = params.setupMin * crew
  return { parts, setupLabour, labourMin: parts.reduce((t, p) => t + p.labourMin, 0) + setupLabour }
}

// ---------- 2. service rates ----------
// Partial pooling: with only a handful of jobs for a service, the observed
// median is noisy, so each rate is shrunk toward the planning prior with
// PRIOR_WEIGHT pseudo-observations (empirical-Bayes style, deterministic).
// rate = (n * observed + k * prior) / (n + k). As n grows the data wins.
const PRIOR_WEIGHT = 4
export function fitServiceRates(records, prior = null) {
  const perService = {}
  const setups = []
  for (const r of records) {
    if (r.features.lines.length !== 1) continue
    const l = r.features.lines[0]
    if (!(l.quantity > 0)) continue
    ;(perService[l.service] ||= []).push(r)
  }
  const rates = {}
  const pooled = {}
  for (const [s, rs] of Object.entries(perService)) {
    if (rs.length < 3) continue
    // Fit labour = setup + rate * qty * mult with a robust two-step: median setup from
    // the smallest jobs, then median per-unit rate on the remainder.
    rates[s] = median(rs.map((r) => (r.target.labourMin) / (r.features.lines[0].quantity * multipliers(r.features))))
  }
  // Setup = median of labour not explained by quantity (Theil-Sen style intercept).
  for (const [s, rs] of Object.entries(perService)) {
    if (!rates[s]) continue
    const qs = rs.map((r) => r.features.lines[0].quantity * multipliers(r.features))
    const ys = rs.map((r) => r.target.labourMin)
    const slopes = []
    for (let i = 0; i < qs.length; i++) for (let j = i + 1; j < qs.length; j++) if (qs[j] !== qs[i]) slopes.push((ys[j] - ys[i]) / (qs[j] - qs[i]))
    if (slopes.length >= 3) {
      const slope = Math.max(0, median(slopes))
      rates[s] = slope || rates[s]
      setups.push(...ys.map((y, i) => y - slope * qs[i]))
    }
    // Shrink toward the prior's labour-per-unit (prior rates are units per crew-hour for baseCrew people).
    const priorRate = prior?.rates?.[s] ? (60 / prior.rates[s]) * (prior.baseCrew || 2) : null
    if (priorRate) {
      const n = rs.length
      pooled[s] = { observed: round(rates[s], 3), prior: round(priorRate, 3), n }
      rates[s] = (n * rates[s] + PRIOR_WEIGHT * priorRate) / (n + PRIOR_WEIGHT)
    }
  }
  const setupLabour = setups.length >= 3 ? Math.max(0, median(setups)) : DEFAULT_SETUP_MIN * 2
  return { rates, setupLabour, pooled, priorWeight: prior ? PRIOR_WEIGHT : 0 }
}

function predictServiceRates(f, params, fallback) {
  const parts = f.lines.map((l) => {
    const rate = params.rates[l.service]
    if (rate == null) return { service: l.service, labourMin: predictPrior({ ...f, lines: [l] }, fallback).parts[0].labourMin, fromPrior: true }
    return { service: l.service, labourMin: rate * (Number(l.quantity) || 0) * multipliers(f) }
  })
  return { parts, setupLabour: params.setupLabour, labourMin: parts.reduce((t, p) => t + p.labourMin, 0) + params.setupLabour }
}

// ---------- 3. ridge on log labour ----------
function ridgeRow(f, services) {
  const row = []
  for (const s of services) {
    const l = f.lines.find((x) => x.service === s)
    row.push(l ? 1 : 0, l ? Math.log1p(Math.max(0, Number(l.quantity) || 0)) : 0)
  }
  row.push((Number(f.storeys) || 1) - 1, f.access === 'hard' ? 1 : 0, f.access === 'easy' ? 1 : 0, f.roofComplexity === 'complex' ? 1 : 0)
  return row
}
function ridgeNames(services) {
  return [...services.flatMap((s) => [`${s} present`, `${s} size`]), 'extra storeys', 'hard access', 'easy access', 'complex roof']
}
function fitRidge(records, lambda = 1) {
  const services = [...new Set(records.flatMap((r) => r.features.lines.map((l) => l.service)))].sort()
  const X = records.map((r) => ridgeRow(r.features, services))
  const y = records.map((r) => Math.log(Math.max(1, r.target.labourMin)))
  const { intercept, coef } = ridge(X, y, { lambda })
  return { services, intercept, coef, lambda }
}
function predictRidge(f, params) {
  const unknown = f.lines.filter((l) => !params.services.includes(l.service)).map((l) => l.service)
  const row = ridgeRow({ ...f, lines: f.lines.filter((l) => params.services.includes(l.service)) }, params.services)
  const names = ridgeNames(params.services)
  const terms = row.map((x, i) => ({ name: names[i], effect: params.coef[i] * x })).filter((t) => t.effect !== 0)
  const logLabour = params.intercept + terms.reduce((t, x) => t + x.effect, 0)
  return { labourMin: Math.exp(logLabour), terms, unknownServices: unknown }
}

// ---------- crew scaling ----------
export function fitAlpha(records) {
  const vals = records
    .filter((r) => clampCrew(r.features.crew) > 1 && r.target.elapsedMin > 0 && r.target.labourMin > r.target.elapsedMin * 0.9)
    .map((r) => Math.log(r.target.labourMin / r.target.elapsedMin) / Math.log(clampCrew(r.features.crew)))
  if (vals.length < 5) return { alpha: DEFAULT_ALPHA, learned: false, n: vals.length }
  return { alpha: Math.min(1, Math.max(0.5, median(vals))), learned: true, n: vals.length }
}
export function elapsedFromLabour(labourMin, crew, alpha) {
  const c = clampCrew(crew)
  return labourMin / c ** alpha
}

// ---------- public API ----------
export function predictLabour(model, f) {
  const fallback = model.fallback || { rates: { ...PLANNING_RATES }, setupMin: DEFAULT_SETUP_MIN }
  if (model.algorithm === 'ridge_log') return predictRidge(f, model.params)
  if (model.algorithm === 'service_rates') return predictServiceRates(f, model.params, fallback)
  return predictPrior(f, model.params || fallback)
}

/**
 * Produce a full, explained prediction.
 * @returns {{labourMin, elapsedMin, range, recommendedBookingMin, crew, confidence, perService, factors, basis}}
 */
export function predictJob(model, f, { travelBufferMin = 20 } = {}) {
  const crew = clampCrew(f.crew || model.defaultCrew || 2)
  const p = predictLabour(model, { ...f, crew })
  const alpha = model.alpha ?? DEFAULT_ALPHA
  const labourMin = p.labourMin
  const elapsedMin = elapsedFromLabour(labourMin, crew, alpha)
  const lo = model.residual?.p10 ?? 0.75
  const hi = model.residual?.p90 ?? 1.35
  const perService = p.parts
    ? p.parts.map((x) => ({ service: x.service, elapsedMin: round(elapsedFromLabour(x.labourMin, crew, alpha), 0), fromPrior: !!x.fromPrior }))
    : null
  const setupElapsed = p.setupLabour != null ? round(elapsedFromLabour(p.setupLabour, crew, alpha), 0) : null
  const standalone = perService ? perService.reduce((t, x) => t + x.elapsedMin, 0) + (setupElapsed || 0) * perService.length : null
  const factors = []
  if (p.terms) for (const t of p.terms.slice().sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect)).slice(0, 5)) factors.push(`${t.name}: ${t.effect >= 0 ? '+' : ''}${Math.round((Math.exp(t.effect) - 1) * 100)}%`)
  if (f.storeys > 1) factors.push(`${f.storeys} storeys increase house-wash time`)
  if (f.access && f.access !== 'standard') factors.push(`${f.access} access`)
  if (crew > 1) factors.push(`crew of ${crew}: elapsed = labour / ${crew}^${round(alpha, 2)} (not a straight division)`)
  if (p.unknownServices?.length) factors.push(`no learned data for: ${p.unknownServices.join(', ')}`)
  const p80 = elapsedMin * Math.max(1, model.residual?.p80 ?? 1.2)
  return {
    basis: model.algorithm,
    modelVersion: model.version ?? null,
    labourMin: round(labourMin, 0),
    elapsedMin: round(elapsedMin, 0),
    range: { elapsedLow: round(elapsedMin * lo, 0), elapsedHigh: round(elapsedMin * hi, 0), coverage: '80%' },
    recommendedBookingMin: Math.ceil((p80 + travelBufferMin) / 30) * 30,
    crew,
    setupElapsedMin: setupElapsed,
    combinedSavingMin: standalone != null && perService.length > 1 ? round(standalone - elapsedMin, 0) : 0,
    perService,
    confidence: model.confidence || 'low',
    factors,
    isPlanningEstimate: model.algorithm === 'planning_prior',
  }
}

export function priorModel(rates = PLANNING_RATES, setupMin = DEFAULT_SETUP_MIN, baseCrew = 2) {
  return {
    algorithm: 'planning_prior', version: 0, params: { rates: { ...PLANNING_RATES, ...rates }, setupMin, baseCrew }, alpha: DEFAULT_ALPHA, defaultCrew: baseCrew,
    residual: null, confidence: 'low',
    note: 'Planning estimate from the productivity rates in Pricing & costs (cost-engine.js). Not learned from verified job times.',
  }
}

function residualQuantiles(model, records) {
  const ratios = records.map((r) => r.target.labourMin / Math.max(1, predictLabour(model, r.features).labourMin)).filter((x) => x > 0)
  if (ratios.length < 5) return null
  return { p10: round(quantile(ratios, 0.1), 3), p80: round(quantile(ratios, 0.8), 3), p90: round(quantile(ratios, 0.9), 3), n: ratios.length }
}

function evaluate(model, holdout) {
  if (!holdout.length) return null
  const actualL = holdout.map((r) => r.target.labourMin)
  const predL = holdout.map((r) => predictLabour(model, r.features).labourMin)
  const withElapsed = holdout.filter((r) => r.target.elapsedMin > 0)
  return {
    labour: errorMetrics(actualL, predL),
    elapsed: withElapsed.length ? errorMetrics(withElapsed.map((r) => r.target.elapsedMin), withElapsed.map((r) => elapsedFromLabour(predictLabour(model, r.features).labourMin, r.features.crew, model.alpha ?? DEFAULT_ALPHA))) : null,
  }
}

function confidenceFor(n, metrics) {
  if (!metrics || n < 20 || metrics.labour.n < 5) return 'low'
  return metrics.labour.mape > 25 ? 'medium' : 'high'
}

/**
 * Train candidate models on verified records with a chronological holdout,
 * compare them (and the currently active model) on the same unseen data and
 * return the best candidate plus a promotion decision.
 */
export function trainDuration(allRecords, { active = null, minRecords = 12, prior: priorIn = null } = {}) {
  const records = allRecords.filter((r) => r.reliability === 'verified' && r.target?.labourMin > 0 && r.features?.lines?.length)
  const prior = priorIn || priorModel()
  if (records.length < minRecords) {
    return {
      status: 'insufficient_data', verifiedRecords: records.length, required: minRecords,
      candidate: null, comparison: [], promote: false,
      message: `Need at least ${minRecords} verified job times (have ${records.length}). Using planning estimates only.`,
    }
  }
  // Group by property so repeat visits never straddle train and holdout.
  const { train, holdout, groups } = groupedChronologicalSplit(records, (r) => r.features?.siteKey || null, 0.2, 3)
  const alphaFit = fitAlpha(train)
  const candidates = [
    { ...prior, alpha: alphaFit.alpha },
    { algorithm: 'service_rates', params: fitServiceRates(train, prior.params), alpha: alphaFit.alpha, fallback: prior.params },
  ]
  if (train.length >= 20) {
    try { candidates.push({ algorithm: 'ridge_log', params: fitRidge(train, 1), alpha: alphaFit.alpha }) } catch { /* singular: skip */ }
  }
  const comparison = candidates.map((m) => ({ algorithm: m.algorithm, metrics: evaluate(m, holdout) }))
  if (active) comparison.push({ algorithm: `active v${active.version} (${active.algorithm})`, metrics: evaluate(active, holdout), isActive: true })
  const ranked = comparison.filter((c) => !c.isActive && c.metrics).sort((a, b) => a.metrics.labour.mae - b.metrics.labour.mae)
  const best = candidates.find((c) => c.algorithm === ranked[0]?.algorithm) || candidates[0]
  const bestMetrics = ranked[0]?.metrics || null
  // Refit the chosen algorithm on all records for deployment; keep holdout metrics as its score.
  const final = best.algorithm === 'ridge_log' ? { ...best, params: fitRidge(records, 1) }
    : best.algorithm === 'service_rates' ? { ...best, params: fitServiceRates(records, prior.params) } : best
  final.alpha = fitAlpha(records).alpha
  final.residual = residualQuantiles(best, holdout.length >= 5 ? holdout : train)
  final.confidence = confidenceFor(records.length, bestMetrics)
  const activeMetrics = comparison.find((c) => c.isActive)?.metrics
  const promote = !!bestMetrics && holdout.length >= 3 && (!activeMetrics || bestMetrics.labour.mae < activeMetrics.labour.mae)
  return {
    status: 'trained', verifiedRecords: records.length, trainCount: train.length, holdoutCount: holdout.length, propertyGroups: groups, splitMethod: 'grouped_chronological',
    trainedThrough: train[train.length - 1]?.occurredAt || null,
    alpha: alphaFit, candidate: final, metrics: bestMetrics, comparison, promote,
    message: promote ? `${final.algorithm} beat the alternatives on ${holdout.length} unseen jobs.`
      : activeMetrics ? 'Candidate did not beat the active model on unseen jobs; active model kept.' : 'Holdout too small to justify promotion.',
  }
}

/** Compare a prediction with what actually happened. */
export function compareOutcome(prediction, actual) {
  const errMin = actual.elapsedMin - prediction.elapsedMin
  const pct = prediction.elapsedMin > 0 ? (errMin / prediction.elapsedMin) * 100 : null
  const causes = []
  if (Math.abs(pct) >= 25) {
    if (actual.crew && actual.crew !== prediction.crew) causes.push(`crew was ${actual.crew}, predicted for ${prediction.crew}`)
    if (actual.extraWork) causes.push('additional work on site')
    if (actual.weatherDelay) causes.push('weather delay')
    if (actual.accessIssue) causes.push('access problem')
    if (prediction.isPlanningEstimate) causes.push('prediction was a planning estimate, not a learned model')
    if (!causes.length) causes.push('unexplained: review measurements and job notes')
  }
  return { errorMinutes: round(errMin, 0), errorPct: round(pct, 1), significant: Math.abs(pct) >= 25, causes }
}
