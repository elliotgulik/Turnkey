// Canonical Nova Exterior service categories and a deterministic normaliser
// for free-text ServiceM8 line items. Anything the rules can't place with
// confidence is returned as 'unknown' and flagged for human review: never guessed.

export const SERVICES = Object.freeze({
  house_wash: { label: 'House washing', unit: 'm' }, // building perimeter, as in cost-engine.js,
  roof_treatment: { label: 'Roof treatment', unit: 'm2' },
  driveway: { label: 'Driveway & path cleaning', unit: 'm2' },
  deck: { label: 'Deck cleaning', unit: 'm2' },
  fence: { label: 'Fence cleaning', unit: 'm' },
  gutter: { label: 'Gutter clearing', unit: 'm' },
  windows: { label: 'Exterior window cleaning', unit: 'count' },
  commercial: { label: 'Commercial exterior cleaning', unit: 'm2' },
  spider: { label: 'Spider treatment', unit: 'count' },
  solar: { label: 'Solar panel cleaning', unit: 'count' },
  other: { label: 'Other / extras', unit: 'count' },
})

// Order matters: more specific patterns first.
const RULES = [
  ['roof_treatment', /\broof\b|moss|lichen/i],
  ['gutter', /gutter|downpipe/i],
  ['windows', /window|glass|louvre|louvertech/i],
  ['solar', /solar/i],
  ['spider', /spider|insect|bug/i],
  ['deck', /\bdeck/i],
  ['fence', /fence|fencing|retaining wall/i],
  ['driveway', /driveway|drive way|path|paving|pavers|concrete|patio|carport|courtyard|steps/i],
  ['commercial', /commercial|car ?park|shop ?front|warehouse|school|body corp/i],
  ['house_wash', /house ?(wash|clean)|soft ?wash|housewash|exterior wash|garage wash|cladding|weatherboard/i],
]

export function classifyLine(text) {
  const s = String(text || '').trim()
  if (!s) return { service: 'unknown', confidence: 0, needsReview: true }
  const hits = RULES.filter(([, re]) => re.test(s)).map(([k]) => k)
  if (hits.length === 0) return { service: 'other', confidence: 0.3, needsReview: true }
  // "Softwash" alone is the house; "Deck softwash" is the deck. The first rule wins.
  return { service: hits[0], confidence: hits.length === 1 ? 0.95 : 0.7, needsReview: hits.length > 1 }
}

export function isKnownService(s) {
  return Object.prototype.hasOwnProperty.call(SERVICES, s)
}
