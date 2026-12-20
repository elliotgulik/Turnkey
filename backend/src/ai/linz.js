// LINZ Data Service client: the only aerial/geographic source Duet uses.
// Everything here is CC BY 4.0 data from Toitū Te Whenua (attribution kept in
// each result). Google Maps / Earth imagery is never fetched or measured.
//
// Layers (LINZ layer ids, overridable by env because ids change with re-releases):
//   NZ Addresses              LINZ_LAYER_ADDRESSES         default 123113 (105689 is not served over WFS)
//   NZ Primary Parcels        LINZ_LAYER_PARCELS           default 50772
//   NZ Building Outlines      LINZ_LAYER_BUILDINGS         default 101290
//   Auckland LiDAR 1m DEM     LINZ_LAYER_DEM               default 106410  (verify in the LINZ catalogue before go-live)
//   Auckland LiDAR 1m DSM     LINZ_LAYER_DSM               default 106411  (verify)
//   Aerial basemap tiles      basemaps.linz.govt.nz, key LINZ_BASEMAPS_KEY
//
// Every call is a plain GET with a per-call timeout; the fetch is injected so
// the assessment pipeline is testable offline with recorded fixtures.

import { createLimiter } from './concurrency.js'

const R = 6371008.8

export const DEFAULT_LAYERS = Object.freeze({
  addresses: process.env.LINZ_LAYER_ADDRESSES || '123113',
  parcels: process.env.LINZ_LAYER_PARCELS || '50772',
  buildings: process.env.LINZ_LAYER_BUILDINGS || '101290',
  dem: process.env.LINZ_LAYER_DEM || '106410',
  dsm: process.env.LINZ_LAYER_DSM || '106411',
})
export const ATTRIBUTION = 'Sourced from the LINZ Data Service and licensed for reuse under CC BY 4.0'

