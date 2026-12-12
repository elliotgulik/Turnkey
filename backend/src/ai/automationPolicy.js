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

export const DEFAULT_RULES = Object.freeze({
  assistedMinConfidence: 0.9,
  autonomousMinConfidence: 0.8,
  // Assisted mode may only act alone on these email categories.
  assistedCategories: ['new_enquiry', 'quote_request', 'service_question', 'general'],
  autonomousCategories: ['new_enquiry', 'quote_request', 'service_question', 'general', 'quote_acceptance', 'booking_request', 'reschedule_request', 'pricing_question'],
  maxAutoQuoteInclGst: 1500,
  maxAutoBookingValueInclGst: 1500,
  autoBookCommercial: false,
})

// Always go to a human, in every mode.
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
  const esc = [...new Set(p.escalations || [])]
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
