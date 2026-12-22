// Property assessment: turns an address plus what the customer has told us
// into per-attribute values with provenance, uncertainty and reliability.
//
// Sources, in order of trust
//   measured            LINZ building outline geometry (footprint, perimeter, building count)
//   measured            LINZ LiDAR DSM−DEM building height (→ storeys, roof pitch bounds)
//   inferred            aerial basemap read by Claude vision: roof material/complexity,
//                       driveway/deck/pool presence and rough size class, visible fences
//   customer_reported   answers and photos the customer supplied
//   unknown             everything else. Windows, wall condition, the hidden sides of a
//                       house and anything under tree cover stay unknown until a photo or
//                       answer establishes them. Nothing is guessed to fill a quote.
//
// Each attribute: {value, unit, status, source, capturedAt, uncertainty:{low,high,pct,reason}, evidence, reliableFor:[services], notReliableReason}


export const STOREY_HEIGHT_M = 2.9           // typical NZ floor-to-floor incl. roof allowance
export const WALL_HEIGHT_PER_STOREY_M = 2.7
export const DEFAULT_PITCH_DEG = { tile: 25, metal: 15, membrane: 3, unknown: 20 }

// Service-specific tolerances: how wrong a quantity may be before a quote is unreliable.
// house_wash and gutter raised 15 -> 25 by Elliot on 20 Dec 2026 after a 9-house hand-traced validation (p90 23.8%).
export const SERVICE_TOLERANCE_PCT = Object.freeze({ house_wash: 25, roof_treatment: 15, driveway: 20, deck: 25, fence: 20, gutter: 25, windows: 0, commercial: 10, spider: 25, solar: 25 })

import { createLimiter } from './concurrency.js'
import { assessmentPassViews } from './outlineProviders.js'
import { evidenceHash } from './propertyCache.js'
import { parseStreetOnly, typicalOnStreet, outerRing } from './linz.js'

// Nova works across Auckland: of several addresses with the same number and street, the likeliest is in Auckland,
// and of several there, the one nearest the city centre. Exported for tests.
const AUCKLAND = { lat: -36.8485, lng: 174.7633 }
export function likeliestAddress(candidates = []) {
  const inAuckland = candidates.filter((c) => /\bauckland\b/i.test(c.full || ''))
  const pool = inAuckland.length ? inAuckland : []
  if (!pool.length) return null
  const d = (c) => (c.lat == null || c.lng == null ? Infinity : (c.lat - AUCKLAND.lat) ** 2 + (c.lng - AUCKLAND.lng) ** 2)
  return [...pool].sort((a, b) => d(a) - d(b))[0]
}

const attr = (value, unit, status, source, extra = {}) => ({ value, unit, status, source, ...extra })
const settled = (r, fallback) => (r.status === 'fulfilled' ? r.value : fallback)

/**
 * @param {object} o
 * @param {object} o.linz         LINZ client (may be unconfigured)
 * @param {Array}  [o.outlines]   extra outline providers {name, buildingsNear(lat,lng,r)}; tried concurrently with LINZ, ranked after it
 * @param {object} [o.geocoder]   {geocode(address)} fallback when LINZ addresses are unavailable
 * @param {number} [o.concurrency] bound on simultaneous provider calls (default 4)
 */
