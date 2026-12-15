// Reusable property assessments keyed by a canonical property id.
//
// An assessment is measurements and evidence only (outline source, imagery
// date, verification, confidence, per-service quantities). It never carries a
// price: every run prices the reused quantities with the business's current
// pricing_config, so a cached measurement can never replace current pricing.
//
// Reuse rules
//   - same business and property key, not superseded
//   - covers every requested service with a quantity whose status is
//     measured, inferred or customer_reported (unknown quantities never satisfy)
//   - storeys known when house_wash / windows / gutter are requested
//   - younger than MAX_AGE_DAYS unless a person verified it (then VERIFIED_MAX_AGE_DAYS)
//   - evidence hash unchanged when the caller already has fresh evidence
// Invalidation: supersede(propertyKey, reason) when the property, scope or
// evidence changes; a new assessment always supersedes older ones for the key.
import crypto from 'node:crypto'
import { parseNzAddress } from './linz.js'

export const MAX_AGE_DAYS = 365
export const VERIFIED_MAX_AGE_DAYS = 3 * 365
const STOREY_SERVICES = ['house_wash', 'windows', 'gutter', 'spider']
const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }

/** Canonical property key: the LINZ address id when known, else the normalised address. */
export function propertyKey({ linzAddressId, address }) {
  if (linzAddressId) return `linz:${linzAddressId}`
  const p = parseNzAddress(address || '')
  if (p) return `addr:${[p.unit, p.number + (p.suffix || ''), p.road, p.suburb].filter(Boolean).join('|').toLowerCase().replace(/\s+/g, ' ')}`
  return `addr:${String(address || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`
}

/** Stable hash of the evidence an assessment was built from (outline geometry, source, answers). */
export function evidenceHash(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts, (k, v) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v))).digest('hex').slice(0, 32)
}

export function createPropertyCache({ db, now = () => Date.now() }) {
  const iso = () => new Date(now()).toISOString()

  /** Latest live assessment for the key, or null. */
  async function latest(businessId, key) {
    if (!db) return null
    const rows = await unwrap(db.from('ai_property_assessments').select('*').eq('business_id', businessId).eq('property_key', key).is('superseded_at', null).order('created_at', { ascending: false }).limit(1))
    return rows?.[0] || null
  }

  /** Why a saved assessment cannot be reused for this request, or null when it can. */
  function unsuitable(row, { requested = [], evidenceHash: fresh = null } = {}) {
    if (!row) return 'none'
    const ageDays = (now() - Date.parse(row.created_at)) / 86400000
    const maxAge = row.verified_at ? VERIFIED_MAX_AGE_DAYS : MAX_AGE_DAYS
    if (ageDays > maxAge) return `older than ${maxAge} days`
    if (fresh && row.evidence_hash && fresh !== row.evidence_hash) return 'evidence changed'
    const q = row.quantities || {}
    const missing = requested.filter((s) => !q[s] || q[s].quantity == null || !['measured', 'inferred', 'customer_reported'].includes(q[s].status))
    if (missing.length) return `no measured quantity for ${missing.join(', ')}`
    const storeys = row.attributes?.storeys
    if (requested.some((s) => STOREY_SERVICES.includes(s)) && (!storeys || storeys.status === 'unknown')) return 'storeys unknown'
    return null
  }

  /** A reusable assessment for the request, with the reason when none fits. */
  async function findReusable({ businessId, key, requested, evidenceHash: fresh }) {
    const row = await latest(businessId, key)
    const why = unsuitable(row, { requested, evidenceHash: fresh })
    return why ? { hit: false, reason: why, row } : { hit: true, row }
  }

  /** Persist a new assessment and supersede the previous one for the key. */
  async function save({ businessId, key, address, assessment, measurementSource, imageryDate, evidenceHash: hash, confidence, scope, verified = null }) {
    if (!db) return null
    const prev = await latest(businessId, key)
    const row = {
      business_id: businessId, property_key: key, address, lat: assessment.lat ?? null, lng: assessment.lng ?? null,
      linz_address_id: assessment.propertyMatch?.addressId || null, parcel_id: assessment.parcel?.id || null, measurement_id: assessment.assessmentId || null,
      attributes: stripPrices(assessment.attributes || {}), quantities: stripPrices(assessment.quantities || {}), scope_services: scope || Object.keys(assessment.quantities || {}),
      sources: assessment.sources || [], measurement_source: measurementSource, imagery_date: imageryDate ? String(imageryDate).slice(0, 10) : null,
      evidence_hash: hash, confidence: confidence ?? null, verified_at: verified?.at || null, verified_by: verified?.by || null,
    }
    const saved = await unwrap(db.from('ai_property_assessments').insert(row).select('*').single())
    if (prev) await unwrap(db.from('ai_property_assessments').update({ superseded_at: iso(), superseded_reason: 'replaced by a newer assessment' }).eq('id', prev.id).eq('business_id', businessId))
    return saved
  }

  /** Invalidate every live assessment for the key (property, scope or evidence changed). */
  async function supersede({ businessId, key, reason }) {
    if (!db) return 0
    const rows = await unwrap(db.from('ai_property_assessments').update({ superseded_at: iso(), superseded_reason: reason }).eq('business_id', businessId).eq('property_key', key).is('superseded_at', null).select('id'))
    return rows?.length || 0
  }

  /** Record that a person verified the live assessment (e.g. storeys read in Google Earth). */
  async function markVerified({ businessId, key, by = null, note = null }) {
    const row = await latest(businessId, key)
    if (!row) return null
    const attributes = note ? { ...row.attributes, verification_note: { value: note, status: 'customer_reported', source: 'manual' } } : row.attributes
    return unwrap(db.from('ai_property_assessments').update({ verified_at: iso(), verified_by: by, attributes }).eq('id', row.id).eq('business_id', businessId).select('*').single())
  }

  return { latest, findReusable, unsuitable, save, supersede, markVerified }
}

/** Defensive: an assessment never stores prices, even if a caller passed quote data in. */
function stripPrices(obj) {
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    if (/price|cost|margin|total|gst/i.test(k)) continue
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([kk]) => !/price|cost|margin|total|gst/i.test(kk))) : v
  }
  return out
}
