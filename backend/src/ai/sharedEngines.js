// Runs Duet's existing browser engines on the server, so the AI features use
// exactly the same productivity rates, chemical costs, wages, overheads,
// customer rate card and target-margin maths as the Pricing tab, the Quote
// Builder and the Google Earth extension:
//   cost-engine.js    (TK_COST)    labour time, chemicals, travel, overheads, margin
//   pricing-engine.js (TK_PRICING) customer rate card (GST inclusive)
//
// Each call gets a fresh sandbox, configured with one business's saved
// businesses.pricing_config exactly as index.html's applyPricingConfig()
// does, so one business's settings can never leak into another's.

import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../../..')
const load = (f) => new vm.Script(fs.readFileSync(path.join(root, f), 'utf8'), { filename: f })
const COST_SCRIPT = load('cost-engine.js')
const PRICING_SCRIPT = load('pricing-engine.js')

// AI service keys -> engine service keys.
export const ENGINE_SVC = Object.freeze({
  house_wash: 'housewash', roof_treatment: 'rooftreatment', driveway: 'driveway', deck: 'deck',
  fence: 'fence', gutter: 'gutter', windows: 'windows',
})
export const AI_SVC = Object.freeze(Object.fromEntries([
  ...Object.entries(ENGINE_SVC).map(([a, e]) => [e, a]), ['roof', 'roof_treatment'], ['patio', 'driveway'],
]))

export function loadEngines(pricingConfig = {}) {
  const sandbox = { window: {}, console: { log() {}, warn() {}, error() {} } }
  vm.createContext(sandbox)
  COST_SCRIPT.runInContext(sandbox)
  PRICING_SCRIPT.runInContext(sandbox)
  const cost = sandbox.window.TK_COST
  const pricing = sandbox.window.TK_PRICING
  const config = pricingConfig || {}
  cost.applyChemicalConfig(config)
  if (config.rates) for (const [k, v] of Object.entries(config.rates)) if (pricing.SERVICES[k]) pricing.SERVICES[k].rate = v
  // Per-visit base charge and minimum per service (pricing_config.lineCharges).
  pricing.applyLineChargeOverrides(config.lineCharges)
  if (config.costInputs) Object.assign(cost.COST_INPUTS, config.costInputs)
  if (config.overheads) for (const [k, v] of Object.entries(config.overheads)) if (cost.OVERHEADS[k] && typeof v === 'number') cost.OVERHEADS[k].perMonth = v
  return { cost, pricing }
}

/** Convert AI job features to the engines' line shape. */
export function toEngineLines(f) {
  return (f.lines || []).filter((l) => ENGINE_SVC[l.service] && l.quantity > 0).map((l) => ({
    svc: ENGINE_SVC[l.service], qty: l.quantity, storeys: l.service === 'house_wash' ? f.storeys || 1 : undefined,
    ...(l.service === 'fence' ? { sides: l.sides } : {}),
  }))
}

/**
 * The business's current configured estimate for a job: what the Quote
 * Builder would show today. Used as the planning prior for duration and as
 * the configured cost basis for margin.
 */
export function configuredEstimate(pricingConfig, f, { targetMargin, travel } = {}) {
  const { cost, pricing } = loadEngines(pricingConfig)
  const lines = toEngineLines(f)
  const breakdown = cost.costBreakdown(lines, travel || null, { targetMargin, access: f.access })
  const rateCardIncl = pricing.quoteTotal(lines, { access: f.access })
  const crew = Number(cost.COST_INPUTS.crew) || 2
  return {
    // cost-engine minutes are crew-elapsed minutes; labour = elapsed x crew.
    elapsedMin: breakdown.labourMin,
    labourMin: breakdown.labourMin * crew,
    crew,
    perLine: lines.map((l) => ({ service: AI_SVC[l.svc], elapsedMin: Math.round(cost.lineCleanMin(l, f.access)) })),
    setupMin: Number(cost.COST_INPUTS.setupMin) || 0,
    costExGst: breakdown.costUnrounded,
    breakdown: {
      wages: breakdown.wageCost, chemicals: breakdown.chem, litres: breakdown.litres, fuel: breakdown.fuelCost,
      equipment: breakdown.equipmentCost, consumables: breakdown.consumablesCost, overheads: breakdown.overheadCost,
      travelKm: breakdown.travelKm, travelIsEstimate: breakdown.travelIsEstimate,
    },
    recommendedInclGst: breakdown.recommended,
    rateCardInclGst: rateCardIncl,
    unsetChemicals: breakdown.unsetChemicals || [],
    unmodelledServices: (f.lines || []).filter((l) => !ENGINE_SVC[l.service]).map((l) => l.service),
    unmeasuredServices: (f.lines || []).filter((l) => ENGINE_SVC[l.service] && !(l.quantity > 0)).map((l) => l.service),
    inputs: { ...cost.COST_INPUTS },
    overheadsMonthly: cost.overheadsMonthly(),
    overheadPerJob: cost.overheadPerJob(),
    gstRate: cost.GST_RATE,
  }
}

/** Customer rate-card price (GST inclusive) for one line, from pricing-engine.js. */
export function rateCardLine(pricingConfig, line, f) {
  const { pricing } = loadEngines(pricingConfig)
  const [l] = toEngineLines({ ...f, lines: [line] })
  const unit = v => ({ 'm²':'m2', sqm:'m2', lm:'m', panes:'count', pane:'count' })[v] || v
  if (l && line.unit && unit(line.unit) !== unit(pricing.SERVICES[l.svc]?.unit)) return null
  return l ? pricing.lineTotal(l) * pricing.accessPremiumMult({ access: f.access }) : null
}

/** Planning-prior parameters from the business's configured productivity rates. */
export function priorParams(pricingConfig) {
  const { cost } = loadEngines(pricingConfig)
  const svc = cost.chemicalConfig().svcCost
  const rates = {}
  for (const [ai, e] of Object.entries(ENGINE_SVC)) if (svc[e]?.m2ph > 0) rates[ai] = svc[e].m2ph
  return { rates, setupMin: Number(cost.COST_INPUTS.setupMin) || 25, baseCrew: Number(cost.COST_INPUTS.crew) || 2 }
}
