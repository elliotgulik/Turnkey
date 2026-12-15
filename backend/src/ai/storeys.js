// Storey assessment for quoting and crew planning. A single whole-house number
// is not enough for split-level houses and sloping sites, so this records what
// is visible on each elevation, the maximum exposed levels, which sides were
// never seen, and where every piece of evidence came from.
//
// Evidence hierarchy (strongest first):
//   1. staff_verified   a person checked this exact property (crew close-out, owner correction)
//   2. structured       reliable property records (OSM building:levels is the only one with any coverage; LiDAR height is a bound, not a count)
//   3. imagery          two or more DISTINCT ground-level views (different panoramas), read for window rows and floor divisions
//   4. customer         the customer's answer and photos (customer_reported)
// Unknown stays unknown. Nothing here defaults to single-storey.

export const SIDES = Object.freeze(['front', 'rear', 'left', 'right'])
export const CLASSIFICATIONS = Object.freeze(['single_storey', 'two_storey', 'three_plus', 'split_level', 'unknown'])
export const STOREY_QUESTION = 'Is your house one or two storeys on every side, or does it have a lower level at the back? A photo of the rear and any elevated sides will help us quote accurately.'
export const STOREY_PIPELINE_VERSION = 'storeys-v1'
// Pricing-engine services whose price, equipment or crew depend on exposed levels.
const STOREY_SENSITIVE = Object.freeze(['house_wash', 'windows', 'gutter', 'spider'])

const SOURCE_RANK = { staff_verified: 4, structured: 3, imagery: 2, customer: 1 }

/** Approximate cleaning-height range (m) for a level count: ground floor ~3 m, each extra level ~2.8 m. */
export function cleaningHeightRange(levels) {
  if (!(levels >= 1)) return null
  return { lowM: Math.round((2.6 + (levels - 1) * 2.6) * 10) / 10, highM: Math.round((3.4 + (levels - 1) * 3.0) * 10) / 10 }
}

/**
 * Combine evidence into the per-elevation storey model.
 * @param {Array<{side?:string, levels?:number|null, source:'staff_verified'|'structured'|'imagery'|'customer', provider?:string, date?:string|null, confidence?:number, uncertainty?:string, garageUnder?:boolean, exposedBasement?:boolean, slope?:'flat'|'gentle'|'steep'|null, panoId?:string, note?:string}>} evidence
 */
