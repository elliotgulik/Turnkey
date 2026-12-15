// Deterministic quote, cost and margin calculations. No language model is
// involved in any figure produced here.
//
// Conventions
// - All money is NZD. Internal maths is ex-GST; GST is added at the end.
// - Margin = (price ex GST - cost) / price ex GST.
// - Minimum selling price = estimated total job cost / (1 - target margin).
// - "Contribution margin" uses direct job costs only. "Operating margin"
//   also includes the allocated share of monthly overheads.

export const GST_RATE = 0.15

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100
const ceil2 = (n) => Math.ceil(round2(n * 100) - 1e-9) / 100
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d)

// Mirrors the defaults in cost-engine.js so the backend and the Pricing tab agree.
export const DEFAULT_COSTS = Object.freeze({
  wage: 32,                     // $/h per employee
  employmentOnCostPct: 0.08,    // KiwiSaver, ACC levies, holiday pay accrual
  ownerReplacementWage: 35,     // $/h, what it would cost to replace an owner on the tools
  fuelPerKm: 0.28,
  avgKm: 14,
  travelMinutes: 30,            // round trip, paid time
  equipmentPerJob: 8,
  consumablesPerJob: 5,
  chemicalPerService: {},       // { house_wash: 12, roof_treatment: 35, ... } ex GST
  subcontractors: 0,
  otherDirect: 0,
  overheadsMonthly: 0,
  jobsPerMonth: 40,
  targetMargin: 0.40, // Nova's floor (15 Dec 2026); quotes get MARGIN_LEEWAY below it before review
  packageDiscounts: { 2: 0.10, 3: 0.15 }, // Nova offers: 10% off 2 services, 15% off 3+
})

export function resolveCostSettings(pricingConfig = {}, overrides = {}) {
  const ci = pricingConfig.costInputs || {}
  const overheads = pricingConfig.overheads || {}
  // pricing_config.overheads stores plain monthly numbers (see savePricingConfig in index.html).
  const overheadsMonthly = Object.values(overheads).reduce((s, o) => s + num(typeof o === 'object' ? o?.perMonth : o), 0)
  const ai = pricingConfig.aiCosts || {}
  return {
    ...DEFAULT_COSTS,
    wage: num(ci.wage, DEFAULT_COSTS.wage),
    fuelPerKm: num(ci.fuelPerKm, DEFAULT_COSTS.fuelPerKm),
    avgKm: num(ci.avgKm, DEFAULT_COSTS.avgKm),
    equipmentPerJob: num(ci.equipmentPerJob, DEFAULT_COSTS.equipmentPerJob),
    consumablesPerJob: num(ci.consumablesPerJob, DEFAULT_COSTS.consumablesPerJob),
    jobsPerMonth: Math.max(1, num(ci.jobsPerMonth, DEFAULT_COSTS.jobsPerMonth)),
    targetMargin: num(ci.targetMargin, DEFAULT_COSTS.targetMargin),
    overheadsMonthly: num(ai.overheadsMonthly, overheadsMonthly),
    employmentOnCostPct: num(ai.employmentOnCostPct, DEFAULT_COSTS.employmentOnCostPct),
    ownerReplacementWage: num(ai.ownerReplacementWage, DEFAULT_COSTS.ownerReplacementWage),
    travelMinutes: num(ai.travelMinutes, DEFAULT_COSTS.travelMinutes),
    chemicalPerService: { ...(ai.chemicalPerService || {}) },
    packageDiscounts: ai.packageDiscounts || DEFAULT_COSTS.packageDiscounts,
    ...overrides,
  }
}

/** Leeway under the target margin before a quote is flagged for review. */
export const MARGIN_LEEWAY = 0.05

/** True when an operating margin sits further below the target than the leeway allows. */
export function belowMarginFloor(operatingMargin, targetMargin, leeway = MARGIN_LEEWAY) {
  if (!Number.isFinite(operatingMargin) || !Number.isFinite(targetMargin)) return false
  return operatingMargin < targetMargin - leeway - 1e-9
}

export function minimumPrice(totalCost, targetMargin) {
  if (!(targetMargin >= 0 && targetMargin < 1)) throw new RangeError('Target margin must be between 0 and 1')
  return ceil2(totalCost / (1 - targetMargin))
}

export function marginOf(priceExGst, cost) {
  return priceExGst > 0 ? (priceExGst - cost) / priceExGst : null
}

/**
 * Estimate the cost of delivering a job.
 * @param {object} p
 * @param {Array<{service:string}>} p.lines
 * @param {number} p.labourMinutes  total person-minutes on site (from the duration model)
 * @param {number} p.crew           people on site
 * @param {number} [p.ownerCrew]    how many of the crew are owners (costed at replacement wage)
 * @param {number} [p.travelKm]
 */