export function createLinz({ apiKey = process.env.LINZ_API_KEY, basemapsKey = process.env.LINZ_BASEMAPS_KEY, fetchImpl = globalThis.fetch, layers = DEFAULT_LAYERS, timeoutMs = 12000, heightConcurrency = 4 } = {}) {
  const configured = () => !!apiKey
  async function get(url, { accept = 'application/json', asBuffer = false } = {}) {
    const ctl = new AbortController()
    const t = setTimeout(() => ctl.abort(), timeoutMs)
    try {
      const r = await fetchImpl(url, { headers: { accept }, signal: ctl.signal })
      if (!r.ok) {
        const body = await r.text().catch(() => '')
        const detail = (body.match(/<ows:ExceptionText>([^<]*)/)?.[1] || body.replace(/<[^>]+>/g, ' ').trim()).slice(0, 160)
        throw Object.assign(new Error(`LINZ request failed (${r.status})${detail ? `: ${detail}` : ''}`), { code: 'LINZ_HTTP', status: r.status })
      }
      return asBuffer ? Buffer.from(await r.arrayBuffer()) : r.json()
    } finally { clearTimeout(t) }
  }
  // LINZ names WFS feature types "data.linz.govt.nz:layer-<id>" in GetCapabilities; the bare
  // "layer-<id>" form is tried second for keys/sites that still accept it.
  const TYPE_PREFIX = 'data.linz.govt.nz:'
  async function wfs(layer, params) {
    if (!apiKey) throw Object.assign(new Error('LINZ_API_KEY is not set'), { code: 'LINZ_NOT_CONFIGURED', permanent: true })
    const url = (typeNames) => `https://data.linz.govt.nz/services;key=${encodeURIComponent(apiKey)}/wfs?${new URLSearchParams({ service: 'WFS', version: '2.0.0', request: 'GetFeature', typeNames, outputFormat: 'json', srsName: 'EPSG:4326', ...params })}`
    try { return await get(url(`${TYPE_PREFIX}layer-${layer}`)) } catch (e) {
      if (!/unknown|not found|does not exist/i.test(e.message)) throw e
      return get(url(`layer-${layer}`))
    }
  }

  /** Field names of a layer (DescribeFeatureType), cached per process. */
  const fieldCache = new Map()
  async function describe(layer) {
    if (fieldCache.has(layer)) return fieldCache.get(layer)
    const q = new URLSearchParams({ service: 'WFS', version: '2.0.0', request: 'DescribeFeatureType', typeNames: `${TYPE_PREFIX}layer-${layer}` })
    const ctl = new AbortController()
    const t = setTimeout(() => ctl.abort(), timeoutMs)
    try {
      const r = await fetchImpl(`https://data.linz.govt.nz/services;key=${encodeURIComponent(apiKey)}/wfs?${q}`, { headers: { accept: 'application/xml' }, signal: ctl.signal })
      const body = await r.text()
      if (!r.ok) throw new Error(`DescribeFeatureType failed (${r.status})`)
      const fields = [...body.matchAll(/<(?:xsd:|xs:)?element[^>]*\bname="([A-Za-z0-9_]+)"/g)].map((m) => m[1]).filter((n) => !/^layer-/.test(n))
      fieldCache.set(layer, fields)
      return fields
    } finally { clearTimeout(t) }
  }

  /** Address search: returns candidate addresses with coordinates. */
  async function findAddress(text) {
    const parsed = parseNzAddress(text)
    if (!parsed) return { candidates: [], parsed: null }
    const esc = (s) => String(s).replace(/'/g, "''")
    // NZ Addresses (layer 123113) names the street "full_road_name"; the older NZ Street Address layer used "road_name".
    const fields = await describe(layers.addresses).catch(() => [])
    const pick = (...names) => names.find((n) => fields.includes(n)) || names[0]
    const F = { number: pick('address_number'), road: pick('full_road_name', 'road_name'), unit: pick('unit_value'), suburb: pick('suburb_locality'), town: pick('town_city') }
    const core = `${F.number}=${Number(parsed.number)} AND ${F.road} ILIKE '${esc(parsed.road)}%'`
    let filter = core
    // Unit filter only when the layer has a unit field (NZ Addresses 123113 rejects "unit_value" with a 400).
    const unitField = fields.includes(F.unit)
    if (parsed.unit && unitField) filter = `${F.unit}='${esc(parsed.unit)}' AND ${filter}`
    if (parsed.suburb) filter += ` AND (${F.suburb} ILIKE '${esc(parsed.suburb)}%' OR ${F.town} ILIKE '${esc(parsed.suburb)}%')`
    let fc = await wfs(layers.addresses, { cql_filter: filter, count: '10' })
    if (!fc.features?.length && parsed.suburb) fc = await wfs(layers.addresses, { cql_filter: core, count: '10' })
    // Misspelt street ("Matirangi" for "Matarangi"): same number in the same suburb, street within two letters.
    let fuzzy = false
    if (!fc.features?.length && parsed.suburb) {
      const near = await wfs(layers.addresses, { cql_filter: `${F.number}=${Number(parsed.number)} AND (${F.suburb} ILIKE '${esc(parsed.suburb)}%' OR ${F.town} ILIKE '${esc(parsed.suburb)}%')`, count: '200' }).catch(() => ({ features: [] }))
      const hits = closeStreets(parsed.road, (near.features || []).map((f) => f.properties[F.road] || f.properties.full_road_name || f.properties.road_name))
      if (hits.size) { fc = { features: (near.features || []).filter((f) => hits.has(f.properties[F.road] || f.properties.full_road_name || f.properties.road_name)) }; fuzzy = true }
    }
    // "184C" must not also match 184A/184B, and a bare "11" must not pull in 11A when 11 itself exists.
    let feats = fc.features || []
    if (parsed.unit && !unitField) { const u = new RegExp(`^(?:unit|flat)?\\s*${String(parsed.unit).replace(/[^0-9A-Za-z]/g, '')}\\s*[/-]`, 'i'); const hit = feats.filter((f) => u.test(String(f.properties.full_address || ''))); if (hit.length) feats = hit }
    const startsWith = (f, prefix) => new RegExp(`^(?:[0-9A-Za-z]+\\s*[/-]\\s*)?${prefix}\\b`, 'i').test(String(f.properties.full_address || ''))
    if (parsed.suffix) feats = feats.filter((f) => startsWith(f, `${Number(parsed.number)}${parsed.suffix}`))
    else if (feats.some((f) => startsWith(f, `${Number(parsed.number)} `))) feats = feats.filter((f) => startsWith(f, `${Number(parsed.number)} `))
    const unitOf = (f) => f.properties.unit_value || (String(f.properties.full_address || '').match(/^([0-9A-Za-z]+)\s*\/\s*\d/) || [])[1] || null
    const candidates = feats.map((f) => ({
      addressId: String(f.properties.address_id ?? f.id), full: f.properties.full_address || f.properties.full_address_ascii, unit: unitOf(f),
      suburb: f.properties.suburb_locality || null, city: f.properties.town_city || null,
      lng: f.geometry?.coordinates?.[0], lat: f.geometry?.coordinates?.[1], parcelId: f.properties.parcel_id ? String(f.properties.parcel_id) : null,
    }))
    return { candidates: fuzzy ? candidates.map((c) => ({ ...c, fuzzy: true })) : candidates, parsed, fuzzy }
  }

  /** Addresses on a street when no house number was given ("Royton Avenue", "Fredrica Crescent, Milldale"). */
  async function findStreet(text) {
    const parsed = parseStreetOnly(text)
    if (!parsed) return { candidates: [], parsed: null }
    const esc = (s) => String(s).replace(/'/g, "''")
    const fields = await describe(layers.addresses).catch(() => [])
    const pick = (...names) => names.find((n) => fields.includes(n)) || names[0]
    const F = { road: pick('full_road_name', 'road_name'), suburb: pick('suburb_locality'), town: pick('town_city') }
    const core = `${F.road} ILIKE '${esc(parsed.road)}'`
    let fc = await wfs(layers.addresses, { cql_filter: parsed.suburb ? `${core} AND (${F.suburb} ILIKE '${esc(parsed.suburb)}%' OR ${F.town} ILIKE '${esc(parsed.suburb)}%')` : core, count: '200' })
    if (!fc.features?.length && parsed.suburb) fc = await wfs(layers.addresses, { cql_filter: core, count: '200' })
    const candidates = (fc.features || []).map((f) => ({
      addressId: String(f.properties.address_id ?? f.id), full: f.properties.full_address || f.properties.full_address_ascii, unit: f.properties.unit_value || (String(f.properties.full_address || '').match(/^([0-9A-Za-z]+)\s*\/\s*\d/) || [])[1] || null,
      number: Number(f.properties.address_number) || null, suburb: f.properties.suburb_locality || null, city: f.properties.town_city || null,
      lng: f.geometry?.coordinates?.[0], lat: f.geometry?.coordinates?.[1], parcelId: f.properties.parcel_id ? String(f.properties.parcel_id) : null,
    }))
    return { candidates, parsed }
  }

  /** Primary parcel containing the point. */
  async function parcelAt(lat, lng) {
    const fc = await wfs(layers.parcels, { cql_filter: `INTERSECTS(shape, POINT(${lng} ${lat}))`, count: '3' })
    const f = (fc.features || [])[0]
    if (!f) return null
    return { parcelId: String(f.properties.id ?? f.id), appellation: f.properties.appellation || null, areaM2: f.properties.calc_area != null ? Number(f.properties.calc_area) : null, geometry: f.geometry }
  }

  /** Building outlines intersecting a polygon (the parcel) or a small radius around a point. */
  async function buildingsIn(parcelGeometry, fallbackPoint) {
    let filter
    if (parcelGeometry) filter = `INTERSECTS(shape, ${toWkt(parcelGeometry)})`
    else filter = `DWITHIN(shape, POINT(${fallbackPoint.lng} ${fallbackPoint.lat}), 40, meters)`
    const fc = await wfs(layers.buildings, { cql_filter: filter, count: '50' })
    return (fc.features || []).map((f) => {
      const ring = outerRing(f.geometry)
      const m = ring ? measureRing(ring) : null
      return { buildingId: String(f.properties.building_id ?? f.id), name: f.properties.name || null, use: f.properties.use || null, suburb: f.properties.suburb_locality || null,
        captureDate: f.properties.capture_source_from || f.properties.last_modified || null, captureSource: f.properties.capture_source_name || null,
        footprintM2: m?.areaM2 ?? null, perimeterM: m?.perimeterM ?? null, centroid: m?.centroid || null, ring }
    }).filter((b) => b.footprintM2 != null)
  }

  /** Elevation at a point from a raster layer (m). Null when the layer has no data there. */
  async function elevation(layer, lat, lng) {
    if (!apiKey) return null
    const q = new URLSearchParams({ key: apiKey, layer, x: String(lng), y: String(lat) })
    try {
      const j = await get(`https://data.linz.govt.nz/services/query/v1/raster.json?${q}`)
      const v = j?.rasterQuery?.layers?.[layer]?.bands?.[0]?.value
      return Number.isFinite(Number(v)) ? Number(v) : null
    } catch (e) { if (e.status === 404 || e.status === 400) return null; throw e }
  }

  /** Building height profile: DSM minus DEM at several points inside the footprint. */
  async function heightProfile(ring) {
    const pts = samplePoints(ring, 7)
    // 14 raster reads for 7 points: run them together, at most `heightConcurrency` in flight.
    const limit = createLimiter(heightConcurrency)
    const rows = await Promise.all(pts.map((p) => Promise.all([limit(() => elevation(layers.dsm, p.lat, p.lng)), limit(() => elevation(layers.dem, p.lat, p.lng))]).then(([dsm, dem]) => ({ ...p, dsm, dem }))))
    const out = rows.filter((x) => x.dsm != null && x.dem != null).map((x) => ({ ...x, height: x.dsm - x.dem }))
    if (!out.length) return null
    const hs = out.map((o) => o.height).sort((a, b) => a - b)
    return { samples: out, maxHeight: hs.at(-1), medianHeight: hs[Math.floor(hs.length / 2)], minHeight: hs[0], coverage: out.length / pts.length }
  }

  /** Aerial tile covering a point at zoom z (webp). Returns {buffer, mediaType, z, x, y} or null without a key. */
  async function aerialTile(lat, lng, z = 20) {
    if (!basemapsKey) return null
    const { x, y } = tileXY(lat, lng, z)
    const buffer = await get(`https://basemaps.linz.govt.nz/v1/tiles/aerial/WebMercatorQuad/${z}/${x}/${y}.webp?api=${encodeURIComponent(basemapsKey)}`, { accept: 'image/webp', asBuffer: true })
    return { buffer, mediaType: 'image/webp', z, x, y, metresPerPixel: metresPerPixel(lat, z) }
  }

  /** Diagnostic: which configured layers the key can actually query over WFS. Never returns the key. */
  async function capabilities({ find = null, around = null } = {}) {
    const fingerprint = apiKey ? `${apiKey.length} chars, starts ${apiKey.slice(0, 3)}…` : null
    if (!apiKey) return { configured: false, fingerprint, ok: false, error: 'LINZ_API_KEY is not set' }
    const url = `https://data.linz.govt.nz/services;key=${encodeURIComponent(apiKey)}/wfs?service=WFS&version=2.0.0&request=GetCapabilities`
    const ctl = new AbortController()
    const t = setTimeout(() => ctl.abort(), timeoutMs)
    try {
      const r = await fetchImpl(url, { headers: { accept: 'application/xml' }, signal: ctl.signal })
      const body = await r.text()
      if (!r.ok) return { configured: true, fingerprint, ok: false, status: r.status, error: (body.match(/<ows:ExceptionText>([^<]*)/)?.[1] || body.replace(/<[^>]+>/g, ' ').trim()).slice(0, 200) }
      const ids = new Set([...body.matchAll(/<(?:wfs:)?Name>(?:[a-z0-9_.-]+:)?layer-(\d+)<\/(?:wfs:)?Name>/g)].map((m) => m[1]))
      const wanted = Object.fromEntries(Object.entries(layers).map(([k, id]) => [k, { layer: id, visible: ids.has(String(id)) }]))
      const sample = [...body.matchAll(/<(?:wfs:)?Name>([^<]{0,60})<\/(?:wfs:)?Name>/g)].slice(0, 3).map((m) => m[1])
      // Optional title search, e.g. find=address, to locate the right layer id for this key.
      const matches = find ? [...body.matchAll(/<(?:wfs:)?FeatureType[^>]*>[\s\S]*?layer-(\d+)<\/(?:wfs:)?Name>\s*<(?:wfs:)?Title>([^<]*)<\/(?:wfs:)?Title>/g)]
        .filter((m) => m[2].toLowerCase().includes(String(find).toLowerCase())).slice(0, 25).map((m) => ({ layer: m[1], title: m[2] })) : undefined
      // around=layer-50772: 600 characters of the capabilities XML around that name, to see its structure.
      const i = around ? body.indexOf(String(around)) : -1
      const snippet = i >= 0 ? body.slice(Math.max(0, i - 100), i + 500) : undefined
      return { configured: true, fingerprint, ok: ids.size > 0, status: r.status, visibleLayers: ids.size, layers: wanted, sampleNames: sample, matches, snippet, hasWhitespace: apiKey !== apiKey.trim() }
    } catch (e) {
      return { configured: true, fingerprint, ok: false, error: e.message }
    } finally { clearTimeout(t) }
  }

  return { configured, capabilities, describe, findAddress, findStreet, parcelAt, buildingsIn, elevation, heightProfile, aerialTile, layers, attribution: ATTRIBUTION }
}

// ---------------- pure helpers ----------------
const ROAD_TYPES = { street: 'Street', st: 'Street', road: 'Road', rd: 'Road', avenue: 'Avenue', ave: 'Avenue', drive: 'Drive', dr: 'Drive', place: 'Place', pl: 'Place', crescent: 'Crescent', cres: 'Crescent', terrace: 'Terrace', tce: 'Terrace', highway: 'Highway', hwy: 'Highway', lane: 'Lane', ln: 'Lane', close: 'Close', cl: 'Close', way: 'Way', grove: 'Grove', gr: 'Grove', parade: 'Parade', court: 'Court', ct: 'Court', rise: 'Rise', glen: 'Glen', heights: 'Heights', boulevard: 'Boulevard', square: 'Square', mews: 'Mews', loop: 'Loop', view: 'View', quay: 'Quay', track: 'Track' }
/**
 * A street with no house number: "Royton Avenue", "Fredrica Crescent, Milldale". Needs a road type, so a suburb
 * alone ("Manukau") or junk ("Ssss") is not a street. Returns { road, suburb } or null. Pure.
 */
export function parseStreetOnly(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (!s || /\d/.test(s.split(',')[0])) return null
  const [first, ...rest] = s.split(',').map((x) => x.trim())
  const m = /^([A-Za-z' .-]+?)\s+([A-Za-z]+)\.?$/.exec(first)
  if (!m || !ROAD_TYPES[m[2].toLowerCase()]) return null
  const suburb = rest.join(', ').replace(/\b(auckland|new zealand|nz)\b/gi, '').replace(/\b\d{4}\b/g, '').replace(/^[, ]+|[, ]+$/g, '').split(',')[0].trim() || null
  return { road: `${m[1].trim()} ${ROAD_TYPES[m[2].toLowerCase()]}`.replace(/\b\w/g, (c) => c.toUpperCase()), suburb }
}

/** The address to price when only the street is known: a house (not a unit) from the middle of the street. Pure. */
export function typicalOnStreet(candidates = []) {
  const houses = candidates.filter((c) => !c.unit && c.lat != null)
  const pool = (houses.length ? houses : candidates.filter((c) => c.lat != null)).slice().sort((a, b) => (a.number || 0) - (b.number || 0))
  return pool.length ? pool[Math.floor(pool.length / 2)] : null
}

export function parseNzAddress(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  const m = /^(?:(?:unit|flat|apt|apartment)\s*([0-9A-Za-z]+)\s+|([0-9A-Za-z]+)\s*[\/-]\s*)?(\d+)\s*([A-Za-z]?)\s+([A-Za-z' .-]+?)\s*(?:,|$)\s*(.*)$/i.exec(s)
  if (!m) return null
  const unit = m[1] || m[2] || null
  const rest = (m[6] || '').replace(/\b(auckland|new zealand|nz)\b/gi, '').replace(/\b\d{4}\b/g, '').replace(/[, ]+$/, '').trim()
  const suburb = rest.split(',')[0].trim() || null
  const road = m[5].trim().replace(/\s+(st|rd|ave|dr|pl|cres|tce|hwy|ln|cl|way|gr)\.?$/i, (x, suf) => ' ' + ({ st: 'Street', rd: 'Road', ave: 'Avenue', dr: 'Drive', pl: 'Place', cres: 'Crescent', tce: 'Terrace', hwy: 'Highway', ln: 'Lane', cl: 'Close', way: 'Way', gr: 'Grove' }[suf.toLowerCase()] || suf))
  return { unit, number: m[3], suffix: m[4] || null, road, suburb }
}

export function outerRing(geometry) {
  if (!geometry) return null
  if (geometry.type === 'Polygon') return geometry.coordinates[0]
  if (geometry.type === 'MultiPolygon') return geometry.coordinates.map((p) => p[0]).sort((a, b) => Math.abs(ringArea(b)) - Math.abs(ringArea(a)))[0]
  return null
}
function ringArea(ring) {
  // Spherical polygon area (Chamberlain & Duquette), ring of [lng,lat].
  const n = ring.length
  if (n < 3) return 0
  const rad = Math.PI / 180
  let sum = 0
  for (let i = 0; i < n; i++) {
    const [l1, p1] = ring[i], [l2, p2] = ring[(i + 1) % n]
    if (l1 === l2 && p1 === p2) continue
    sum += (l2 - l1) * rad * (2 + Math.sin(p1 * rad) + Math.sin(p2 * rad))
  }
  return sum * R * R / 2
}
export function haversineM(a, b) {
  const rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}
/** Geodesic area and perimeter of a [lng,lat] ring (same method as the TurnKey Google Earth extension). */
export function measureRing(ringIn) {
  const ring = ringIn.slice()
  if (ring.length > 1 && ring[0][0] === ring.at(-1)[0] && ring[0][1] === ring.at(-1)[1]) ring.pop()
  if (ring.length < 3) return null
  let perimeter = 0
  for (let i = 0; i < ring.length; i++) { const a = ring[i], b = ring[(i + 1) % ring.length]; perimeter += haversineM({ lng: a[0], lat: a[1] }, { lng: b[0], lat: b[1] }) }
  const cx = ring.reduce((t, p) => t + p[0], 0) / ring.length, cy = ring.reduce((t, p) => t + p[1], 0) / ring.length
  return { areaM2: Math.round(Math.abs(ringArea(ring)) * 10) / 10, perimeterM: Math.round(perimeter * 10) / 10, centroid: { lng: cx, lat: cy }, vertices: ring.length }
}
export function pointInRing(lat, lng, ring) {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j]
    if (((yi > lat) !== (yj > lat)) && (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi)) inside = !inside
  }
  return inside
}
export function samplePoints(ring, n = 7) {
  const lngs = ring.map((p) => p[0]), lats = ring.map((p) => p[1])
  const minX = Math.min(...lngs), maxX = Math.max(...lngs), minY = Math.min(...lats), maxY = Math.max(...lats)
  const out = []
  const grid = Math.ceil(Math.sqrt(n * 4))
  for (let i = 0; i < grid && out.length < n * 3; i++) for (let j = 0; j < grid; j++) {
    const lng = minX + (maxX - minX) * (i + 0.5) / grid, lat = minY + (maxY - minY) * (j + 0.5) / grid
    if (pointInRing(lat, lng, ring)) out.push({ lat, lng })
  }
  // Spread: take every k-th to get ~n well-distributed interior points.
  const k = Math.max(1, Math.floor(out.length / n))
  return out.filter((_, i) => i % k === 0).slice(0, n)
}
export function toWkt(geometry) {
  const ring = outerRing(geometry)
  return `POLYGON((${ring.map((p) => `${p[0]} ${p[1]}`).join(', ')}))`
}
export function tileXY(lat, lng, z) {
  const n = 2 ** z
  const x = Math.floor((lng + 180) / 360 * n)
  const latRad = lat * Math.PI / 180
  const y = Math.floor((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n)
  return { x, y }
}
export function metresPerPixel(lat, z) { return 156543.03 * Math.cos(lat * Math.PI / 180) / 2 ** z }

/** Levenshtein distance, small strings only. */
export function editDistance(a, b) {
  a = String(a).toLowerCase(); b = String(b).toLowerCase()
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  return d[a.length][b.length]
}

/** Street names close to what was typed: the name part within two edits, the type (Avenue/Road) ignored. */
export function closeStreets(typed, names) {
  const core = (n) => String(n || '').toLowerCase().replace(/\b(street|road|avenue|drive|place|crescent|terrace|highway|lane|close|way|grove|court|parade|rise|heights)\b/g, '').replace(/[^a-z]/g, '')
  const t = core(typed)
  const out = new Set()
  if (t.length < 4) return out
  const scored = [...new Set(names.filter(Boolean))].map((n) => [n, editDistance(t, core(n))]).filter(([, dist]) => dist <= 2)
  const best = Math.min(...scored.map(([, dist]) => dist))
  for (const [n, dist] of scored) if (dist === best) out.add(n)
  return out
}