export function assembleStoreys(evidence = []) {
  const bySide = Object.fromEntries(SIDES.map((s) => [s, null]))
  const whole = []
  for (const e of evidence) {
    if (!e || !SOURCE_RANK[e.source]) continue
    if (e.side && SIDES.includes(e.side)) {
      const cur = bySide[e.side]
      // stronger source wins; same source: newer date, then higher confidence
      if (!cur || SOURCE_RANK[e.source] > SOURCE_RANK[cur.source] || (SOURCE_RANK[e.source] === SOURCE_RANK[cur.source] && ((e.date || '') > (cur.date || '') || ((e.date || '') === (cur.date || '') && (e.confidence || 0) > (cur.confidence || 0))))) bySide[e.side] = e
    } else whole.push(e)
  }
  const seen = SIDES.filter((s) => bySide[s] && bySide[s].levels != null)
  const unseenSides = SIDES.filter((s) => !seen.includes(s))
  const levelsSeen = seen.map((s) => bySide[s].levels)
  const strongestWhole = whole.filter((e) => e.levels != null).sort((a, b) => SOURCE_RANK[b.source] - SOURCE_RANK[a.source] || (b.confidence || 0) - (a.confidence || 0))[0] || null
  let classification = 'unknown', maxExposed = null, basis = null
  if (levelsSeen.length) {
    maxExposed = Math.max(...levelsSeen)
    const min = Math.min(...levelsSeen)
    const anyBasement = seen.some((s) => bySide[s].exposedBasement || bySide[s].garageUnder)
    if (maxExposed !== min || anyBasement) classification = 'split_level'
    else classification = maxExposed === 1 ? 'single_storey' : maxExposed === 2 ? 'two_storey' : 'three_plus'
    basis = 'elevations'
    // a weaker per-side read never overrides a staff-verified whole-house fact
    if (strongestWhole?.source === 'staff_verified' && !seen.some((s) => bySide[s].source === 'staff_verified')) { classification = strongestWhole.classification || classification; maxExposed = Math.max(maxExposed, strongestWhole.levels); basis = 'staff_verified_whole' }
  } else if (strongestWhole) {
    classification = strongestWhole.classification || (strongestWhole.levels === 1 ? 'single_storey' : strongestWhole.levels === 2 ? 'two_storey' : strongestWhole.levels >= 3 ? 'three_plus' : 'unknown')
    maxExposed = strongestWhole.levels
    basis = strongestWhole.source
  }
  const difficultAccess = []
  for (const s of seen) { const e = bySide[s]; if (e.levels >= 2 && (e.slope === 'steep' || e.exposedBasement)) difficultAccess.push({ side: s, why: e.exposedBasement ? 'exposed lower level' : 'two or more levels on a steep slope' }); else if (e.levels >= 3) difficultAccess.push({ side: s, why: 'three or more exposed levels' }) }
  const sources = [...new Set(evidence.filter((e) => e && SOURCE_RANK[e.source]).map((e) => e.source))]
  // Uncertainty: unseen sides on anything not staff-verified; the rear is never assumed to match the front.
  const verified = basis === 'staff_verified_whole' || (basis === 'staff_verified' && strongestWhole?.source === 'staff_verified') ||
    (seen.length === SIDES.length && seen.every(s => bySide[s].source === 'staff_verified'))
  const uncertainty = classification === 'unknown' ? 'no evidence' : verified ? 'staff verified' : unseenSides.length ? `${unseenSides.join(', ')} not seen; the rear may have a lower level` : 'all sides seen in imagery or reported by the customer'
  return {
    classification, maxExposedLevels: maxExposed, cleaningHeightRange: cleaningHeightRange(maxExposed),
    elevations: Object.fromEntries(SIDES.map((s) => [s, bySide[s] ? { levels: bySide[s].levels, source: bySide[s].source, provider: bySide[s].provider || null, date: bySide[s].date || null, confidence: bySide[s].confidence ?? null, garageUnder: !!bySide[s].garageUnder, exposedBasement: !!bySide[s].exposedBasement, slope: bySide[s].slope || null, panoId: bySide[s].panoId || null } : null])),
    unseenSides, difficultAccess, sources, verified, uncertainty, basis,
    evidence: evidence.filter((e) => e && SOURCE_RANK[e.source]).map((e) => ({ source: e.source, provider: e.provider || null, side: e.side || null, levels: e.levels ?? null, date: e.date || null, confidence: e.confidence ?? null, note: e.note || null })),
  }
}

/** Does storey uncertainty matter for these services under the business's pricing rules? */
export function storeysMaterial(requested = []) {
  return requested.some((s) => STOREY_SENSITIVE.includes(s))
}

/**
 * Price impact of being wrong by one level, from the live pricing engine when
 * the caller passes one (configuredEstimate), else the rule list above. Returns
 * { material, pct } where pct is the change in the house-wash line between one
 * and two storeys.
 */
export function storeyPriceImpact({ requested = [], lines = [], pricingConfig = null, estimate = null, maxAutoUncertaintyPct = 15 } = {}) {
  if (!storeysMaterial(requested)) return { material: false, pct: 0, why: 'no storey-sensitive service requested' }
  if (estimate && pricingConfig && lines.length) {
    try {
      const one = estimate(pricingConfig, { lines, storeys: 1 }).rateCardInclGst
      const two = estimate(pricingConfig, { lines, storeys: 2 }).rateCardInclGst
      const pct = one > 0 ? Math.round(((two - one) / one) * 1000) / 10 : 0
      return { material: pct > maxAutoUncertaintyPct, pct, why: `one vs two storeys changes the rate-card price by ${pct}%` }
    } catch { /* fall through to the rule */ }
  }
  return { material: true, pct: null, why: 'house wash, windows, gutters and spider treatment are priced and crewed by exposed levels' }
}

/** Decide what to do when storeys are not settled. Never a silent default. */
export function storeyDecision({ storeys, requested, rounds = 0, maxRounds = 2 }) {
  if (storeys.verified || (storeys.classification !== 'unknown' && !storeys.unseenSides.length)) return { action: 'proceed', question: null }
  if (!storeysMaterial(requested)) return { action: 'proceed', question: null, note: 'storeys do not affect the requested services' }
  if (storeys.classification !== 'unknown' && storeys.unseenSides.length && storeys.sources.includes('imagery')) {
    // Front seen but the rear unknown: ask once about the back before a firm price.
    return rounds < maxRounds ? { action: 'ask', question: STOREY_QUESTION, why: `${storeys.unseenSides.join(', ')} not visible` } : { action: 'review', why: 'rear elevation never confirmed' }
  }
  return rounds < maxRounds ? { action: 'ask', question: STOREY_QUESTION, why: 'no reliable storey evidence' } : { action: 'review', why: 'storeys unknown after asking' }
}