export function createAssessor({ db = null, linz, vision = null, now = () => Date.now(), validation = null, outlines = [], geocoder = null, concurrency = 4 }) {
  const iso = () => new Date(now()).toISOString()
  const limit = createLimiter(concurrency)

  /**
   * @param {{businessId, journeyId?, customerId?, address, requested:string[], customerAnswers?:object, photos?:Array}} p
   */
  async function run(p) {
    const answers = p.customerAnswers || {}
    const attributes = {}
    const sources = new Set()
    const unknowns = []
    let lat = null, lng = null
    let propertyMatch = { ambiguous: false, confidence: 0 }

    // 1. Identify the property. LINZ addresses when configured; otherwise the
    //    lead's own map pin (no request) or the geocoder fallback.
    let addr = null, parcel = null, buildings = []
    const providersTried = []
    const linzOn = !!linz?.configured?.()
    if (!linzOn && !geocoder && !p.hint?.lat) {
      propertyMatch = { ambiguous: false, confidence: 0, reason: 'LINZ_API_KEY not configured: no outline data' }
    } else if (p.address) {
      // Elliot (20 Dec 2026): a street with no house number is quoted for a typical home on that street, with a
      // line asking the customer to confirm the address, rather than held to ask for the number.
      const streetOnly = linzOn && linz.findStreet && !/\d/.test(String(p.address).split(',')[0]) ? parseStreetOnly(p.address) : null
      let linzFound = streetOnly ? null : linzOn ? await limit(() => linz.findAddress(p.address)).catch((e) => ({ candidates: [], parsed: null, error: String(e?.message || e).slice(0, 200) })) : null
      if (streetOnly) {
        const st = await limit(() => linz.findStreet(p.address)).catch((e) => ({ candidates: [], error: String(e?.message || e).slice(0, 200) }))
        providersTried.push(st.error ? `linz_street:error (${st.error.slice(0, 120)})` : 'linz_street')
        const auck = st.candidates.filter((c) => /\bauckland\b/i.test(c.full || ''))
        const pick = typicalOnStreet(auck.length ? auck : st.candidates)
        if (pick) {
          addr = pick; lat = pick.lat; lng = pick.lng; sources.add('linz_addresses')
          const suburbs = [...new Set(st.candidates.map((c) => c.suburb).filter(Boolean))]
          propertyMatch = { ambiguous: false, confidence: 0.4, guessed: true, streetOnly: true, addressId: pick.addressId, full: pick.full, reason: `No house number given: priced on ${pick.full}, a typical home on ${streetOnly.road}${suburbs.length > 1 ? ` (the street is also in ${suburbs.filter((x) => x !== pick.suburb).join(', ')})` : ''}`, alternatives: [] }
        } else propertyMatch = { ambiguous: true, confidence: 0, reason: `No address found on ${streetOnly.road}${streetOnly.suburb ? `, ${streetOnly.suburb}` : ''}` }
      }
      // The geocoder only runs when LINZ is not the source: unset, or failing (a bad key, an outage). LINZ answers are authoritative when present.
      // ...or when LINZ answers but has no record of the address (new subdivisions, spelling), so a lead is not lost.
      const linzUsable = linzFound && !linzFound.error && linzFound.candidates.length > 0
      const geoFound = !linzUsable && !(streetOnly && lat != null) && geocoder && p.hint?.lat == null ? await limit(() => geocoder.geocode(p.address)).catch(() => []) : null
      if (linzFound?.error) { providersTried.push(`linz_addresses:error (${linzFound.error.slice(0, 120)})`); console.warn('[assess] LINZ address lookup failed:', linzFound.error); linzFound = null }
      if (linzFound) {
        providersTried.push('linz_addresses')
        const found = linzFound
        if (found.candidates.length === 1 && found.fuzzy) { addr = found.candidates[0]; propertyMatch = { ambiguous: false, confidence: 0.6, guessed: true, addressId: addr.addressId, full: addr.full, reason: `"${p.address}" is not in LINZ; the closest spelling is ${addr.full}` } }
        else if (found.candidates.length === 1) { addr = found.candidates[0]; propertyMatch = { ambiguous: false, confidence: 0.95, addressId: addr.addressId, full: addr.full } }
        else if (found.candidates.length > 1) {
          const units = found.candidates.filter((c) => c.unit)
          if (found.parsed?.unit) { addr = found.candidates.find((c) => String(c.unit).toLowerCase() === String(found.parsed.unit).toLowerCase()) || null }
          if (!addr) {
            if (units.length && !found.parsed?.unit) {
              unknowns.push({ attribute: 'unit', why: `${found.candidates.length} units at this address`, ask: 'question', question: 'Which unit or flat number is the property?' })
              propertyMatch = { ambiguous: false, confidence: 0.5, candidates: found.candidates.length }
            } else {
              // Elliot (18 Dec 2026): quote the likeliest match and ask the customer to confirm it, rather than stopping.
              addr = likeliestAddress(found.candidates)
              propertyMatch = addr
                ? { ambiguous: false, confidence: 0.6, guessed: true, addressId: addr.addressId, full: addr.full, reason: `${found.candidates.length} addresses match; picked the likeliest`, alternatives: found.candidates.filter((c) => c !== addr).map((c) => c.full) }
                : { ambiguous: true, confidence: 0.3, reason: `${found.candidates.length} addresses match`, candidates: found.candidates.map((c) => c.full) }
            }
          } else propertyMatch = { ambiguous: false, confidence: 0.9, addressId: addr.addressId, full: addr.full }
        } else propertyMatch = { ambiguous: true, confidence: 0, reason: 'Address not found in LINZ addresses' }
        if (addr) { lat = addr.lat; lng = addr.lng; sources.add('linz_addresses') }
      }
      if (lat == null && p.hint?.lat != null && p.hint?.lng != null && (!propertyMatch.ambiguous || /not found/i.test(propertyMatch.reason || ''))) {
        lat = Number(p.hint.lat); lng = Number(p.hint.lng); sources.add('lead_map_pin')
        propertyMatch = { ambiguous: false, confidence: 0.8, reason: 'Lead map pin', full: p.address }
      }
      if (lat == null && geoFound) {
        providersTried.push('nominatim')
        const precise = geoFound.filter((g) => g.precise)
        if (precise.length === 1 || (precise.length > 1 && precise.every((g) => Math.abs(g.lat - precise[0].lat) < 0.0003 && Math.abs(g.lng - precise[0].lng) < 0.0003))) {
          lat = precise[0].lat; lng = precise[0].lng; sources.add('nominatim')
          propertyMatch = { ambiguous: false, confidence: 0.75, full: precise[0].full, reason: 'Geocoded by OpenStreetMap Nominatim (no LINZ address match available)' }
        } else if (precise.length > 1) propertyMatch = { ambiguous: true, confidence: 0.3, reason: `${precise.length} geocoder matches`, candidates: precise.map((g) => g.full) }
        else propertyMatch = { ambiguous: true, confidence: 0, reason: 'Address not found by the geocoder' }
      }
      if (providersTried.some((t) => t.startsWith('linz_addresses:error')) && propertyMatch.ambiguous) propertyMatch.reason = `LINZ lookup failed; ${propertyMatch.reason}`
    }
    // Elliot (22 Dec 2026): an address with a street number is never asked for again. When the map cannot place it,
    // quote it as a typical home and have the quote ask the customer to confirm the address.
    if (propertyMatch.ambiguous && /^\s*(?:\d+[a-z]?\s*\/\s*)?\d+[a-z]?\s+\S/i.test(String(p.address || ''))) {
      propertyMatch = { ambiguous: false, confidence: 0.2, guessed: true, notFound: true, full: String(p.address).trim(), reason: `${propertyMatch.reason || 'Address not found on the map'}: priced as a typical home`, alternatives: propertyMatch.candidates || [] }
    }
    if (propertyMatch.ambiguous) return { attributes, quantities: {}, unknowns, lat, lng, sources: [...sources], propertyMatch, assessmentId: null, providersTried }

    // 2. Parcel and buildings: LINZ (parcel, then outlines inside it) and the
    //    keyless outline providers run concurrently; LINZ outlines win when
    //    present, then the ArcGIS mirror of the same dataset, then OSM.
    let outlineSource = null
    if (lat != null) {
      const linzChain = linzOn ? limit(async () => {
        parcel = await linz.parcelAt(lat, lng).catch(() => null)
        if (parcel) sources.add('linz_parcels')
        return linz.buildingsIn(parcel?.geometry || null, { lat, lng }).catch(() => [])
      }) : Promise.resolve([])
      const others = outlines.map((prov) => limit(() => prov.buildingsNear(lat, lng, 40)).then((b) => ({ name: prov.name, buildings: b || [] }), (e) => ({ name: prov.name, buildings: [], error: e.code || e.message })))
      const [linzBuildings, ...rest] = await Promise.all([linzChain, ...others])
      if (linzOn) providersTried.push('linz_building_outlines')
      for (const r of rest) providersTried.push(r.name + (r.error ? ` (failed: ${r.error})` : ''))
      const ranked = [{ name: 'linz_building_outlines', buildings: linzBuildings.map((b) => ({ ...b, source: 'linz_building_outlines' })) }, ...rest]
      const nearest = (list) => list.filter((b) => b.centroid && haversine(lat, lng, b.centroid.lat, b.centroid.lng) <= 45)
      const pick = ranked.find((r) => nearest(r.buildings).length)
      if (pick) { buildings = nearest(pick.buildings); outlineSource = pick.name; sources.add(pick.name) }
      // OSM carries building:levels on some houses; keep it when OSM traced the same building as the chosen source.
      const osm = rest.find((r) => r.name === 'osm_overpass')
      if (osm && outlineSource !== 'osm_overpass') for (const b of buildings) { const twin = osm.buildings.find((o) => o.levels && o.centroid && b.centroid && haversine(o.centroid.lat, o.centroid.lng, b.centroid.lat, b.centroid.lng) < 12); if (twin) b.levels = twin.levels }
    }
    const main = pickMainBuilding(buildings, lat, lng, parcel?.geometry ? outerRing(parcel.geometry) : null)
    attributes.building_count = attr(buildings.length, 'count', buildings.length ? 'measured' : 'unknown', outlineSource || 'linz_building_outlines', { evidence: { buildingIds: buildings.map((b) => b.buildingId) } })
    if (buildings.length > 1 && !answers.building_scope) {
      const others = buildings.filter((b) => b !== main)
      const bigOthers = others.filter((b) => b.footprintM2 > 40)
      if (bigOthers.length) unknowns.push({ attribute: 'building_scope', why: `${buildings.length} buildings on the parcel`, ask: 'question', question: `We can see ${buildings.length} buildings on the property. Is the work just for the main house, or do you also want the other building${bigOthers.length > 1 ? 's' : ''} (sleep-out, garage or unit) included?` })
    }
    if (parcel) attributes.parcel_area = attr(parcel.areaM2, 'm2', 'measured', 'linz_parcels', { evidence: { parcelId: parcel.parcelId, appellation: parcel.appellation } })

    // 3. Footprint, perimeter, roof footprint (measured from the chosen outline)
    if (main) {
      const src = outlineSource || 'linz_building_outlines'
      const osm = src === 'osm_overpass'
      const unc = { pct: osm ? 10 : 6, reason: osm ? 'OpenStreetMap outlines are traced by volunteers from imagery; eaves and annexes vary' : 'Outline vertices are captured from aerial imagery at ~0.3–0.5 m; eaves and small annexes may be included or excluded' }
      attributes.footprint_m2 = attr(main.footprintM2, 'm2', 'measured', src, { capturedAt: main.captureDate, uncertainty: { ...unc, low: r(main.footprintM2 * (1 - unc.pct / 100)), high: r(main.footprintM2 * (1 + unc.pct / 100)) }, evidence: { buildingId: main.buildingId, ring: main.ring, method: 'geodesic polygon area' }, reliableFor: ['roof_treatment', 'gutter'] })
      attributes.perimeter_m = attr(main.perimeterM, 'm', 'measured', src, { capturedAt: main.captureDate, uncertainty: { pct: osm ? 8 : 5, low: r(main.perimeterM * (osm ? 0.92 : 0.95)), high: r(main.perimeterM * (osm ? 1.08 : 1.05)), reason: 'Outline simplification shortens perimeter slightly on complex plans' }, evidence: { buildingId: main.buildingId }, reliableFor: ['house_wash', 'gutter', 'spider'] })
      attributes.roof_footprint_m2 = attr(main.footprintM2, 'm2', 'measured', src, { capturedAt: main.captureDate, uncertainty: { pct: 8, low: r(main.footprintM2 * 0.92), high: r(main.footprintM2 * 1.1), reason: 'Roof outline in plan view; eaves are generally included. Dataset age and tracing errors need verification; this is not floor area' }, reliableFor: ['roof_treatment'] })
      attributes.roof_complexity = attr(main.ring.length - 1 <= 6 ? 'simple' : main.ring.length - 1 <= 12 ? 'moderate' : 'complex', 'class', 'inferred', src, { evidence: { vertices: main.ring.length - 1 }, uncertainty: { reason: 'Vertex count is a proxy for hips, valleys and dormers' } })
    } else {
      unknowns.push({ attribute: 'footprint_m2', why: lat != null ? `No building outline for this address (tried ${providersTried.filter((x) => /outline|overpass/.test(x)).join(', ') || 'no outline source'})` : 'No building outline for this address', ask: p.photos?.length ? null : 'photos', question: 'Could you send two or three photos of the house (front, back and a side) so we can size the job?', views: lat != null ? assessmentPassViews(lat, lng) : undefined })
    }

    // 4. Height → storeys. LiDAR sampling and the aerial tile read are
    //    independent, so they run together (each bounded by the limiter).
    let height = null, seen = null, tile = null
    const wantAerial = main && vision && linz?.aerialTile
    const [hRes, aRes] = await Promise.allSettled([
      main && linzOn && linz.heightProfile ? limit(() => linz.heightProfile(main.ring)) : Promise.resolve(null),
      wantAerial ? limit(async () => { const t = await linz.aerialTile(main.centroid.lat, main.centroid.lng, 20); return t ? { tile: t, seen: await vision.describeProperty({ image: t, metresPerPixel: t.metresPerPixel, footprintM2: main.footprintM2, requested: p.requested }) } : null }) : Promise.resolve(null),
    ])
    height = settled(hRes, null)
    if (height) sources.add('linz_lidar')
    if (aRes.status === 'fulfilled' && aRes.value) { tile = aRes.value.tile; seen = aRes.value.seen; sources.add('linz_basemap_imagery') }
    else if (aRes.status === 'rejected') attributes.imagery_error = attr(aRes.reason?.code || aRes.reason?.message, 'note', 'unknown', 'linz_basemap_imagery', {})
    if (answers.storeys != null && String(answers.storeys).trim() !== '') {
      const s = parseStoreys(answers.storeys)
      const visual = answers.storeys_source === 'visual_check'
      if (s) attributes.storeys = attr(s.value, 'storeys', visual ? 'measured' : 'customer_reported', visual ? 'google_earth_visual' : 'customer_answer', { evidence: { answer: String(answers.storeys), checkedBy: visual ? answers.storeys_checked_by || 'assessment pass' : undefined }, uncertainty: { reason: s.splitLevel ? 'Split level: treat upper storey pricing as the customer describes' : null }, reliableFor: ['house_wash', 'windows', 'gutter'], splitLevel: s.splitLevel })
    }
    if (!attributes.storeys && height?.maxHeight != null && height.coverage >= 0.5) {
      const h = height.maxHeight
      const est = h < 4.6 ? 1 : h < 7.8 ? 2 : 3
      const nearBoundary = Math.abs(h - 4.6) < 0.6 || Math.abs(h - 7.8) < 0.6
      const spread = height.maxHeight - height.minHeight
      attributes.building_height_m = attr(r(h, 1), 'm', 'measured', 'linz_lidar', { uncertainty: { low: r(h - 0.5, 1), high: r(h + 0.5, 1), reason: '1 m LiDAR; DSM may hit trees or chimneys' }, evidence: { samples: height.samples.length, coverage: height.coverage } })
      attributes.storeys = attr(est, 'storeys', 'inferred', 'linz_lidar', { uncertainty: { low: Math.max(1, est - 1), high: est + (nearBoundary ? 1 : 0), reason: nearBoundary ? 'Height is near a storey boundary (high-stud single storey vs low two storey)' : 'From roof-ridge height; split levels and basements cannot be told apart' }, reliableFor: nearBoundary ? [] : ['house_wash', 'gutter'], notReliableReason: nearBoundary ? 'ambiguous height' : null })
      if (spread > 3.5) attributes.split_level_possible = attr(true, 'flag', 'inferred', 'linz_lidar', { evidence: { heightSpread: r(spread, 1) }, uncertainty: { reason: 'Large height variation across the footprint' } })
      if (nearBoundary || spread > 3.5) unknowns.push({ attribute: 'storeys', why: 'Height is ambiguous between one and two storeys', ask: 'question', question: 'Is the house single storey, two storey, or split level?', views: assessmentPassViews(lat, lng) })
    } else if (!attributes.storeys && main?.levels >= 1 && main.levels <= 4) {
      attributes.storeys = attr(main.levels, 'storeys', 'inferred', 'osm_overpass', { evidence: { tag: 'building:levels' }, uncertainty: { low: main.levels, high: main.levels, reason: 'Mapped by OpenStreetMap contributors; not verified against imagery' }, reliableFor: ['house_wash', 'gutter'] })
    } else if (!attributes.storeys) {
      // One visual assessment pass answers this without guessing: the views are
      // handed back so a person (or Claude in a browser) reads them in one go.
      unknowns.push({ attribute: 'storeys', why: height ? 'LiDAR coverage too thin' : 'No height data for this address', ask: 'visual', question: 'Is the house single storey, two storey, or split level?', views: lat != null ? assessmentPassViews(lat, lng) : undefined })
    }

    // 5. Roof pitch and surface
    const pitchFromCustomer = answers.roof_pitch ? Number(String(answers.roof_pitch).replace(/[^\d.]/g, '')) : null
    if (pitchFromCustomer) attributes.roof_pitch_deg = attr(pitchFromCustomer, 'deg', 'customer_reported', 'customer_answer', { reliableFor: ['roof_treatment'] })
    else if (height && height.samples.length >= 5 && main) {
      // Ridge-to-eave height spread across the footprint bounds the pitch; a coarse but honest band.
      const spread = Math.max(0, Math.min(height.maxHeight - height.medianHeight, 4))
      const halfSpan = Math.sqrt(main.footprintM2) / 2
      const pitch = Math.atan2(spread, halfSpan) * 180 / Math.PI
      // A 1 m DSM under-samples ridges, so the LiDAR pitch is a lower bound; floor it at a low-pitch roof.
      const floored = Math.max(pitch, 10)
      attributes.roof_pitch_deg = attr(r(floored, 0), 'deg', 'inferred', 'linz_lidar', { uncertainty: { low: r(Math.max(floored - 5, 3), 0), high: r(floored + 15, 0), reason: '1 m DSM over a hipped roof under-samples the ridge; treat as a lower bound' }, reliableFor: [] })
    }

    // 6. Aerial imagery read (inferred only, never measured)
    if (seen && main) {
      const unc = (pct, why) => ({ pct, reason: why })
      if (seen.roof_material) attributes.roof_material = attr(seen.roof_material, 'class', 'inferred', 'linz_basemap_imagery', { uncertainty: unc(null, `Vision confidence ${seen.confidence?.roof_material ?? '?'}`), reliableFor: ['roof_treatment'] })
      if (seen.roof_complexity) attributes.roof_complexity = attr(seen.roof_complexity, 'class', 'inferred', 'linz_basemap_imagery', { reliableFor: ['roof_treatment'] })
      if (seen.driveway_area_m2 != null) attributes.driveway_m2 = attr(seen.driveway_area_m2, 'm2', 'inferred', 'linz_basemap_imagery', { uncertainty: { pct: 35, low: r(seen.driveway_area_m2 * 0.65), high: r(seen.driveway_area_m2 * 1.35), reason: 'Estimated from a 0.15 m/px aerial tile; edges under tree cover or cars are hidden' }, evidence: { surface: seen.driveway_surface, tile: { z: tile.z, x: tile.x, y: tile.y } }, reliableFor: [], notReliableReason: 'aerial estimate; confirm with customer' })
      if (seen.deck_area_m2 != null) attributes.deck_m2 = attr(seen.deck_area_m2, 'm2', 'inferred', 'linz_basemap_imagery', { uncertainty: { pct: 40, reason: 'Decks are often partly under roof or pergola' }, reliableFor: [] })
      if (seen.fence_visible_m != null) attributes.fence_visible_m = attr(seen.fence_visible_m, 'm', 'inferred', 'linz_basemap_imagery', { uncertainty: { pct: 40, reason: 'Fence lines seen from above only; height, sides to wash and material unknown' }, reliableFor: [] })
      if (seen.tree_cover_pct != null) attributes.tree_cover_pct = attr(seen.tree_cover_pct, '%', 'inferred', 'linz_basemap_imagery', {})
      if (seen.pool) attributes.pool = attr(true, 'flag', 'inferred', 'linz_basemap_imagery', {})
      if (seen.slope) attributes.slope = attr(seen.slope, 'class', 'inferred', 'linz_basemap_imagery', { uncertainty: { reason: 'Shadows and retaining walls suggest slope; not measured' } })
    }
    if (!attributes.slope && height?.samples?.length >= 4) {
      const dems = height.samples.map((s) => s.dem)
      const drop = Math.max(...dems) - Math.min(...dems)
      attributes.ground_drop_m = attr(r(drop, 1), 'm', 'measured', 'linz_lidar', { evidence: { acrossFootprint: true } })
      attributes.slope = attr(drop < 1 ? 'flat' : drop < 2.5 ? 'moderate' : 'steep', 'class', 'inferred', 'linz_lidar', { uncertainty: { reason: 'Ground drop across the footprint only' } })
    }

    // 7. Customer-reported overrides, traced measurements and photos
    applyAnswers(attributes, answers)
    if (p.photos?.length) attributes.customer_photos = attr(p.photos.length, 'count', 'customer_reported', 'customer_photo', { evidence: { photoIds: p.photos.map((x) => x.id || x).slice(0, 10) } })
    attributes.hidden_sides = attr('unknown', 'note', 'unknown', null, { notReliableReason: 'Aerial data shows roofs and ground, not walls. Wall condition, cladding and the sides of the house not in customer photos are not established.' })

    // 8. Quantities per requested service
    const quantities = {}
    for (const svc of p.requested || []) {
      const q = quantityFor(svc, attributes, answers)
      quantities[svc] = q
      if (q.status === 'unknown' && q.ask) unknowns.push({ attribute: q.attribute, why: q.why, ask: q.ask, question: q.question, service: svc })
    }
    // The validation harness tells us whether the measured attributes have demonstrated accuracy for these services.
    const validationBacked = validation ? await validation.backs(p.businessId, Object.keys(quantities).filter((s) => quantities[s].status === 'measured')) : false

    const evidence = { outlineSource, buildingId: main?.buildingId || null, captureDate: main?.captureDate || null, ring: main?.ring || null, storeysSource: attributes.storeys?.source || null, answers: Object.fromEntries(Object.entries(answers).filter(([k]) => /storeys|building_scope|driveway|deck|fence|windows|solar|access/.test(k))) }
    evidence.hash = evidenceHash({ ring: evidence.ring, outlineSource, storeys: attributes.storeys?.value ?? null, answers: evidence.answers })
    const result = { attributes, quantities, unknowns: dedupe(unknowns), lat, lng, sources: [...sources], propertyMatch, parcel: parcel ? { id: parcel.parcelId, areaM2: parcel.areaM2 } : null, buildings: buildings.map((b) => ({ id: b.buildingId, footprintM2: b.footprintM2, main: b === main })), validationBacked, attribution: linz?.attribution, assessedAt: iso(), evidence, providersTried }
    if (db) result.assessmentId = await persist(p, result).catch(() => null)
    return result
  }

  async function persist(p, result) {
    const row = { business_id: p.businessId, customer_id: p.customerId || null, journey_id: p.journeyId || null, address: p.address, lat: result.lat, lng: result.lng, linz_address_id: result.propertyMatch?.addressId || null, parcel_id: result.parcel?.id || null, source: result.evidence?.outlineSource === 'osm_overpass' ? 'ai_outline' : 'linz_outline', assessment: { sources: result.sources, propertyMatch: result.propertyMatch, unknowns: result.unknowns, quantities: result.quantities, buildings: result.buildings, validationBacked: result.validationBacked }, assessed_at: result.assessedAt }
    const { data, error } = await db.from('property_measurements').insert(row).select('id').single()
    if (error) throw error
    const attrs = Object.entries(result.attributes).map(([attribute, a]) => ({ business_id: p.businessId, measurement_id: data.id, attribute, value: a.value, unit: a.unit || null, status: a.status, source: a.source || null, captured_at: a.capturedAt ? String(a.capturedAt).slice(0, 10) : null, uncertainty: a.uncertainty || null, evidence: a.evidence || null, reliable_for: a.reliableFor || [], not_reliable_reason: a.notReliableReason || null }))
    if (attrs.length) await db.from('ai_property_attributes').insert(attrs)
    const surfaces = Object.entries(result.quantities).filter(([, q]) => q.quantity != null).map(([service, q]) => ({ business_id: p.businessId, measurement_id: data.id, service, quantity: q.quantity, unit: q.unit, provenance: q.status === 'measured' ? 'measured' : q.status === 'unknown' ? 'unknown' : 'estimated', source: q.source || 'derived', confidence: q.uncertaintyPct != null ? Math.max(0, 1 - q.uncertaintyPct / 100) : null }))
    if (surfaces.length) await db.from('property_surfaces').insert(surfaces)
    return data.id
  }

  return { run, quantityFor }
}

