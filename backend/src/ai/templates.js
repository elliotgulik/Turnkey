// Deterministic customer messages. Every template is filled only from
// validated journey records; a placeholder with no value is an error, never a
// blank. Businesses may override subject/body per kind in ai_message_templates
// (same placeholders). No model is involved anywhere in this file.

export const TEMPLATE_KINDS = Object.freeze(['acknowledgement', 'questions', 'nudge', 'quote', 'slots', 'confirmation', 'reschedule', 'intake_link'])

const SIGN_OFF = 'Cheers,\n{{sender}}\n{{business}}\n{{phone}}'

export const DEFAULT_TEMPLATES = Object.freeze({
  acknowledgement: {
    subject: 'Thanks for your enquiry, {{first_name}}',
    body: `Hi {{first_name}},

Thanks for getting in touch about {{services}} at {{property_address}}. We have your details and are working on your quote now.

If anything changes, just reply to this email.

${SIGN_OFF}`,
  },
  questions: {
    subject: 'A couple of details for your quote',
    body: `Hi {{first_name}},

Thanks for the enquiry. We would love to help with {{services}}. To price it accurately we need:

{{questions}}

The quickest way is this short form (it takes under a minute):
{{clarify_link}}

Or reply to this email. Photos of the front, back and one side help a lot.

${SIGN_OFF}`,
  },
  intake_link: {
    subject: 'Your Nova Exterior quote',
    body: `Hi {{first_name}},

Thanks for your message. So we can quote you properly, please fill in this short form with the property address and the services you are after:
{{clarify_link}}

It takes under a minute, and we will come back with a price.

${SIGN_OFF}`,
  },
  nudge: {
    subject: 'Still keen to quote your place',
    body: `Hi {{first_name}},

Just following up. We are still keen to quote {{services}} at {{property_address}} and only need:

{{questions}}

{{clarify_link}}

${SIGN_OFF}`,
  },
  quote: {
    subject: 'Your quote from {{business}}: {{total_incl_gst}} incl. GST',
    body: `Hi {{first_name}},

Here is your quote for {{property_address}}:

{{quote_lines}}
Total: {{total_incl_gst}} incl. GST

{{basis}}

You can approve it online here:
{{quote_link}}

Payment is due within 7 days of the job. Cancellations under 24 hours carry a 10% fee.{{quote_notes}}

Any questions, just reply.

${SIGN_OFF}`,
  },
  slots: {
    subject: 'Booking options for {{property_address}}',
    body: `Hi {{first_name}},

Thanks for approving the quote. Here are the next available times (about {{duration}} on site):

{{slot_lines}}

Pick one here:
{{slot_link}}

Times are weather dependent. If it turns, we will text you to rebook.

${SIGN_OFF}`,
  },
  confirmation: {
    subject: 'Booked: {{when}} at {{property_address}}',
    body: `Hi {{first_name}},

You are booked in for {{when}} for {{services}} at {{property_address}}. Total {{total_incl_gst}} incl. GST.

Before we arrive:
{{preparation}}

If the weather turns we will text you to rebook. See you then.

${SIGN_OFF}`,
  },
  reschedule: {
    subject: 'Rebooking {{property_address}}',
    body: `Hi {{first_name}},

No problem, we can move your booking. Here are the next available times:

{{slot_lines}}

Pick one here:
{{slot_link}}

${SIGN_OFF}`,
  },
})

export const QUESTION_TEXT = Object.freeze({
  property_address: 'What is the full street address of the property (number, street and suburb)?',
  services: 'Which services would you like quoted?',
  storeys: 'Is your house one or two storeys on every side, or does it have a lower level at the back? A photo of the rear and any elevated sides will help us quote accurately.',
  perimeter_m: 'Roughly how long is the outside of the house all the way round, in metres?',
  footprint_m2: 'Roughly what is the roof area in square metres?',
  access: 'Is there anything that makes access harder: a steep driveway, locked gates, dogs, or no water tap outside?',
  photos: 'Could you send two or three phone photos: the front, the back and one side?',
})

/** Fill a template. Throws when a placeholder has no value, so a half-filled message is never sent. */
export function renderTemplate(tpl, vars) {
  const missing = []
  const out = String(tpl).replace(/\{\{(\w+)\}\}/g, (_, k) => {
    const v = vars[k]
    if (v === undefined || v === null || v === '') { if (!OPTIONAL.has(k)) missing.push(k); return '' }
    return String(v)
  })
  if (missing.length) throw Object.assign(new Error(`Template is missing: ${[...new Set(missing)].join(', ')}`), { code: 'TEMPLATE_INCOMPLETE', permanent: true, missing })
  return out.replace(/\n{3,}/g, '\n\n').trim()
}
const OPTIONAL = new Set(['quote_notes', 'clarify_link', 'slot_link'])

export const money = (n) => `$${Number(n).toFixed(2).replace(/\.00$/, '')}`
const first = (name) => String(name || '').trim().split(/\s+/)[0] || 'there'

/**
 * @param {object} o
 * @param {object} o.db                      Supabase client (for per-business overrides); may be null
 * @param {Function} o.senderName            async (businessId) => string
 * @param {{name:string, phone:string}} o.business
 * @param {Record<string,string>} o.labels   service key -> label
 * @param {Function} o.prepInstructions      (services) => string[]
 */
