// Single gate every AI action passes through before anything leaves Duet.
// Pure function: easy to test and reason about.

export const AUTOMATIONS = Object.freeze([
  ['email_assistant', 'AI Email Assistant'],
  ['auto_booking', 'Automatic Booking'],
  ['property_measurement', 'Property Measurement'],
  ['duration_prediction', 'Job Duration Prediction'],
  ['quote_generation', 'AI Quote Generation'],
  ['quote_followups', 'Quote Follow-ups'],
  ['schedule_optimisation', 'Schedule Optimisation'],
  ['ml_training', 'Machine Learning Training'],
])
export const AUTOMATION_KEYS = AUTOMATIONS.map(([k]) => k)
export const MODES = ['draft', 'assisted', 'autonomous']
/** Steps that send fixed, owner-written wording and need no owner activation of live actions beyond their own Autonomous mode. */
export const ROUTINE_STEPS = Object.freeze(['quote_followup', 'booking_reminder'])

export const DEFAULT_RULES = Object.freeze({
  assistedMinConfidence: 0.9,
  autonomousMinConfidence: 0.8,
  // Price/duration uncertainty (from measurement uncertainty) above this needs a person.
  maxAutoUncertaintyPct: 15,
  // Quotes may only go out alone when the measurement pipeline has demonstrated accuracy on the evaluation set.
  requireValidatedMeasurement: true,
  // Assisted mode may only act alone on these email categories.
  assistedCategories: ['new_enquiry', 'quote_request', 'service_question', 'general'],
  autonomousCategories: ['new_enquiry', 'quote_request', 'service_question', 'general', 'quote_acceptance', 'booking_request', 'reschedule_request', 'pricing_question', 'quote_declined', 'objection'],
  maxAutoQuoteInclGst: 1500,
  maxAutoBookingValueInclGst: 1500,
  autoBookCommercial: false,
})

// Escalations. LOCKED ones cannot be switched off; the rest default on and are
// configurable per business (ai_global_controls.escalation_rules).
// A price under the job's own cost is always a person's call; missing the target margin is the owner's to switch off
// (Elliot, 21 Dec 2026: effort pricing is his chosen pricing, so the margin target only flags when he says so).
export const LOCKED_ESCALATIONS = Object.freeze(['complaint', 'damage', 'refund', 'prompt_injection', 'below_cost'])
export const FORCED_ESCALATIONS = Object.freeze({
  complaint: 'Customer complaint',
  refund: 'Refund request',
  damage: 'Damage claim',
  negotiation: 'Unusual price negotiation',
  discount: 'Discount not pre-approved',
  uncertain_pricing: 'Uncertain pricing',
  commercial: 'Complex commercial enquiry',
  conflicting_instructions: 'Conflicting customer instructions',
  low_confidence: 'Low-confidence decision',
  prompt_injection: 'Email contains instructions aimed at the assistant',
  below_minimum_margin: 'Price below the minimum margin',
  below_cost: 'Price is below the cost of doing the job',
  cancellation: 'Cancellation',
  payment: 'Payment enquiry',
})

/**
 * @param {object} p
 * @param {{emergency_stop:boolean, shadow_mode:boolean}} p.global
 * @param {{enabled:boolean, mode:string, rules?:object}} p.setting
 * @param {number} p.confidence  0..1
 * @param {string[]} [p.escalations] keys of FORCED_ESCALATIONS
 * @param {string} [p.category]     email category, when relevant
 * @param {number} [p.valueInclGst]
 * @returns {{action:'blocked'|'approve'|'shadow'|'execute', reasons:string[], priority:string}}
 */
export function decide(p) {
  const reasons = []
  if (p.global?.emergency_stop) return { action: 'blocked', reasons: ['Global emergency stop is on'], priority: 'normal' }
  if (!p.setting?.enabled) return { action: 'blocked', reasons: ['Automation is switched off'], priority: 'normal' }
  const rules = { ...DEFAULT_RULES, ...(p.setting.rules || {}) }
  const mode = MODES.includes(p.setting.mode) ? p.setting.mode : 'draft'
  const rulesOff = p.escalationRules || p.global?.escalation_rules || {}
  const esc = [...new Set(p.escalations || [])].filter((e) => LOCKED_ESCALATIONS.includes(e) || rulesOff[e] !== false)
  const confidence = Number.isFinite(p.confidence) ? p.confidence : 0
  if (confidence < 0.6 && !esc.includes('low_confidence')) esc.push('low_confidence')
  if (esc.length) {
    const urgent = esc.some((e) => ['complaint', 'damage', 'refund'].includes(e))
    return { action: 'approve', reasons: esc.map((e) => FORCED_ESCALATIONS[e] || e), priority: urgent ? 'high' : 'normal' }
  }
  if (mode === 'draft') return { action: 'approve', reasons: ['Draft Only mode'], priority: 'normal' }

  if (mode === 'assisted') {
    if (confidence < rules.assistedMinConfidence) reasons.push(`Confidence ${Math.round(confidence * 100)}% below assisted threshold`)
    if (p.category && !rules.assistedCategories.includes(p.category)) reasons.push(`Assisted mode does not handle "${p.category}" alone`)
  } else {
    if (confidence < rules.autonomousMinConfidence) reasons.push(`Confidence ${Math.round(confidence * 100)}% below autonomous threshold`)
    if (p.category && !rules.autonomousCategories.includes(p.category)) reasons.push(`"${p.category}" is not enabled for autonomous handling`)
  }
  if (Number.isFinite(p.valueInclGst)) {
    const cap = p.kind === 'booking' ? rules.maxAutoBookingValueInclGst : rules.maxAutoQuoteInclGst
    if (p.valueInclGst > cap) reasons.push(`Value $${p.valueInclGst} above the $${cap} automatic limit`)
  }
  if (reasons.length) return { action: 'approve', reasons, priority: 'normal' }
  if (p.global?.shadow_mode) return { action: 'shadow', reasons: ['Shadow mode: recorded what would happen, took no action'], priority: 'low' }
  return { action: 'execute', reasons: [`${mode} mode within business rules`], priority: 'low' }
}

