// Scores storey predictions against verified labels. Pure; the route feeds it
// rows from ai_storey_labels. Nothing here is a model's self-reported
// confidence: every number is an observed outcome on a labelled property.
import { storeysMaterial } from './storeys.js'

const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null)

/**
 * @param {Array<{truth:{classification:string, maxExposedLevels?:number, elevations?:object}, prediction?:{classification:string, maxExposedLevels?:number, decision?:{action:string}}, property_type?:string, split?:string, requested?:string[], priceImpactPct?:number}>} rows
 */
export function scoreStoreys(rows = []) {
  const scored = rows.filter((r) => r.truth?.classification && r.truth.classification !== 'unknown')
  const predicted = scored.filter((r) => r.prediction)
  const firm = predicted.filter((r) => r.prediction.classification !== 'unknown' && r.prediction.decision?.action !== 'ask')
  const correct = firm.filter((r) => r.prediction.classification === r.truth.classification)
  const under = predicted.filter((r) => r.prediction.maxExposedLevels != null && r.truth.maxExposedLevels != null && r.prediction.maxExposedLevels < r.truth.maxExposedLevels)
  const asked = predicted.filter((r) => r.prediction.decision?.action === 'ask' || r.prediction.classification === 'unknown')
  const byType = {}
  for (const r of predicted) {
    const t = r.property_type || r.truth.classification
    const b = byType[t] || (byType[t] = { n: 0, firm: 0, correct: 0, asked: 0, under: 0 })
    b.n++
    if (firm.includes(r)) { b.firm++; if (correct.includes(r)) b.correct++ }
    if (asked.includes(r)) b.asked++
    if (under.includes(r)) b.under++
  }
  const wrong = firm.filter((r) => !correct.includes(r))
  const impacts = wrong.map((r) => r.priceImpactPct).filter((x) => Number.isFinite(x))
  return {
    n: scored.length, predicted: predicted.length, firm: firm.length,
    classificationAccuracyPct: pct(correct.length, firm.length),           // among firm (non-asked) predictions
    coveragePct: pct(firm.length, predicted.length),                        // how often it did not have to ask
    clarificationRatePct: pct(asked.length, predicted.length),
    underestimateRatePct: pct(under.length, predicted.filter((r) => r.prediction.maxExposedLevels != null).length),
    byType: Object.fromEntries(Object.entries(byType).map(([k, b]) => [k, { ...b, accuracyPct: pct(b.correct, b.firm) }])),
    wrongFirmPredictions: wrong.map((r) => ({ address: r.address, predicted: r.prediction.classification, truth: r.truth.classification, priceImpactPct: r.priceImpactPct ?? null, material: storeysMaterial(r.requested || ['house_wash']) })),
    priceImpactOfMistakes: impacts.length ? { n: impacts.length, meanPct: Math.round((impacts.reduce((a, b) => a + b, 0) / impacts.length) * 10) / 10, maxPct: Math.max(...impacts) } : null,
    verdict: firm.length >= 20 && pct(correct.length, firm.length) >= 95 && pct(under.length, predicted.length) <= 2 ? 'demonstrated' : firm.length ? 'not_demonstrated' : 'no_firm_predictions',
    requirement: 'At least 20 firm predictions on verified properties, >= 95% classification accuracy and <= 2% underestimates of maximum exposed levels before storeys may be trusted without a customer check.',
  }
}

/** Calibration: for each decision action, how often the firm prediction was right. Used to set the ask threshold from outcomes. */
export function calibration(rows = []) {
  const bins = {}
  for (const r of rows) {
    if (!r.prediction || !r.truth?.classification) continue
    const k = `${r.prediction.basis || 'none'}|${r.prediction.unseenSides?.length ? 'partial' : 'full'}`
    const b = bins[k] || (bins[k] = { n: 0, correct: 0 })
    b.n++
    if (r.prediction.classification === r.truth.classification) b.correct++
  }
  return Object.fromEntries(Object.entries(bins).map(([k, b]) => [k, { ...b, accuracyPct: pct(b.correct, b.n), trustAlone: b.n >= 20 && pct(b.correct, b.n) >= 95 }]))
}