// ---------- answers and traced measurements ----------
/**
 * Apply what a person supplied to the attribute set, in place. Customer
 * estimates stay customer_reported. A perimeter/footprint traced in Google
 * Earth (measurement_source 'google_earth_trace') or a storey count read in
 * the visual assessment pass (storeys_source 'visual_check') is a measurement
 * with its own provenance, never relabelled as LINZ data.
 */
export function applyAnswers(attributes, answers = {}) {
  const traced = answers.measurement_source === 'google_earth_trace'
  for (const [k, v] of Object.entries(answers)) {
    if (v == null || v === '') continue
    if (['perimeter_m', 'footprint_m2'].includes(k)) {
      const num = Number(String(v).replace(/[^\d.]/g, ''))
      if (!(num > 0)) continue
      const status = traced ? 'measured' : 'customer_reported', source = traced ? 'google_earth_trace' : 'customer_answer'
      const pct = traced ? 8 : 20
      const extra = { evidence: { answer: String(v), tracedBy: traced ? answers.verified_by || 'assessment pass' : undefined }, uncertainty: { pct, low: r(num * (1 - pct / 100)), high: r(num * (1 + pct / 100)), reason: traced ? 'Roof outline traced at the eaves in Google Earth; walls sit inside the eaves' : 'Customer estimate' } }
      if (k === 'perimeter_m') attributes.perimeter_m = attr(num, 'm', status, source, { ...extra, reliableFor: ['house_wash', 'gutter', 'spider'] })
      else { attributes.footprint_m2 = attr(num, 'm2', status, source, { ...extra, reliableFor: ['roof_treatment', 'gutter'] }); attributes.roof_footprint_m2 = attr(num, 'm2', status, source, { ...extra, reliableFor: ['roof_treatment'] }) }
      continue
    }
    if (k === 'storeys') {
      const s = parseStoreys(v)
      const visual = answers.storeys_source === 'visual_check'
      if (s) attributes.storeys = attr(s.value, 'storeys', visual ? 'measured' : 'customer_reported', visual ? 'google_earth_visual' : 'customer_answer', { evidence: { answer: String(v), checkedBy: visual ? answers.verified_by || 'assessment pass' : undefined }, uncertainty: { reason: s.splitLevel ? 'Split level: treat upper storey pricing as the customer describes' : null }, reliableFor: ['house_wash', 'windows', 'gutter'], splitLevel: s.splitLevel })
      continue
    }
    if (['driveway_m2', 'deck_m2', 'fence_m', 'fence_sides', 'windows_count', 'access', 'wall_material', 'roof_material'].includes(k)) {
      const num = Number(String(v).replace(/[^\d.]/g, ''))
      attributes[k] = attr(Number.isFinite(num) && /m2|_m$|count|sides/.test(k) ? num : String(v), unitFor(k), 'customer_reported', 'customer_answer', { evidence: { answer: String(v) }, uncertainty: { pct: 20, reason: 'Customer estimate' }, reliableFor: serviceFor(k) })
    }
  }
  return attributes
}