export function estimateJobCost(p, settings) {
  const s = settings
  const crew = Math.max(1, Math.round(num(p.crew, 1)))
  const ownerCrew = Math.min(crew, Math.max(0, Math.round(num(p.ownerCrew, 0))))
  const employees = crew - ownerCrew
  const labourHours = Math.max(0, num(p.labourMinutes)) / 60
  const travelHours = (num(p.travelMinutes, s.travelMinutes) / 60) * crew
  const paidHours = labourHours + travelHours
  const perPersonHours = paidHours / crew
  const employeeWages = perPersonHours * employees * s.wage
  const employmentCosts = employeeWages * s.employmentOnCostPct
  const ownerLabour = perPersonHours * ownerCrew * s.ownerReplacementWage
  const km = num(p.travelKm, s.avgKm)
  const fuel = km * s.fuelPerKm
  // Prefer cost-engine.js's per-chemical litres x price for the actual lines.
  const chemicals = Number.isFinite(p.chemicals) ? p.chemicals : (p.lines || []).reduce((t, l) => t + num(s.chemicalPerService?.[l.service]), 0)
  const direct = {
    employeeWages: round2(employeeWages),
    employmentCosts: round2(employmentCosts),
    ownerLabour: round2(ownerLabour),
    chemicals: round2(chemicals),
    fuel: round2(fuel),
    equipmentWear: round2(s.equipmentPerJob),
    consumables: round2(s.consumablesPerJob),
    subcontractors: round2(num(p.subcontractors, s.subcontractors)),
    other: round2(num(p.otherDirect, s.otherDirect)),
  }
  const directTotal = round2(Object.values(direct).reduce((a, b) => a + b, 0))
  const allocatedOverheads = round2(s.overheadsMonthly / s.jobsPerMonth)
  const missing = []
  if (!Number.isFinite(p.chemicals) && !Object.keys(s.chemicalPerService || {}).length) missing.push('chemical cost per service not configured')
  for (const c of p.unsetChemicals || []) missing.push(`chemical price not set: ${c}`)
  if (!s.overheadsMonthly) missing.push('monthly overheads not configured (operating margin equals contribution margin)')
  return {
    direct, directTotal, allocatedOverheads,
    totalCost: round2(directTotal + allocatedOverheads),
    paidHours: round2(paidHours), crew, ownerCrew,
    assumptions: missing,
  }
}

function packageDiscountRate(serviceCount, table) {
  let rate = 0
  for (const [n, r] of Object.entries(table || {})) if (serviceCount >= Number(n)) rate = Math.max(rate, num(r))
  return rate
}

/**
 * Build a full quote recommendation.
 * @param {object} p
 * @param {Array<{service:string,label?:string,historicalExGst?:number|null,quantity?:number,unit?:string}>} p.lines
 * @param {object} p.cost  output of estimateJobCost
 * @param {number} p.targetMargin
 * @param {object} [p.historical]  { lowExGst, highExGst, confidence }
 * @param {boolean} [p.applyPackageDiscount=true]
 */
export function buildQuote(p, settings) {
  const target = num(p.targetMargin, settings.targetMargin)
  const lines = (p.lines || []).map((l) => ({ ...l, historicalExGst: l.historicalExGst == null ? null : round2(num(l.historicalExGst)) }))
  const distinctServices = new Set(lines.map((l) => l.service)).size
  const minimumExGst = minimumPrice(p.cost.totalCost, target)
  const contributionMinimumExGst = minimumPrice(p.cost.directTotal, target)
  const reasons = []
  const flags = []

  const historicalSubtotal = lines.every((l) => l.historicalExGst != null)
    ? round2(lines.reduce((t, l) => t + l.historicalExGst, 0)) : null
  const discountRate = p.applyPackageDiscount === false ? 0 : packageDiscountRate(distinctServices, settings.packageDiscounts)

  let subtotal, discount, recommended
  if (historicalSubtotal != null) {
    subtotal = historicalSubtotal
    discount = round2(subtotal * discountRate)
    recommended = subtotal - discount
    reasons.push(`Line prices follow Nova's historical pricing for comparable jobs (subtotal $${subtotal.toFixed(2)} ex GST).`)
    if (discount > 0) reasons.push(`Package discount of ${Math.round(discountRate * 100)}% for ${distinctServices} services.`)
  } else {
    subtotal = minimumExGst
    discount = 0
    recommended = minimumExGst
    flags.push('no_historical_price')
    reasons.push('Not enough comparable history for every line: price is cost-based at the target margin.')
  }
  if (recommended < minimumExGst) {
    flags.push('historical_below_minimum')
    reasons.push(`Historical pricing ($${round2(recommended).toFixed(2)}) is below the ${Math.round(target * 100)}% margin minimum; raised to the minimum.`)
    recommended = minimumExGst
  }
  // Customer-facing figures round to whole dollars, never below the minimum.
  recommended = Math.ceil(recommended - 1e-9)
  const gst = round2(recommended * GST_RATE)
  const profit = round2(recommended - p.cost.totalCost)
  const contribution = round2(recommended - p.cost.directTotal)
  const lowEx = Math.max(minimumExGst, num(p.historical?.lowExGst, minimumExGst))
  const highEx = Math.max(lowEx, num(p.historical?.highExGst, recommended), recommended)

  return {
    lines,
    subtotalExGst: round2(subtotal),
    packageDiscountExGst: discount,
    packageDiscountRate: discountRate,
    recommendedExGst: recommended,
    gst,
    customerTotalInclGst: round2(recommended + gst),
    minimumExGst,
    minimumInclGst: round2(minimumExGst * (1 + GST_RATE)),
    contributionMinimumExGst,
    suggestedRangeExGst: [Math.ceil(lowEx), Math.ceil(highEx)],
    estimatedCost: p.cost.totalCost,
    estimatedProfit: profit,
    operatingMargin: Math.round(marginOf(recommended, p.cost.totalCost) * 1000) / 1000,
    contributionMargin: Math.round(marginOf(recommended, p.cost.directTotal) * 1000) / 1000,
    targetMargin: target,
    flags,
    reasons,
    costAssumptions: p.cost.assumptions,
  }
}

/**
 * Validate a manually edited final price. Returns what must happen next;
 * it never silently accepts a price below the floor.
 */
export function checkManualPrice({ finalExGst, minimumExGst, recommendedExGst }) {
  const finalN = num(finalExGst)
  const belowMinimum = finalN < minimumExGst - 0.005
  const deviation = recommendedExGst > 0 ? (finalN - recommendedExGst) / recommendedExGst : 0
  return {
    belowMinimum,
    requiresApproval: belowMinimum,
    deviationPct: round2(deviation * 100),
    askReason: Math.abs(deviation) >= 0.05,
  }
}
