// Secure clarification and slot-selection forms. A token is a 192-bit random
// URL-safe string stored in ai_clarifications with the exact items asked, so
// the public page can only answer what Duet asked, for one journey, until it
// expires or is answered. Answers are customer-reported, never verified.
import { randomBytes } from 'node:crypto'

const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }
export const CLARIFY_TTL_DAYS = 14

export const FIELD_SPECS = Object.freeze({
  property_address: { type: 'text', label: 'Full property address', hint: 'Number, street and suburb', required: true, maxLength: 200 },
  unit: { type: 'text', label: 'Unit or flat number (if any)', required: false, maxLength: 20 },
  services: { type: 'multi', label: 'Services you would like quoted', required: true, options: ['house_wash', 'roof_treatment', 'driveway', 'deck', 'fence', 'gutter', 'windows', 'spider', 'solar', 'other'] },
  storeys: { type: 'single', label: 'How many storeys is the house?', required: true, options: ['one', 'two', 'three_plus', 'split', 'unsure'] },
  rear_lower_level: { type: 'single', label: 'Does the back of the house have a lower level that is not visible from the street?', required: true, options: ['no', 'yes', 'unsure'] },
  access: { type: 'multi', label: 'Anything that affects access?', required: false, options: ['steep_driveway', 'locked_gate', 'dogs', 'no_outside_tap', 'no_parking', 'none'] },
  detached_buildings: { type: 'single', label: 'Is there a detached garage or sleepout to include?', required: false, options: ['no', 'yes'] },
  perimeter_m: { type: 'number', label: 'Approximate distance around the outside of the house (metres)', required: false, min: 10, max: 400 },
  footprint_m2: { type: 'number', label: 'Approximate roof area (square metres)', required: false, min: 20, max: 2000 },
  preferred_times: { type: 'text', label: 'Preferred days or times', required: false, maxLength: 200 },
  slot: { type: 'single', label: 'Pick a time', required: true, options: [] }, // options filled per form
  notes: { type: 'text', label: 'Anything else we should know?', required: false, maxLength: 1000 },
})

/** Items the journey asks (keys, optional question text) become form fields; storey questions also ask about the rear. */
export function fieldsForItems(items = []) {
  const keys = []
  for (const it of items) {
    const k = it.key === 'photos' ? null : it.key
    if (!k || !FIELD_SPECS[k]) continue
    keys.push(k)
    if (k === 'storeys') keys.push('rear_lower_level')
    if (k === 'property_address') keys.push('unit')
  }
  return [...new Set(keys)].map((key) => ({ key, ...FIELD_SPECS[key], question: items.find((i) => i.key === key)?.question || undefined }))
}

/** Validate submitted answers against the form's fields. Unknown keys are dropped; bad values throw. Returns clean answers. */
export function validateAnswers(fields, raw = {}) {
  const out = {}
  const errors = []
  for (const f of fields) {
    const v = raw[f.key]
    const empty = v == null || v === '' || (Array.isArray(v) && !v.length)
    if (empty) { if (f.required) errors.push(`${f.label} is required`); continue }
    if (f.type === 'text') { const s = String(v).trim().slice(0, f.maxLength || 500); if (f.key === 'property_address' && !/\d/.test(s)) errors.push('The address needs a street number'); else out[f.key] = s }
    else if (f.type === 'number') { const n = Number(String(v).replace(/[^\d.]/g, '')); if (!Number.isFinite(n) || (f.min != null && n < f.min) || (f.max != null && n > f.max)) errors.push(`${f.label} must be a number between ${f.min} and ${f.max}`); else out[f.key] = n }
    else if (f.type === 'single') { const s = String(v); if (!(f.options || []).map(String).includes(s)) errors.push(`${f.label}: pick one of the options`); else out[f.key] = f.key === 'slot' ? Number(s) : s }
    else if (f.type === 'multi') { const xs = (Array.isArray(v) ? v : [v]).map(String).filter((x) => (f.options || []).includes(x)); if (!xs.length && f.required) errors.push(`${f.label}: pick at least one`); else if (xs.length) out[f.key] = xs }
  }
  if (errors.length) throw Object.assign(new Error(errors.join('. ')), { status: 400, code: 'INVALID_ANSWERS', errors })
  return out
}

/** Customer-reported storey answers as the text the storey assessor already parses. */
export function storeyAnswerText(answers = {}) {
  const s = answers.storeys, rear = answers.rear_lower_level
  if (!s || s === 'unsure') return rear === 'yes' ? 'lower level at the back' : null
  const front = s === 'one' ? 'single storey' : s === 'two' ? 'two storey' : s === 'three_plus' ? 'three storey' : 'split level'
  return rear === 'yes' ? `${front} at the front with a lower level at the back` : s === 'split' ? 'split level' : `${front} on every side`
}

export function createClarifications({ db, now = () => Date.now(), publicOrigin }) {
  const iso = (t = now()) => new Date(t).toISOString()
  function url(token) { return `${String(publicOrigin || '').replace(/\/$/, '')}/clarify.html?t=${token}` }

  async function create({ businessId, journeyId, purpose = 'details', items = [], slots = null }) {
    let fields = fieldsForItems(items)
    if (purpose === 'slots') fields = [{ key: 'slot', ...FIELD_SPECS.slot, options: (slots || []).map((s) => String(s.option)), slots: (slots || []).map((s) => ({ option: s.option, label: s.label })) }, { key: 'preferred_times', ...FIELD_SPECS.preferred_times, label: 'None of these suit? Tell us when works' }]
    const token = randomBytes(24).toString('base64url')
    await unwrap(db.from('ai_clarifications').insert({ token, business_id: businessId, journey_id: journeyId, purpose, fields, expires_at: iso(now() + CLARIFY_TTL_DAYS * 86400000) }).select('token'))
    return { token, url: url(token), fields }
  }

  async function read(token) {
    const row = await unwrap(db.from('ai_clarifications').select('token,business_id,journey_id,purpose,fields,expires_at,answered_at,business:businesses!ai_clarifications_business_id_fkey(name)').eq('token', String(token)).maybeSingle())
    if (!row) throw Object.assign(new Error('This link is not valid'), { status: 404 })
    const expired = Date.parse(row.expires_at) < now()
    return { token: row.token, purpose: row.purpose, fields: row.fields, businessName: row.business?.name || 'Nova Exterior', answered: !!row.answered_at, expired, journeyId: row.journey_id, businessId: row.business_id }
  }

  /** Validate and store answers once; returns the clean answers for the engine. A second submit is rejected. */
  async function answer(token, raw) {
    const form = await read(token)
    if (form.expired) throw Object.assign(new Error('This link has expired. Please reply to our email instead.'), { status: 410 })
    if (form.answered) throw Object.assign(new Error('These details have already been sent. Thank you.'), { status: 409 })
    const answers = validateAnswers(form.fields, raw)
    const rows = await unwrap(db.from('ai_clarifications').update({ answers, answered_at: iso() }).eq('token', token).is('answered_at', null).select('token'))
    if (!rows.length) throw Object.assign(new Error('These details have already been sent. Thank you.'), { status: 409 })
    return { ...form, answers }
  }

  return { create, read, answer, url }
}