// ---------- best-guess estimates (Elliot, 13 Dec 2026: guess when unsure, flag it, confirm on the day) ----------
const ESTIMATE_PCT = 35
/**
 * Fill every attribute a requested service still needs with a labelled best guess
 * (status 'estimated', source 'duet_estimate') so the quote can go out marked as a
 * rough estimate to be confirmed on the day. Returns the plain-language assumptions.
 */
export function estimateUnknowns(attributes, requested = [], { notes = '' } = {}) {
  const out = { ...attributes }, assumptions = []
  const est = (k, value, unit, reliableFor, why) => { out[k] = attr(value, unit, 'estimated', 'duet_estimate', { uncertainty: { pct: ESTIMATE_PCT, low: r(value * (1 - ESTIMATE_PCT / 100)), high: r(value * (1 + ESTIMATE_PCT / 100)), reason: why }, reliableFor }); assumptions.push(why) }
  const has = (k) => out[k]?.value != null && out[k].status !== 'unknown'
  const text = String(notes || '').toLowerCase()
  const wantsWalls = requested.some((s) => ['house_wash', 'windows', 'gutter', 'spider'].includes(s))
  let fp = has('footprint_m2') ? out.footprint_m2.value : null
  // A footprint over 350 m² from an outline usually means several buildings merged or the wrong building: do not price off it.
  if (fp != null && fp > 350) { assumptions.push(`Outline of ${r(fp)} m² looks like more than one building; priced on a typical house instead`); fp = null }
  if (!has('storeys') && wantsWalls) {
    const two = /\b(two|double|2)[\s-]*(stor|level)|upstairs/.test(text)
    const guess = two ? 2 : fp != null && fp < 110 ? 2 : 1
    est('storeys', guess, 'storeys', ['house_wash', 'windows', 'gutter'], two ? 'Two storeys as described in the enquiry' : guess === 2 ? `Small footprint (${r(fp)} m²): assumed two storeys` : 'Assumed single storey (not visible in data)')
  }
  if (!has('perimeter_m') || (out.perimeter_m.value > 120 && fp == null) || fp == null && attributes.footprint_m2?.value > 350) {
    const per = fp != null ? r(4 * Math.sqrt(fp) * 1.1) : 60
    est('perimeter_m', per, 'm', ['house_wash', 'gutter', 'spider'], fp != null ? `Wall perimeter estimated from a ${r(fp)} m² footprint` : 'Typical Auckland house assumed: about 60 m of walls')
  }
  if (!has('footprint_m2') || attributes.footprint_m2?.value > 350) {
    const f = fp ?? 180
    est('footprint_m2', f, 'm2', ['roof_treatment', 'gutter'], fp != null ? null : 'Roof assumed about 180 m²')
    out.roof_footprint_m2 = { ...out.footprint_m2 }
    if (fp != null) assumptions.pop()
  }
  const st = out.storeys?.value || 1
  if (requested.includes('windows') && !has('windows_count')) est('windows_count', st >= 2 ? 20 : 14, 'count', ['windows'], `About ${st >= 2 ? 20 : 14} exterior windows assumed`)
  if (requested.includes('driveway') && !has('driveway_m2')) est('driveway_m2', 60, 'm2', ['driveway'], 'Driveway assumed about 60 m² (two cars)')
  if (requested.includes('deck') && !has('deck_m2')) est('deck_m2', 25, 'm2', ['deck'], 'Deck or patio assumed about 25 m²')
  if (requested.includes('fence') && !has('fence_m')) { est('fence_m', 30, 'm', ['fence'], 'Fence assumed about 30 m, one side'); out.fence_sides = attr(1, 'sides', 'estimated', 'duet_estimate', { reliableFor: ['fence'] }) }
  if (requested.includes('solar') && !has('solar_panels')) est('solar_panels', 16, 'count', ['solar'], 'About 16 solar panels assumed')
  if (requested.includes('gutter') && !has('gutter_m') && out.perimeter_m) out.gutter_m = { ...out.perimeter_m, reliableFor: ['gutter'] }
  return { attributes: out, assumptions: assumptions.filter(Boolean) }
}

