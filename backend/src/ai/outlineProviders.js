// Building-outline and geocoding providers that need no LINZ key, used by the
// property assessor alongside (or instead of) the LINZ Data Service:
//   arcgis_linz_outlines  LINZ NZ Building Outlines mirrored on ArcGIS Online
//                         (same CC BY 4.0 dataset; point + distance query, no key)
//   osm_overpass          OpenStreetMap building ways (ODbL; attribution kept)
//   nominatim             OpenStreetMap geocoder (1 request/second policy)
// Every provider returns the shape linz.buildingsIn returns, plus `source`,
// so the assessor can treat them as one ranked list. Measurements come from
// measureRing on the returned geometry: the same geodesic maths as LINZ.
import { measureRing, outerRing } from './linz.js'

export const ARCGIS_LINZ_OUTLINES = 'https://services.arcgis.com/xdsHIIxuCWByZiCB/arcgis/rest/services/LINZ_NZ_Building_Outlines/FeatureServer/0/query'
export const OVERPASS_URL = process.env.OVERPASS_URL || 'https://overpass-api.de/api/interpreter'
export const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search'
const UA = 'TurnKey-Duet/1.0 (property measurement; contact via turnkeycrm.net)'

async function getJson(fetchImpl, url, opts = {}, timeoutMs = 12000) {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const r = await fetchImpl(url, { ...opts, headers: { accept: 'application/json', 'user-agent': UA, ...(opts.headers || {}) }, signal: ctl.signal })
    const text = await r.text()
    if (!r.ok) throw Object.assign(new Error(`${new URL(url).host} request failed (${r.status})`), { code: 'PROVIDER_HTTP', status: r.status })
    try { return JSON.parse(text) } catch { throw Object.assign(new Error(`${new URL(url).host} returned a non-JSON body`), { code: 'PROVIDER_BODY' }) }
  } finally { clearTimeout(t) }
}

function fromRing(ring, props, source) {
  const m = ring ? measureRing(ring) : null
  if (!m) return null
  return { ...props, footprintM2: m.areaM2, perimeterM: m.perimeterM, centroid: m.centroid, ring, source }
}

/** LINZ building outlines via the ArcGIS Online mirror. */
export function createArcgisOutlines({ fetchImpl = globalThis.fetch, url = ARCGIS_LINZ_OUTLINES, timeoutMs = 12000 } = {}) {
  return {
    name: 'arcgis_linz_outlines', attribution: 'LINZ NZ Building Outlines (CC BY 4.0), via ArcGIS Online',
    async buildingsNear(lat, lng, radiusM = 40) {
      const q = new URLSearchParams({ f: 'geojson', geometry: JSON.stringify({ x: lng, y: lat, spatialReference: { wkid: 4326 } }), geometryType: 'esriGeometryPoint', inSR: '4326', spatialRel: 'esriSpatialRelIntersects', distance: String(radiusM), units: 'esriSRUnit_Meter', outFields: '*', outSR: '4326' })
      const d = await getJson(fetchImpl, `${url}?${q}`, {}, timeoutMs)
      if (d.error) throw Object.assign(new Error(`ArcGIS error ${d.error.code || ''}`.trim()), { code: 'PROVIDER_HTTP' })
      return (d.features || []).map((f) => fromRing(outerRing(f.geometry), { buildingId: String(f.properties?.building_id ?? f.id), name: f.properties?.name || null, use: f.properties?.use || null, suburb: f.properties?.suburb_locality || null, captureDate: f.properties?.capture_source_from || f.properties?.last_modified || null, captureSource: 'LINZ (ArcGIS mirror)' }, 'arcgis_linz_outlines')).filter(Boolean)
    },
  }
}

/** OpenStreetMap building ways around a point. */
export function createOverpassOutlines({ fetchImpl = globalThis.fetch, url = OVERPASS_URL, timeoutMs = 25000 } = {}) {
  return {
    name: 'osm_overpass', attribution: '© OpenStreetMap contributors (ODbL)',
    async buildingsNear(lat, lng, radiusM = 40) {
      const q = `[out:json][timeout:20];way["building"](around:${Math.round(radiusM)},${lat},${lng});out geom;`
      const d = await getJson(fetchImpl, url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(q) }, timeoutMs)
      return (d.elements || []).filter((e) => e.type === 'way' && Array.isArray(e.geometry) && e.geometry.length >= 4)
        .map((e) => fromRing(e.geometry.map((p) => [p.lon, p.lat]), { buildingId: `osm:${e.id}`, name: e.tags?.name || null, use: e.tags?.building || null, suburb: null, captureDate: e.timestamp || null, captureSource: 'OpenStreetMap', levels: e.tags?.['building:levels'] ? Number(e.tags['building:levels']) : null }, 'osm_overpass')).filter(Boolean)
    },
  }
}

/** Nominatim geocoder: one candidate list, NZ only. Respect the 1 req/s policy via the rate limiter the caller wraps fetch with. */
export function createNominatimGeocoder({ fetchImpl = globalThis.fetch, url = NOMINATIM_URL, timeoutMs = 12000 } = {}) {
  return {
    name: 'nominatim', attribution: '© OpenStreetMap contributors (ODbL)',
    async geocode(address) {
      const q = new URLSearchParams({ format: 'jsonv2', limit: '5', countrycodes: 'nz', addressdetails: '1', q: String(address) })
      const rows = await getJson(fetchImpl, `${url}?${q}`, {}, timeoutMs)
      return (Array.isArray(rows) ? rows : []).map((r) => ({ lat: Number(r.lat), lng: Number(r.lon), full: r.display_name, type: r.type, osmType: r.osm_type, houseNumber: r.address?.house_number || null, road: r.address?.road || null, suburb: r.address?.suburb || r.address?.neighbourhood || null, precise: !!r.address?.house_number || ['house', 'building'].includes(r.type) }))
    },
  }
}

/**
 * Google Earth camera URLs for one visual assessment pass: top-down plus four
 * oblique elevations. Used only when no measured or saved answer exists; the
 * person (or Claude in a browser) reads storeys from these views in one go.
 */
export function assessmentPassViews(lat, lng) {
  const base = (alt, dist, heading, tilt) => `https://earth.google.com/web/@${lat},${lng},${alt}a,${dist}d,35y,${heading}h,${tilt}t,0r/data=CgRCAggBQgIIAA`
  return [
    { view: 'top_down', purpose: 'outline and roof plan', url: base(25, 45, 0, 0) },
    { view: 'north_elevation', purpose: 'storeys, cladding', url: base(22, 60, 180, 70) },
    { view: 'east_elevation', purpose: 'storeys, split level', url: base(22, 60, 270, 70) },
    { view: 'south_elevation', purpose: 'storeys, decks', url: base(22, 60, 0, 70) },
    { view: 'west_elevation', purpose: 'storeys, access', url: base(22, 60, 90, 70) },
  ]
}