/** Parse a customer's free-text answer into per-side evidence (customer_reported). Conservative: unknown stays unknown. */
export function evidenceFromCustomerAnswer(text) {
  const t = String(text || '').toLowerCase()
  if (!t.trim()) return []
  const out = []
  const two = /\b(two|2|double)[\s-]*(storey|story|level|floor)/.test(t) || /\bupstairs\b/.test(t)
  const one = /\b(one|1|single)[\s-]*(storey|story|level|floor)\b/.test(t) && !two
  const lowerBack = /(lower|basement|garage)[^.]{0,40}\b(back|rear|behind|under)/.test(t) || /\b(back|rear)[^.]{0,30}\b(lower level|basement|two|2)/.test(t) || /split[\s-]*level/.test(t)
  if (lowerBack) { out.push({ side: 'front', levels: two ? 2 : 1, source: 'customer', provider: 'customer_answer', confidence: 0.6, note: text }); out.push({ side: 'rear', levels: two ? 3 : 2, source: 'customer', provider: 'customer_answer', confidence: 0.6, exposedBasement: true, note: text }); return out }
  if (two) for (const s of SIDES) out.push({ side: s, levels: 2, source: 'customer', provider: 'customer_answer', confidence: 0.6, note: text })
  else if (one) for (const s of SIDES) out.push({ side: s, levels: 1, source: 'customer', provider: 'customer_answer', confidence: 0.6, note: text })
  return out
}

/** Evidence from the existing assessor attributes (OSM levels, LiDAR height bands, staff answers). */
export function evidenceFromAttributes(attributes = {}, answers = {}) {
  const out = []
  const st = attributes.storeys
  if (st?.value != null) {
    if (st.source === 'osm_overpass') out.push({ levels: st.value, source: 'structured', provider: 'osm_building_levels', confidence: 0.7, note: 'OpenStreetMap building:levels; contributor-mapped, whole building' })
    else if (st.source === 'linz_lidar') out.push({ levels: st.value, source: 'structured', provider: 'linz_lidar_height', confidence: st.uncertainty?.low === st.uncertainty?.high ? 0.6 : 0.4, note: 'Height band only; not a floor count' })
    else if (st.source === 'google_earth_visual' || st.status === 'measured') out.push({ levels: st.value, source: answers.storeys_source === 'visual_check' && answers.verified_by ? 'staff_verified' : 'imagery', provider: st.source, confidence: 0.75, note: 'single oblique aerial read' })
    else if (st.status === 'customer_reported') out.push(...evidenceFromCustomerAnswer(String(st.evidence?.answer ?? st.value)))
  }
  if (attributes.split_level_possible?.value) out.push({ source: 'structured', provider: 'linz_lidar_height', levels: null, note: 'large height variation across the footprint' })
  return out
}

/**
 * Google Street View Static API provider. Needs GOOGLE_MAPS_SERVER_KEY (a
 * server key with Street View Static API enabled; the frontend Maps key is not
 * used here). Returns distinct panoramas around the property so two crops of
 * the same panorama are never counted as independent evidence.
 */