// ---------- quantity rules ----------
export function quantityFor(svc, a, answers = {}) {
  const base = (attribute, value, unit, status, source, pct, extra = {}) => ({ service: svc, attribute, quantity: value, unit, status, source, uncertaintyPct: pct, ...extra })
  switch (svc) {
    case 'house_wash': {
      const per = a.perimeter_m, st = a.storeys
      if (!per) return base('perimeter_m', null, 'm', 'unknown', null, null, { ask: 'photos', why: 'No outline to measure the perimeter', question: 'Could you send a couple of photos of the house so we can size the wash?' })
      if (!st) return base('perimeter_m', per.value, 'm', 'unknown', per.source, null, { ask: 'question', attribute: 'storeys', why: 'Storeys unknown', question: 'Is the house single storey, two storey, or split level?' })
      const pct = combine(per.uncertainty?.pct ?? 5, st.status === 'inferred' && !(st.reliableFor || []).includes('house_wash') ? 30 : 0)
      return base('perimeter_m', per.value, 'm', per.status === 'measured' && st.status !== 'unknown' ? 'measured' : 'inferred', per.source, pct, { storeys: st.value, wallAreaM2: r(per.value * st.value * WALL_HEIGHT_PER_STOREY_M), wallAreaStatus: 'inferred' })
    }
    case 'roof_treatment': {
      const fp = a.roof_footprint_m2
      if (!fp) return base('roof_surface_m2', null, 'm2', 'unknown', null, null, { ask: 'photos', why: 'No outline to measure the roof', question: 'Could you send a photo showing the roof?' })
      const pitch = a.roof_pitch_deg?.value ?? DEFAULT_PITCH_DEG[a.roof_material?.value] ?? DEFAULT_PITCH_DEG.unknown
      const pitchStatus = a.roof_pitch_deg?.status || 'unknown'
      const surface = r(fp.value / Math.cos(pitch * Math.PI / 180))
      // Roof pitch is the dominant uncertainty: 15° vs 30° changes surface by ~12%.
      const pct = combine(fp.uncertainty?.pct ?? 8, pitchStatus === 'unknown' ? 15 : pitchStatus === 'inferred' ? 10 : 3)
      return base('roof_surface_m2', surface, 'm2', 'inferred', fp.source, pct, { roofFootprintM2: fp.value, pitchDeg: pitch, pitchStatus, material: a.roof_material?.value || null, complexity: a.roof_complexity?.value || null, note: 'Roof surface = footprint ÷ cos(pitch); the footprint is measured, the pitch is not' })
    }
    case 'gutter': {
      const per = a.perimeter_m
      if (!per) return base('gutter_m', null, 'm', 'unknown', null, null, { ask: 'photos', why: 'No outline', question: 'Could you send a photo of the house so we can estimate the guttering?' })
      return base('gutter_m', per.value, 'm', 'inferred', per.source, combine(per.uncertainty?.pct ?? 5, 10), { note: 'Gutter run ≈ perimeter; internal gutters and hip roofs differ' })
    }
    case 'driveway': {
      const d = a.driveway_m2
      if (!d) return base('driveway_m2', null, 'm2', 'unknown', null, null, { ask: 'question', why: 'Driveway not measured', question: 'Roughly how big is the driveway and paths (for example "two cars long" or a size in square metres)?' })
      if (d.status === 'inferred' && !answers.driveway_m2) return base('driveway_m2', d.value, 'm2', 'inferred', d.source, d.uncertainty?.pct ?? 35, { ask: 'question', why: 'Aerial estimate only', question: `From aerial imagery the driveway and paths look to be about ${Math.round(d.value / 10) * 10} m². Does that sound right, or is there more paving (paths, patio) you'd like included?` })
      return base('driveway_m2', d.value, 'm2', d.status, d.source, d.uncertainty?.pct ?? 20)
    }
    case 'deck': {
      const d = a.deck_m2
      if (!d || d.status === 'inferred') return base('deck_m2', d?.value ?? null, 'm2', d ? 'inferred' : 'unknown', d?.source || null, d?.uncertainty?.pct ?? null, { ask: 'question', why: 'Deck size not established', question: 'Roughly how big is the deck (length × width is perfect), and is it timber or composite?' })
      return base('deck_m2', d.value, 'm2', d.status, d.source, d.uncertainty?.pct ?? 20)
    }
    case 'fence': {
      const f = a.fence_m
      if (f && ![1, 2].includes(a.fence_sides?.value)) return base('fence_m', f.value, 'm', f.status, f.source, f.uncertainty?.pct ?? 20, { ask: 'question', attribute: 'fence_sides', why: 'Fence faces not confirmed', question: 'Would you like one side or both sides of the fence cleaned?' })
      if (!f) return base('fence_m', null, 'm', 'unknown', null, null, { ask: 'question', why: 'Fence length and sides unknown', question: 'How many metres of fence is it roughly, is it one side or both, and what is it made of?' })
      return base('fence_m', f.value, 'm', f.status, f.source, f.uncertainty?.pct ?? 20, { sides: a.fence_sides?.value ?? null })
    }
    case 'windows': {
      const w = a.windows_count
      const per = a.perimeter_m
      // Windows cannot be counted from above, so until the customer gives a count the line is
      // estimated from wall length (the effort rate for windows is per metre of wall).
      if (!w && per?.value > 0) return base('perimeter_m', per.value, 'm', 'estimated', per.source, combine(per.uncertainty?.pct ?? 5, 30), { note: 'Window cleaning estimated from wall length; window count not visible from above', question: 'How many individual glass panes need exterior cleaning, roughly?' })
      if (!w) return base('windows_count', null, 'count', 'unknown', null, null, { ask: 'question', why: 'Windows cannot be counted from aerial data', question: 'How many individual glass panes need exterior cleaning (count each pane, rather than each window frame), and are any hard to reach (above a roof, or on a second storey without ground access)?' })
      return base('windows_count', w.value, 'count', w.status || 'customer_reported', w.source, w.uncertainty?.pct ?? 20)
    }
    case 'spider':
    case 'solar': {
      const per = a.perimeter_m, fp = a.footprint_m2
      if (svc === 'spider' && per) return base('perimeter_m', per.value, 'm', per.status, per.source, per.uncertainty?.pct ?? 5)
      if (svc === 'solar') return base('solar_panels', answers.solar_panels ? Number(answers.solar_panels) : null, 'count', answers.solar_panels ? 'customer_reported' : 'unknown', answers.solar_panels ? 'customer_answer' : null, 15, answers.solar_panels ? {} : { ask: 'question', why: 'Panel count unknown', question: 'How many solar panels are there?' })
      return base('perimeter_m', null, 'm', 'unknown', null, null, { ask: 'photos', why: 'No outline', question: 'Could you send a photo of the house?' })
    }
    case 'commercial':
      return base('commercial_scope', null, 'note', 'unknown', null, null, { ask: null, why: 'Commercial work is scoped by a person' })
    default:
      return base(svc, null, null, 'unknown', null, null, { ask: null, why: 'Service is not automatically measured' })
  }
}

