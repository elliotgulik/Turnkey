// Turns a TurnKey lead (a jobs row with status 'new', plus its customer row)
// into the shape the journey engine starts from, and checks the shared secret
// the Supabase trigger sends. Pure functions, so the webhook route stays thin.
import crypto from 'node:crypto'
import { classifyLine, isKnownService } from './serviceTaxonomy.js'

// Booking-page service ids -> canonical taxonomy keys.
const ID_MAP = Object.freeze({
  housewash: 'house_wash', house_wash: 'house_wash', house: 'house_wash',
  rooftreatment: 'roof_treatment', roof_treatment: 'roof_treatment', roof: 'roof_treatment',
  driveway: 'driveway', paths: 'driveway', deck: 'deck', fence: 'fence',
  gutter: 'gutter', gutters: 'gutter', windows: 'windows', window: 'windows',
  spider: 'spider', solar: 'solar', commercial: 'commercial',
})

// Lead forms put several services in one answer ("House, roof", "House deck fences carport",
// "Windows/outside of house"). Each part is classified on its own and every service named counts;
// a bare "house", "home" or "full exterior" is the house wash. Unplaceable parts are dropped.
const HOUSE_WORDS = /\bhouse\b|\bhome\b|full exterior|whole exterior|exterior of|outside of (the )?(house|home)|\btownhouse\b/i
const SERVICE_WORDS = /\b(roof|moss|gutters?|windows?|solar|spider|decks?|fenc\w*|driveways?|paths?|patio|concrete|carport|paving|pavers)\b/i
export function servicesInText(text) {
  const out = []
  const add = (k) => { if (k && isKnownService(k) && k !== 'other' && !out.includes(k)) out.push(k) }
  const parts = String(text || '').split(/[,;&+\n\/]|\band\b|\bplus\b/i).map((x) => x.trim()).filter(Boolean)
  for (const part of parts) {
    // A part naming several services with no separator ("House deck fences carport") is read word by word.
    const words = SERVICE_WORDS.test(part) && part.split(/\s+/).length > 1 && !/wash|clean|treat/i.test(part) ? part.split(/\s+/) : [part]
    for (const w of words) {
      if (HOUSE_WORDS.test(w)) add('house_wash')
      const c = classifyLine(w)
      if (c.service !== 'unknown' && c.service !== 'other' && c.confidence >= 0.7) add(c.service)
    }
  }
  return out
}

// Elliot (21 Dec 2026): "full exterior clean" and the like is vague. Quote the house wash plus every
// other service we can see on the property, and say in the email what the house wash alone costs.
const VAGUE_WORDS = /full (exterior|outside|property|house)|whole (exterior|outside|property|house)|complete (exterior|outside)|entire (exterior|outside|property)|exterior clean(ing)?\b(?! of)|outside clean|(clean|wash|do) (the )?(whole|entire) (place|property|house|outside)|everything outside|full clean|general (exterior )?clean|spruce up|tidy up the outside|full (wash|package)/i
export function isVagueRequest(text) {
  const t = String(text || '')
  return VAGUE_WORDS.test(t)
}

/** True when the lead's own words ask for a general exterior clean rather than named services. */
export function vagueScopeFromLead(details = {}) {
  const items = [...(Array.isArray(details.requestedServices) ? details.requestedServices : []), ...(Array.isArray(details.services) ? details.services : [])]
  const text = [...items.map((it) => (typeof it === 'string' ? it : it?.name || it?.label || '')), details.notes, details.message].filter(Boolean).join(' \n ')
  return isVagueRequest(text)
}

/** Canonical services a lead asked for, in the order given, deduplicated. Unknown items are dropped, never guessed. */
export function requestedServicesFromLead(details = {}) {
  const out = []
  const add = (k) => { if (k && isKnownService(k) && k !== 'other' && !out.includes(k)) out.push(k) }
  const items = [...(Array.isArray(details.requestedServices) ? details.requestedServices : []), ...(Array.isArray(details.services) ? details.services : [])]
  for (const it of items) {
    const id = String(it?.service_id || it?.id || it?.key || '').toLowerCase().replace(/[^a-z_]/g, '')
    // The form's free-text box ("roof windows outside and in and house") arrives with one service_id taken
    // from its first word, so the id alone dropped every other service asked for: read the text as well.
    if (ID_MAP[id]) add(ID_MAP[id])
    for (const k of servicesInText(it?.name || it?.label || (typeof it === 'string' ? it : ''))) add(k)
  }
  if (details.windowsRequested === true) add('windows')
  return out
}

/** True for a lead Duet should pick up: a fresh enquiry, not a quote it wrote itself. */
export function isNewLeadJob(job) {
  if (!job) return false
  const status = String(job.status || 'new').toLowerCase()
  if (!['new', 'lead'].includes(status)) return false
  if (job.details?.source === 'duet_ai' || job.details?.duetJourneyId) return false
  return true
}

/** Lead facts for the journey. Customer rows are authoritative over the job snapshot, as in the workspace. */
export function leadFromJob(job) {
  const c = job.customer && (!job.customer_id || job.customer.id === job.customer_id) ? job.customer : {}
  const d = job.details || {}
  const str = (v) => { const s = String(v ?? '').trim(); return s || null }
  const address = [str(c.address) || str(d.address), !/auckland/i.test(String(c.address || d.address || '')) ? str(c.suburb) || str(d.suburb) : null].filter(Boolean).join(', ') || null
  const submitted = d.requestSubmittedAt ? new Date(Number(d.requestSubmittedAt) || d.requestSubmittedAt).toISOString() : null
  return {
    id: job.id, businessId: job.business_id, customerId: job.customer_id || c.id || null, status: job.status || 'new',
    name: str(c.name) || str(d.name), email: str(c.email) || str(d.email), phone: str(c.phone) || str(d.phone), address,
    source: str(c.source) || str(d.source) || str(d.importedFrom) || 'online form', notes: str(d.notes) || str(c.notes),
    requested: requestedServicesFromLead(d), vague: vagueScopeFromLead(d) || isVagueRequest(c.notes), submittedAt: submitted || job.created_at || null, propertyDetails: d.propertyDetails && typeof d.propertyDetails === 'object' ? d.propertyDetails : null,
  }
}

/** Constant-time comparison of the trigger's secret header against the stored one. */
export function verifyWebhookSecret(provided, expected) {
  if (!provided || !expected) return false
  const a = crypto.createHash('sha256').update(String(provided)).digest()
  const b = crypto.createHash('sha256').update(String(expected)).digest()
  return crypto.timingSafeEqual(a, b)
}
