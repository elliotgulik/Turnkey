// Email reading without a model. It recognises only what can be recognised
// safely: spam-ish and escalation keywords (shared with the LLM path), and a
// brand-new enquiry. It never infers acceptance, slot choice, scope changes or
// answers from prose; those come from the secure forms (quote page, slot and
// clarification links). Anything else in an active journey goes to a person.
import { deterministicSignals, stripQuoted } from './emailAssistant.js'

const AUTO_REPLY = /^(auto(matic)?[- ]?reply|out of (the )?office|automatic response|delivery status notification|undeliverable)/i

export function deterministicTriage({ subject = '', bodyText = '', journey = { state: 'new' } }) {
  const text = stripQuoted(bodyText || '')
  const sig = deterministicSignals(`${subject}\n${text}`)
  const base = { confidence: 0.6, summary: (subject || text.split('\n')[0] || 'Email').slice(0, 120), extracted: {}, missingFields: [], injectionSuspected: sig.injection, escalations: [...sig.escalations], reply: {}, answers: {}, deterministic: true, model: null, usage: null }
  if (AUTO_REPLY.test(subject || '') || AUTO_REPLY.test(text)) return { ...base, category: 'spam', confidence: 0.9, summary: 'Automatic reply' }
  if (sig.injection) return { ...base, category: 'other', escalations: [...new Set([...base.escalations, 'prompt_injection'])] }
  if (['new', 'identified'].includes(journey.state) || !journey.state) {
    // A first email: the journey will ask for address and services through the intake link.
    return { ...base, category: 'new_enquiry', confidence: 0.7, missingFields: ['property_address', 'services'] }
  }
  // A reply inside an active journey cannot be read safely without a model.
  return { ...base, category: 'general', confidence: 0.5, escalations: [...new Set([...base.escalations, 'needs_review'])], summary: `Reply needs a person to read it (automated reading is off): ${base.summary}` }
}