/**
 * The full gate used by the journey engine: decide() plus the live-action
 * switches, uncertainty, validation and spend limits. Pure.
 * @param {object} p  decide() inputs plus: step, uncertaintyPct, measurement:{validationBacked, reliable},
 *                    spend:{monthNzd}, env:{liveLock}, kind ('booking' for the booking cap)
 */
export function gateAction(p) {
  const base = decide(p)
  if (base.action !== 'execute' && base.action !== 'shadow') return base
  const reasons = []
  const rules = { ...DEFAULT_RULES, ...(p.setting?.rules || {}) }
  const g = p.global || {}
  if (p.env?.liveLock) reasons.push('Live actions are locked on this server (AI_LIVE_ACTIONS_LOCK)')
  // Templated routine sends (ServiceM8's own follow-up wording) are cleared by the owner putting that automation in
  // Autonomous mode; the wider live-actions activation is about quotes and bookings (Elliot, 20 Dec 2026).
  if (!g.live_actions_enabled && !ROUTINE_STEPS.includes(p.step)) reasons.push('Live autonomous actions have not been activated by an owner')
  if (g.shadow_mode) reasons.push('Shadow mode is on: actions are recorded, not performed')
  if (Number.isFinite(p.uncertaintyPct) && p.uncertaintyPct > rules.maxAutoUncertaintyPct) reasons.push(`Price/duration uncertainty ±${Math.round(p.uncertaintyPct)}% is above the ${rules.maxAutoUncertaintyPct}% automatic limit`)
  if (['send_quote', 'create_booking'].includes(p.step) && rules.requireValidatedMeasurement && p.measurement && !p.measurement.validationBacked) reasons.push('Measurement accuracy has not been demonstrated on the evaluation set for these services')
  if (p.measurement && p.measurement.reliable === false) reasons.push('A measurement needed for this quote is not reliable enough')
  const limit = Number(g.monthly_spend_limit_nzd)
  if (Number.isFinite(limit) && limit > 0 && Number(p.spend?.monthNzd) >= limit) reasons.push(`Monthly AI spend limit of $${limit} reached`)
  if (reasons.length) return { action: 'approve', reasons, priority: 'normal' }
  return base
}

/**
 * What stands between this business and autonomous operation, as a list the
 * dashboard can show. Pure: pass in what the server knows.
 */
export function readiness(ctx) {
  const g = ctx.global || {}, s = ctx.settings || {}, env = ctx.env || {}
  const items = []
  const add = (key, ok, label, fix, blocking = true) => items.push({ key, ok: !!ok, label, fix, blocking })
  add('emergency_stop', !g.emergency_stop, 'Emergency stop is off', 'Lift the emergency stop on the Duet AI page')
  add('anthropic_key', env.anthropicKey, 'Claude API key is set on the backend', 'Set ANTHROPIC_API_KEY on Render')
  add('sender', ctx.senderConnected, 'A Gmail account is connected for sending', 'Connect Gmail in Connections and choose the sender in Duet AI settings')
  add('servicem8', ctx.servicem8Connected, 'ServiceM8 is connected', 'Connect ServiceM8 in Connections')
  add('staff', (ctx.staffProfiles || 0) > 0, 'Crew profiles exist (skills, independent, roof)', 'Import staff from ServiceM8 on the Duet AI page and set their skills')
  add('linz', env.linzKey, 'LINZ Data Service key is set (addresses, parcels, outlines, LiDAR)', 'Create a free key at data.linz.govt.nz and set LINZ_API_KEY')
  add('basemaps', env.basemapsKey, 'LINZ Basemaps key is set (aerial imagery)', 'Create a free key at basemaps.linz.govt.nz and set LINZ_BASEMAPS_KEY', false)
  add('validation', ctx.validation?.evaluated, 'Measurement accuracy measured on an untouched evaluation set', 'Run the validation set in Machine learning → Validation')
  add('validation_tolerance', ctx.validation?.meetsTolerance, 'Measured accuracy is within the service tolerances', 'Review the validation report; tighten the pipeline or raise tolerances deliberately')
  for (const key of ['email_assistant', 'quote_generation', 'auto_booking', 'schedule_optimisation', 'property_measurement']) {
    const st = s[key] || {}
    add(`enabled:${key}`, st.enabled, `${key.replace(/_/g, ' ')} is switched on`, 'Switch it on in Automations')
    add(`mode:${key}`, st.mode === 'autonomous', `${key.replace(/_/g, ' ')} is in Autonomous mode`, 'Set the mode to Autonomous (owner unlock required)')
  }
  add('shadow', !g.shadow_mode, 'Shadow mode is off', 'Turn off shadow mode in Global settings (owner)')
  add('live', g.live_actions_enabled, 'Live actions activated by an owner', 'Review this list, then activate on the Duet AI page')
  add('lock', !env.liveLock, 'Server lock is not set', 'Remove AI_LIVE_ACTIONS_LOCK from the backend environment')
  const blockers = items.filter((i) => !i.ok && i.blocking)
  return { ready: blockers.length === 0, items, blockers }
}