export function createStreetViewProvider({ key = process.env.GOOGLE_MAPS_SERVER_KEY || null, fetchImpl = globalThis.fetch, minSeparationM = 8 } = {}) {
  const configured = () => !!key
  async function metadata(lat, lng, radius = 40) {
    const r = await fetchImpl(`https://maps.googleapis.com/maps/api/streetview/metadata?location=${lat},${lng}&radius=${radius}&source=outdoor&key=${encodeURIComponent(key)}`)
    const j = await r.json()
    return j.status === 'OK' ? { panoId: j.pano_id, date: j.date || null, lat: j.location?.lat, lng: j.location?.lng } : null
  }
  function distanceM(a, b) { const R = 6371000, rad = Math.PI / 180; const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad; const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)) }
  function headingTo(from, to) { const rad = Math.PI / 180; const y = Math.sin((to.lng - from.lng) * rad) * Math.cos(to.lat * rad); const x = Math.cos(from.lat * rad) * Math.sin(to.lat * rad) - Math.sin(from.lat * rad) * Math.cos(to.lat * rad) * Math.cos((to.lng - from.lng) * rad); return (Math.atan2(y, x) / rad + 360) % 360 }
  /** Distinct outdoor panoramas within ~60 m of the property: probe around it, dedupe by pano id and distance. */
  async function distinctViews(lat, lng) {
    if (!configured()) return { available: false, reason: 'GOOGLE_MAPS_SERVER_KEY not set', views: [] }
    const dLat = 0.00036, dLng = 0.00045 // ~40 m
    const probes = [[0, 0], [dLat, 0], [-dLat, 0], [0, dLng], [0, -dLng], [dLat, dLng], [-dLat, -dLng]]
    const found = []
    for (const [a, b] of probes) {
      const m = await metadata(lat + a, lng + b).catch(() => null)
      if (!m || found.some((f) => f.panoId === m.panoId || distanceM(f, m) < minSeparationM)) continue
      if (distanceM(m, { lat, lng }) > 70) continue
      found.push(m)
      if (found.length >= 3) break
    }
    const views = found.map((m) => ({ panoId: m.panoId, date: m.date, lat: m.lat, lng: m.lng, distanceM: Math.round(distanceM(m, { lat, lng })), heading: Math.round(headingTo(m, { lat, lng })), url: `https://maps.googleapis.com/maps/api/streetview?size=640x480&pano=${encodeURIComponent(m.panoId)}&heading=${Math.round(headingTo(m, { lat, lng }))}&pitch=5&fov=80&key=${encodeURIComponent(key)}` }))
    return { available: true, views }
  }
  async function image(view) {
    const r = await fetchImpl(view.url)
    if (!r.ok) throw Object.assign(new Error(`Street View image ${r.status}`), { code: 'STREETVIEW_' + r.status })
    return { buffer: Buffer.from(await r.arrayBuffer()), mediaType: r.headers.get('content-type') || 'image/jpeg' }
  }
  return { configured, distinctViews, image }
}

/** Map a view heading (camera -> house) onto which side of the house faces the camera, given the front faces the road at frontHeading. */
export function sideFacingCamera(viewHeading, frontHeading) {
  if (frontHeading == null) return 'front'
  const rel = ((viewHeading - frontHeading) % 360 + 540) % 360 - 180 // -180..180
  if (Math.abs(rel) <= 45) return 'front'
  if (Math.abs(rel) >= 135) return 'rear'
  return rel > 0 ? 'left' : 'right'
}

/**
 * Orchestrates one storey assessment. Every retrieval is optional and reported
 * as such: no provider is ever claimed to have run when it did not.
 */
export function createStoreyAssessor({ streetView = null, vision = null, now = () => Date.now(), limit = (fn) => fn() } = {}) {
  async function assess({ lat, lng, attributes = {}, answers = {}, customerAnswer = null, verified = [], frontHeading = null, requested = [] }) {
    const evidence = [...verified.map((v) => ({ ...v, source: 'staff_verified' })), ...evidenceFromAttributes(attributes, answers), ...evidenceFromCustomerAnswer(customerAnswer)]
    const providers = { streetView: { ran: false, reason: null, views: 0 }, vision: { ran: false, reads: 0 } }
    if (lat != null && lng != null && streetView?.configured?.() && vision?.describeElevation) {
      try {
        const r = await limit(() => streetView.distinctViews(lat, lng))
        providers.streetView = { ran: r.available, reason: r.reason || null, views: r.views.length, dates: r.views.map((v) => v.date) }
        for (const v of r.views) {
          const img = await limit(() => streetView.image(v))
          const read = await vision.describeElevation({ image: img, heading: v.heading, distanceM: v.distanceM, date: v.date })
          providers.vision.ran = true; providers.vision.reads++
          if (read?.houseVisible === false || read?.levelsVisible == null) continue
          evidence.push({ side: sideFacingCamera(v.heading, frontHeading), levels: read.levelsVisible, source: 'imagery', provider: 'google_street_view', date: v.date, confidence: read.confidence ?? 0.5, garageUnder: !!read.garageUnder, exposedBasement: !!read.exposedBasement, slope: read.slope || null, panoId: v.panoId, note: read.note || null })
        }
      } catch (e) { providers.streetView = { ran: false, reason: e.code || e.message, views: 0 } }
    } else providers.streetView.reason = !streetView?.configured?.() ? 'GOOGLE_MAPS_SERVER_KEY not set' : !vision?.describeElevation ? 'vision not configured' : 'no coordinates'
    const storeys = assembleStoreys(evidence)
    return { ...storeys, providers, assessedAt: new Date(now()).toISOString(), pipelineVersion: STOREY_PIPELINE_VERSION, decision: storeyDecision({ storeys, requested }) }
  }
  return { assess }
}