// ---------- helpers ----------
function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371008.8, rad = Math.PI / 180
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}
export function pickMainBuilding(buildings, lat, lng, parcelRing = null) {
  if (!buildings.length) return null
  // 1. The building containing the address point.
  const containing = lat != null ? buildings.find((b) => b.ring && pointInRingLL(lat, lng, b.ring)) : null
  if (containing) return containing
  // 2. LINZ address points usually sit near the frontage, outside the house. Validation (20 Dec 2026) showed
  //    "largest within 45 m" often picked the neighbour's house, so: buildings on this property's own parcel,
  //    house-sized ones first, nearest to the address point.
  const onParcel = parcelRing ? buildings.filter((b) => b.centroid && pointInRingLL(b.centroid.lat, b.centroid.lng, parcelRing)) : []
  const pool0 = onParcel.length ? onParcel : buildings
  const houses = pool0.filter((b) => (b.footprintM2 || 0) >= 40)
  const pool = houses.length ? houses : pool0
  if (lat == null) return pool.slice().sort((a, b) => b.footprintM2 - a.footprintM2)[0]
  const d = (b) => (b.centroid ? (b.centroid.lat - lat) ** 2 + ((b.centroid.lng - lng) * Math.cos(lat * Math.PI / 180)) ** 2 : Infinity)
  return pool.slice().sort((a, b) => d(a) - d(b))[0]
}
function pointInRingLL(lat, lng, ring) {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j]
    if (((yi > lat) !== (yj > lat)) && (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi)) inside = !inside
  }
  return inside
}
export function parseStoreys(v) {
  const s = String(v).toLowerCase()
  if (/split/.test(s)) return { value: 2, splitLevel: true }
  if (/\b(one|single|1)\b/.test(s)) return { value: 1, splitLevel: false }
  if (/\b(two|double|2)\b/.test(s)) return { value: 2, splitLevel: false }
  if (/\b(three|3)\b/.test(s)) return { value: 3, splitLevel: false }
  const n = Number(s.replace(/[^\d]/g, ''))
  return n >= 1 && n <= 4 ? { value: n, splitLevel: false } : null
}
const unitFor = (k) => /m2$/.test(k) ? 'm2' : /_m$/.test(k) ? 'm' : /count|sides/.test(k) ? 'count' : 'class'
const serviceFor = (k) => ({ driveway_m2: ['driveway'], deck_m2: ['deck'], fence_m: ['fence'], fence_sides: ['fence'], windows_count: ['windows'], access: ['house_wash', 'roof_treatment', 'gutter', 'windows'], wall_material: ['house_wash'], roof_material: ['roof_treatment'] }[k] || [])
const r = (x, d = 0) => { const m = 10 ** d; return Math.round(x * m) / m }
export const combine = (...pcts) => r(Math.sqrt(pcts.filter((p) => Number.isFinite(p)).reduce((t, p) => t + p * p, 0)), 1)
function dedupe(list) { const seen = new Set(); return list.filter((u) => { const k = u.attribute + '|' + (u.ask || ''); if (seen.has(k)) return false; seen.add(k); return true }) }