export function createTemplateComposer({ db = null, senderName, business = { name: 'Nova Exterior', phone: '022 091 1825' }, labels = {}, prepInstructions = () => [] }) {
  const overrides = new Map()
  async function templateFor(businessId, kind) {
    if (db && !overrides.has(`${businessId}:${kind}`)) {
      const { data } = await db.from('ai_message_templates').select('subject,body').eq('business_id', businessId).eq('kind', kind).eq('enabled', true).maybeSingle().then((r) => r, () => ({ data: null }))
      overrides.set(`${businessId}:${kind}`, data || null)
    }
    return overrides.get(`${businessId}:${kind}`) || DEFAULT_TEMPLATES[kind]
  }
  const label = (s) => labels[s] || String(s).replace(/_/g, ' ')
  const list = (xs) => (xs.length <= 1 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs.at(-1))

  /** Same signature as the LLM composer: (journey, kind, ctx) => { subject, body, needsHuman, template } */
  async function compose(j, kind, ctx = {}) {
    const d = j.data || {}, f = d.facts || {}
    if (kind === 'answer') return { subject: null, body: null, needsHuman: true, template: true, reason: 'free-text questions are answered by a person when AI is off' }
    const tpl = await templateFor(j.business_id, kind)
    if (!tpl) throw Object.assign(new Error(`No template for ${kind}`), { code: 'TEMPLATE_MISSING', permanent: true })
    const vars = {
      first_name: first(f.name), sender: await senderName(j.business_id), business: business.name, phone: business.phone,
      property_address: f.property_address || null, services: list((d.requested || []).map(label)) || null,
    }
    switch (kind) {
      case 'questions': case 'nudge':
        vars.questions = (ctx.items || []).map((i, n) => `${n + 1}. ${i.question || QUESTION_TEXT[i.key] || `Please tell us about ${String(i.key).replace(/_/g, ' ')}`}`).join('\n')
        vars.clarify_link = ctx.clarifyUrl || ''
        if (!vars.services) vars.services = 'your exterior cleaning'
        if (!vars.property_address) vars.property_address = 'your property'
        break
      case 'intake_link': case 'acknowledgement':
        vars.clarify_link = ctx.clarifyUrl || ''
        if (!vars.services) vars.services = 'exterior cleaning'
        if (!vars.property_address) vars.property_address = 'your property'
        break
      case 'quote': {
        const q = ctx.quote
        if (!q?.lines?.length || !(q.customerTotalInclGst > 0)) throw Object.assign(new Error('Quote has no priced lines'), { code: 'TEMPLATE_INCOMPLETE', permanent: true })
        vars.quote_lines = q.lines.map((l) => `- ${label(l.service)}${l.quantity != null && l.unit ? ` (${l.quantity} ${l.unit})` : ''}: ${money(l.priceInclGst)}`).join('\n')
        vars.total_incl_gst = money(q.customerTotalInclGst)
        vars.quote_link = ctx.publicUrl || '{{quote_link}}' // the send step substitutes the real public link once the quote row exists
        const storeys = d.assessment?.attributes?.storeys
        const basisBits = []
        if (q.lines.some((l) => l.status === 'measured')) basisBits.push('measured from the property outline')
        if (storeys?.value) basisBits.push(`${storeys.value === 1 ? 'single' : storeys.value === 2 ? 'two' : storeys.value + ''}-storey home${storeys.status === 'customer_reported' ? ' as you described it' : ''}`)
        vars.basis = basisBits.length ? `This is based on a ${basisBits.join(', ')}.` : 'This is based on the details you gave us.'
        // Estimated details are said plainly beside the price (Elliot, 16 Dec 2026): never a hidden guess.
        if (d.assessment?.assumptions?.length) vars.basis += ` Where we could not see a detail from the imagery we have assumed it (${d.assessment.assumptions.join('; ').toLowerCase()}); we will confirm on the day and let you know before starting if anything changes the price.`
        vars.quote_notes = ctx.estimateNote ? `\n\n${ctx.estimateNote}` : (d.requested || []).includes('roof_treatment') ? '\n\nFor roof treatments, tank downpipes need to be disconnected at least three days before.' : ''
        break
      }
      case 'slots': case 'reschedule':
        if (!ctx.slots?.length) throw Object.assign(new Error('No slots to offer'), { code: 'TEMPLATE_INCOMPLETE', permanent: true })
        vars.slot_lines = ctx.slots.map((s) => `${s.option}. ${s.label}`).join('\n')
        vars.slot_link = ctx.slotUrl || ''
        vars.duration = ctx.quote?.duration?.recommendedBookingMin ? humanMinutes(ctx.quote.duration.recommendedBookingMin) : ctx.quote?.duration?.minutes ? humanMinutes(ctx.quote.duration.minutes) : 'half a day'
        break
      case 'confirmation':
        vars.when = ctx.booking?.slot?.label || ctx.booking?.label || null
        vars.total_incl_gst = ctx.quote?.customerTotalInclGst != null ? money(ctx.quote.customerTotalInclGst) : null
        vars.services = list((ctx.services || d.requested || []).map(label)) || null
        vars.preparation = (prepInstructions(ctx.services || d.requested || []) || ['Please make sure we can reach an outside tap and the areas being cleaned.']).map((p) => `- ${p}`).join('\n')
        break
    }
    return { subject: renderTemplate(tpl.subject, vars), body: renderTemplate(tpl.body, vars), needsHuman: false, template: true, kind }
  }
  return { compose, templateFor, clearCache: () => overrides.clear() }
}

export function humanMinutes(min) {
  const h = Math.round(min / 30) / 2
  return h < 1 ? `${Math.round(min)} minutes` : h === 1 ? 'about an hour' : `about ${h} hours`
}
