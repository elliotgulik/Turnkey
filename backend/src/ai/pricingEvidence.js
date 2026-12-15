// A historical lump-sum price is a comparison, not evidence of the price of
// a differently sized house. Learned prices must beat the current rate card
// on later, separate properties before they can replace it.
import { fitPricing, estimateLine, usableForPricing } from './pricingModel.js'
import { groupedChronologicalSplit, median, quantile, round } from './stats.js'

const UNITS = { house_wash: 'm', roof_treatment: 'm2', driveway: 'm2', deck: 'm2', fence: 'm', gutter: 'm', windows: 'count', solar: 'count', spider: 'm' }
const HEIGHT_SENSITIVE = new Set(['house_wash', 'windows', 'gutter', 'spider'])
export const normaliseAccess = value => ({ difficult: 'hard', steep: 'hard', hard: 'hard', easy: 'easy' })[value] || 'standard'
const unit = v => ({ 'm²': 'm2', sqm: 'm2', lm: 'm', panes: 'count', pane: 'count', windows: 'count' })[v] || v
export const pricingUnit = (service, value) => unit(value || UNITS[service])
const at = r => Date.parse(r.occurredAt || r.occurred_at)

export const hasKnownPriceBasis = r => r.source !== 'servicem8' || r.features?.priceBasis === 'servicem8_price_ex_tax_v2'

export function selectPricingEvidence({ records = [], line, features = {}, rateCard, now = Date.now() }) {
  records = records.filter(r => hasKnownPriceBasis(r) && r.features?.trainingPermitted !== false && Number.isFinite(at(r)) && at(r) <= now)
    .map(r => ({ ...r, occurredAt: new Date(at(r)).toISOString() }))
  const referenceModel = fitPricing(records, { now })
  const reference = estimateLine(referenceModel, line)
  const service = line.service, expectedUnit = pricingUnit(service, line.unit)
  const eligible = records.filter(r => {
    const f = r.features || {}
    return (r.service || f.service) === service && usableForPricing(r) && r.reliability === 'verified' &&
      Number.isFinite(at(r)) && at(r) <= now && f.quantity > 0 && f.quantityVerified === true && unit(f.unit) === expectedUnit && !!f.siteKey &&
      (!HEIGHT_SENSITIVE.has(service) || (Number(f.storeys) === Number(features.storeys) && Number(f.storeys) >= 1)) &&
      f.access != null && normaliseAccess(f.access) === normaliseAccess(features.access) &&
      (service !== 'fence' || Number(f.sides || 1) === Number(line.sides || 1))
  }).map(r => ({ ...r, occurredAt: new Date(at(r)).toISOString() }))
  const { train: initialTrain, holdout, groups } = groupedChronologicalSplit(eligible, r => r.features.siteKey, 0.2, 8)
  // A repeat visit recorded after the evaluation date must not train a past prediction.
  const firstTest = Math.min(...holdout.map(at))
  const train = initialTrain.filter(r => at(r) < firstTest)
  const validation = { measuredLines: eligible.length, properties: groups, trainLines: train.length, trainProperties: new Set(train.map(r => r.features.siteKey)).size,
    testLines: holdout.length, testProperties: new Set(holdout.map(r => r.features.siteKey)).size,
    passed: false, reason: 'Needs 8 verified training properties and 8 later, separate evaluation properties' }
  const card = rateCard(line, features)
  const baseline = card > 0 ? round(card / 1.15) : null
  let selected = { service, estimateExGst: baseline, low: null, high: null,
    confidence: baseline == null ? 'none' : 'low', selection: 'configured_rate_card',
    basis: 'Current measured rate card; historical lump sums are reference only' }
  if (validation.trainProperties >= 8 && validation.testProperties >= 8) {
    const model = fitPricing(train, { now })
    if (model.services[service]?.method === 'linear') {
      const predicted = holdout.map(r => estimateLine(model, { service, quantity: r.features.quantity }).estimateExGst)
      const cards = holdout.map(r => rateCard({ service, quantity: r.features.quantity, unit: expectedUnit, sides: line.sides }, features) / 1.15)
      const valid = predicted.every(v => Number.isFinite(v) && v > 0) && cards.every(v => Number.isFinite(v) && v > 0)
      if (valid) {
        const errors = predicted.map((v, i) => Math.abs(v - holdout[i].target.priceExGst) / holdout[i].target.priceExGst * 100)
        const cardErrors = cards.map((v, i) => Math.abs(v - holdout[i].target.priceExGst) / holdout[i].target.priceExGst * 100)
        // Repeat line items at one property must not dominate validation.
        const byProperty = values => {
          const groups = new Map()
          holdout.forEach((r, i) => { const key=r.features.siteKey; if(!groups.has(key))groups.set(key,[]); groups.get(key).push(values[i]) })
          return [...groups.values()].map(median)
        }
        const propertyErrors = byProperty(errors), cardPropertyErrors = byProperty(cardErrors)
        const quantities = train.map(r => r.features.quantity)
        Object.assign(validation, { medianErrorPct: round(median(propertyErrors)), p90ErrorPct: round(quantile(propertyErrors, 0.9)),
          rateCardMedianErrorPct: round(median(cardPropertyErrors)), quantityRange: [Math.min(...quantities), Math.max(...quantities)] })
        const inRange = line.quantity >= validation.quantityRange[0] && line.quantity <= validation.quantityRange[1]
        validation.passed = inRange && median(propertyErrors) < median(cardPropertyErrors) * 0.9 && quantile(propertyErrors, 0.9) <= 20
        validation.reason = validation.passed ? 'Measured model beats the rate card by at least 10% on separate properties' :
          !inRange ? 'New quantity is outside the measured training range' : 'Model has not beaten the rate card within the evaluation tolerance'
        if (validation.passed) {
          // Use the exact model evaluated above; do not refit on its holdout.
          const estimate = estimateLine(model, line)
          const band = Math.max(...errors) / 100
          selected = { ...estimate, selection: 'validated_measured_history', confidence: 'medium',
            low: round(estimate.estimateExGst * Math.max(0, 1 - band)), high: round(estimate.estimateExGst * (1 + band)),
            basis: `${estimate.basis}; evaluated on ${validation.testProperties} separate properties` }
        }
      }
    } else validation.reason = 'Measured history does not support a positive size-dependent price model'
  }
  return { ...selected, validation, reference: { estimateExGst: reference.estimateExGst,
    low: reference.low, high: reference.high, basis: reference.basis, comparableBySize: false } }
}
