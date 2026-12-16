// Email reading without a model. It recognises only what can be recognised
// safely: spam-ish and escalation keywords (shared with the LLM path), and a
// brand-new enquiry. It never infers acceptance, slot choice, scope changes or
// answers from prose; those come from the secure forms (quote page, slot and
// clarification links). Anything else in an active journey goes to a person.
import { deterministicSignals, stripQuoted } from './emailAssistant.js'
import { detectObjection } from './objections.js'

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
  // A quoted customer pushing back in a recognisable way gets Nova's own reply for that objection
  // (drafted for approval in Draft mode). Only the objection is read; nothing else in the email is interpreted.
  if (['quote_sent', 'quoting'].includes(journey.state)) {
    const ob = detectObjection(text)
    // Before any work is done, 'not happy with our guy' or 'could you do it cheaper' is pushback on the
    // quote, not a complaint or a discount to grant: those two keyword flags are dropped; refund,
    // damage and commercial still go to a person.
    if (ob) return { ...base, category: 'objection', objection: ob, confidence: 0.75, summary: `${ob.label}: ${base.summary}`, escalations: base.escalations.filter((e) => !['complaint', 'discount'].includes(e)) }
  }
  // A reply inside an active journey cannot be read safely without a model.
  return { ...base, category: 'general', confidence: 0.5, escalations: [...new Set([...base.escalations, 'needs_review'])], summary: `Reply needs a person to read it (automated reading is off): ${base.summary}` }
}
