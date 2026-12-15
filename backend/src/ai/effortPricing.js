// Effort-based pricing: what a job should cost from its measured size and the
// work it takes, kept close to Nova's actual market prices.
//
//   line price (incl. GST) = setup + rate × quantity × storeyFactor^(storeys − 1)
//
// Each service has a fixed setup component (getting set up, moving around the
// property) and a per-unit rate for the effort that scales with size. The
// defaults were fitted on 15 Dec 2026 to 167 past ServiceM8 jobs whose buildings
// were measured from their map pins, plus the owner's corrections of five dry-run
// quotes (see docs/duet-ai/EFFORT_RATES.md) and can be overridden
// per business in businesses.pricing_config.duet_effort_rates:
//   { house_wash: { setup: 150, rate: 3.5, storeyFactor: 1.7 }, ... }
//
// Area services (driveway, deck, fence, patio) price per m² / m with no storey
// factor: the business's own rate card already matched the owner's figures.
// This model never uses historical medians: a bigger house costs more.

export const DEFAULT_EFFORT_RATES = Object.freeze({
  house_wash: { unit: 'm', setup: 330, rate: 1.9, storeyFactor: 1.9, min: 350 },
  roof_treatment: { unit: 'm2', setup: 190, rate: 0.5, storeyFactor: 1.0, min: 250 },
  // countAsM: a customer-reported window count is priced as that many metres of wall each
  // (ServiceM8 history: ~58 m of wall for a typical 14-window home).
  windows: { unit: 'm', setup: 130, rate: 1.2, storeyFactor: 1.3, min: 140, countAsM: 4 },
  gutter: { unit: 'm', setup: 100, rate: 1.0, storeyFactor: 1.2, min: 130 },
  spider: { unit: 'm', setup: 90, rate: 0.8, storeyFactor: 1.2, min: 120 },
  driveway: { unit: 'm2', setup: 0, rate: 4, storeyFactor: 1.0, min: 150 },
  patio: { unit: 'm2', setup: 0, rate: 6, storeyFactor: 1.0, min: 150 },
  deck: { unit: 'm2', setup: 0, rate: 6, storeyFactor: 1.0, min: 150 },
  fence: { unit: 'm', setup: 0, rate: 4, storeyFactor: 1.0, min: 150 },
})

const PACKAGE_DISCOUNT = [[3, 0.15], [2, 0.10]]
const CALLOUT_MIN_INCL_GST = 120

export function effortRates(pricingConfig) {
  const o = pricingConfig?.duet_effort_rates
  if (!o || typeof o !== 'object') return DEFAULT_EFFORT_RATES
  const out = { ...DEFAULT_EFFORT_RATES }
  for (const [s, v] of Object.entries(o)) if (DEFAULT_EFFORT_RATES[s] && v && typeof v === 'object') out[s] = { ...DEFAULT_EFFORT_RATES[s], ...Object.fromEntries(Object.entries(v).filter(([, x]) => Number.isFinite(Number(x))).map(([k, x]) => [k, Number(x)])) }
  return out
}

/** Price one measured line, incl. GST, or null when the service has no effort rate. */
export function effortLine(rates, { service, quantity, unit, sides = 1, access = 'standard', storeys = 1 }) {
  const r = rates[service]
  if (r && unit === 'count' && r.countAsM > 0 && quantity > 0) { quantity = Math.round(quantity * r.countAsM * 10) / 10; unit = r.unit }
  if (!r || !(quantity > 0) || (unit && unit !== r.unit)) return null
  const sf = r.storeyFactor ** Math.max(0, (Number(storeys) || 1) - 1)
  const faces = service === 'fence' && Number(sides) === 2 ? 2 : 1
  const accessMult = ['hard', 'difficult', 'steep'].includes(access) ? 1.15 : 1
  const raw = (r.setup + r.rate * quantity * sf * faces) * accessMult
  const priceInclGst = Math.round(Math.max(r.min, raw))
  return { priceInclGst, basis: `$${r.setup} setup + $${r.rate}/${r.unit} × ${quantity} ${r.unit}${sf !== 1 ? ` × ${sf.toFixed(2)} (${storeys} storeys)` : ''}${faces > 1 ? ` × ${faces} fence faces` : ''}${accessMult !== 1 ? ` × ${accessMult} access` : ''}${raw < r.min ? `, minimum $${r.min}` : ''}` }
}

/**
 * Price a job from measured lines. Returns the line prices, the package
 * discount Nova offers for multi-service jobs, and the customer total.
 */
export function effortQuote(rates, { lines, storeys = 1, access = 'standard', applyPackageDiscount = true, priceLine = null }) {
  const priced = []
  const unpriced = []
  for (const l of lines) {
    const e = priceLine ? priceLine(l) : effortLine(rates, { ...l, storeys, access })
    if (e) priced.push({ ...l, listInclGst: e.priceInclGst, basis: e.basis })
    else unpriced.push(l.service)
  }
  const distinct = new Set(priced.map((l) => l.service)).size
  const discountRate = applyPackageDiscount ? (PACKAGE_DISCOUNT.find(([n]) => distinct >= n)?.[1] ?? 0) : 0
  const listTotal = priced.reduce((t, l) => t + l.listInclGst, 0)
  const customerTotal = Math.max(priced.length ? CALLOUT_MIN_INCL_GST : 0, Math.ceil(listTotal * (1 - discountRate) - 1e-9))
  // Lines are their share of the discounted total, so they always add up to it.
  const out = priced.map((l) => ({ ...l, priceInclGst: Math.round(l.listInclGst * (1 - discountRate)) }))
  const diff = customerTotal - out.reduce((t, l) => t + l.priceInclGst, 0)
  if (out.length) out[out.length - 1].priceInclGst += diff
  const exGst = Math.round((customerTotal / 1.15) * 100) / 100
  return { lines: out, unpriced, packageDiscountRate: discountRate, listTotalInclGst: listTotal, customerTotalInclGst: customerTotal, recommendedExGst: exGst, gst: Math.round((customerTotal - exGst) * 100) / 100 }
}
