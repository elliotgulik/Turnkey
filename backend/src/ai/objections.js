// Objection handling without a model. A customer's reply to a quote is matched
// against a short list of phrasings that can be recognised safely ("getting other
// quotes", "too expensive", "need to talk to my partner", ...), and the matching
// reply is drafted in Nova's own voice (Elliot, 16 Dec 2026: personal, plain,
// no pressure, still gets the point across). Anything that does not match goes
// to a person as before. Nothing here invents a price, a discount or a claim.
import { renderTemplate } from './templates.js'

/** Objection keys, in the order they are tested. Earlier keys win when several match. */
export const OBJECTIONS = Object.freeze([
  { key: 'unhappy_with_current', label: 'Unhappy with their current cleaner', hot: true,
    test: /\b(not|aren'?t|isn'?t|wasn'?t|never) (really |that |very |too )?(happy|satisfied|impressed|great|good)\b.{0,40}\b(him|her|them|guy|cleaner|company|current|last)\b|\b(he|she|they) (did|does|was|were|is|are) (a )?(rubbish|terrible|average|poor|bad|sloppy|late|expensive|unreliable)/i },
  { key: 'happy_with_current', label: 'Happy with their current cleaner',
    test: /\b(pretty|really|very|quite|yeah|yes|yep),? ?happy\b|\bhappy with (him|her|them|our guy|the guy|our current)/i },
  { key: 'already_got_a_guy', label: 'Already has someone',
    test: /\b(already|we'?ve) (got|have|use|using) (a |our |someone|a guy|a cleaner|a company|our own)|\b(got|have) (a|our) (guy|cleaner|person|company) (who|that|for)\b|\bsomeone (already )?(does|doing) (it|this|ours)\b/i },
  { key: 'talk_to_partner', label: 'Needs to talk to partner',
    test: /\b(talk|speak|check|run it|discuss|chat) (it |this |things )?(to|with|by|past) (my |the )?(wife|husband|partner|missus|hubby|other half|family|flatmates?|landlord|owner)|\b(wife|husband|partner|landlord|owner) (needs?|wants?|has) to (see|look|approve|decide|ok|okay|sign)/i },
  { key: 'others_cheaper', label: 'Another quote was cheaper',
    test: /\b(cheaper|lower|better) (quote|price|deal|offer)|\b(quote|quoted|price)d? .{0,30}\b(less|lower|cheaper)\b|\b(someone|another|other) (company|guy|mob|crew|business)? ?(quoted|offered|came in|can do it) .{0,20}(less|lower|cheaper|\$\d)|\$\d{2,4}\b.{0,30}\b(cheaper|less)\b/i },
  { key: 'other_quotes', label: 'Getting other quotes',
    test: /\b(getting|get|got|gathering|waiting on|comparing|collecting|have) (a few |some |a couple of |three |two |other |more |several )?(other )?quotes\b|\bshop(ping)? around\b|\bcompare (prices|quotes)\b|\bother companies\b|\b(one|two|three) of (the|a few|several|our|my) quotes\b|\b(a few|several|other|multiple|couple of) quotes\b|\bquotes (from|off) (other|a few|some)\b/i },
  { key: 'do_it_for_less', label: 'Asked for a lower price',
    test: /\b(do it|do this|do that|come down|go lower|knock|take) .{0,20}\b(less|cheaper|lower|off|down)\b|\b(any|best|better|sharper|cheaper) (price|deal|discount|rate)\b|\bdiscount\b|\bround (it )?down\b|\bbudget of\b|\bmeet (me|us) (at|in the middle)/i },
  { key: 'expensive_service', label: 'The service feels like a lot for what it is',
    test: /\bfor what it is\b|\b(just|seems|feels|bit) (like )?(a lot|too much|steep|pricey|dear) (for|to|just)\b|\bnot (really )?worth (it|that)\b|\bmore than (i|we) (wanted|expected|thought|planned)/i },
  { key: 'too_expensive', label: 'Too expensive',
    test: /\b(too|bit|quite|very|way|pretty|little) (expensive|pricey|steep|dear|much|high)\b|\bout of (my|our) (budget|price range)\b|\bcan'?t afford\b|\bexpensive\b/i },
  { key: 'card', label: 'Asked for a business card',
    test: /\b(business )?card\b.{0,20}\b(have|got|leave|send|drop)|\b(have|got|leave|send) (you |me |us )?(a |your )?(business )?card\b/i },
  { key: 'get_back_to_you', label: 'Will get back to us',
    test: /\b(get|come) back to (you|yous|ya)\b|\b(let|will let|i'?ll let) you know\b|\b(think|mull|sleep) (about|on|over) it\b|\bhave a think\b|\bin touch (soon|later|when)|\bleave it with (me|us)\b/i },
])

/**
 * The replies, in Nova's voice. {{first_name}} and {{sender}} are filled in; nothing else
 * is interpolated, so no price, date or claim can slip in from the customer's email.
 */
export const OBJECTION_REPLIES = Object.freeze({
  other_quotes: {
    subject: 'Re: your quote',
    body: `Hi {{first_name}},

No problem at all, it's smart to compare. When you're looking at the other quotes, the things worth checking are what's actually included (house washes and roof treatments get quoted quite differently), whether they're insured, and what their past customers say. We carry $1M public liability and our Google reviews are all five stars, so you can see what people thought of us.

If one of the other quotes comes in a lot lower and you'd like a second opinion on it, send it through and I'll tell you honestly how it compares to ours.

Cheers,
{{sender}}`,
  },
  too_expensive: {
    subject: 'Re: your quote',
    body: `Hi {{first_name}},

Fair enough, and thanks for being upfront. Can I ask which way you mean: is it that our quote came in higher than others you've seen, or that the job itself feels like more than you wanted to spend? They're different problems, so I'd rather ask than guess.

Cheers,
{{sender}}`,
  },
  expensive_service: {
    subject: 'Re: your quote',
    body: `Hi {{first_name}},

That's fair. The one thing I'd mention is that algae and mould aren't only cosmetic: left on the paint they slowly eat into it, so a wash now tends to be a lot cheaper than repainting later.

If the full job is more than you want to spend right now, we can look at a smaller scope, say the worst sides or just the roof, and do the rest another time. Or take your time with the quote, it isn't going anywhere.

Cheers,
{{sender}}`,
  },
  others_cheaper: {
    subject: 'Re: your quote',
    body: `Hi {{first_name}},

Thanks for letting me know. Most of the reputable companies around Auckland land fairly close to each other on this kind of work, so when one comes in a lot lower it's worth checking what's included, whether they're insured, and what their reviews are like. We carry $1M public liability and our Google reviews are all five stars.

If you want to send the other quote through, I'll tell you honestly how it compares to ours, and whether there's anything in ours we could trim.

Cheers,
{{sender}}`,
  },
  do_it_for_less: {
    subject: 'Re: your quote',
    body: `Hi {{first_name}},

I get wanting to keep the cost down. Is it that our price is higher than another quote you've had, or that the job just feels like a lot for what it is? If it's the first, I'm happy to look at what the other quote includes. If it's the second, we can look at trimming the scope so it fits.

Cheers,
{{sender}}`,
  },
  talk_to_partner: {
    subject: 'Re: your quote',
    body: `Hi {{first_name}},

Of course, makes sense to decide together. The quote has everything listed out, what we'd do, the price and what's included, so it should be easy to go through.

Is there a day that suits you both to look at it? I'll check back then rather than chasing you before you've had a chance.

Cheers,
{{sender}}`,
  },
  card: {
    subject: 'Re: your quote',
    body: `Hi {{first_name}},

We stopped doing cards a while back. What works better is a quick written quote, so you've got the actual price and what's included in front of you rather than a card in a drawer.

If you'd like one, reply with your address and I'll put it together. No obligation.

Cheers,
{{sender}}`,
  },
  already_got_a_guy: {
    subject: 'Re: your quote',
    body: `Hi {{first_name}},

No worries at all. Out of interest, are you happy with him on price and the finish? Genuine question, not a pitch.

Cheers,
{{sender}}`,
  },
  happy_with_current: {
    subject: 'Re: your quote',
    body: `Hi {{first_name}},

That's good to hear, and I'm not going to tell you to drop someone who does a good job. If it's useful, I can put a price together anyway so you've got something to compare next time. No pressure either way.

Cheers,
{{sender}}`,
  },
  get_back_to_you: {
    subject: 'Re: your quote',
    body: `Hi {{first_name}},

All good, no rush from our end. If it helps, I'd rather know now if something about the quote doesn't sit right, the price, the timing or what's included, because it's usually something I can sort out. Just reply with whatever's on your mind.

Cheers,
{{sender}}`,
  },
})

/** @returns {{key:string,label:string,hot:boolean}|null} the first objection the text matches */
export function detectObjection(text) {
  const t = String(text || '').replace(/\s+/g, ' ')
  if (!t.trim()) return null
  for (const o of OBJECTIONS) if (o.test.test(t)) return { key: o.key, label: o.label, hot: !!o.hot }
  return null
}

/** Render the reply for an objection key; null when the objection has no email (a hot lead is called, not emailed). */
export function objectionReply(key, { firstName, sender }) {
  const tpl = OBJECTION_REPLIES[key]
  if (!tpl) return null
  const vars = { first_name: firstName || 'there', sender: sender || 'Elliot' }
  return { subject: renderTemplate(tpl.subject, vars), body: renderTemplate(tpl.body, vars) }
}

/** The same replies as ServiceM8 email templates (name, subject, body with ServiceM8 merge fields). */
export function servicem8EmailTemplates() {
  return Object.entries(OBJECTION_REPLIES).map(([key, t]) => ({
    key,
    name: `Nova reply: ${OBJECTIONS.find((o) => o.key === key)?.label || key}`.slice(0, 50),
    subject: t.subject,
    body: t.body.replace(/\{\{first_name\}\}/g, '{job.contact_first}').replace(/\{\{sender\}\}/g, 'Elliot'),
  }))
}

/**
 * Nova's reply for an objection, adapted to this customer's own message and register when
 * paid composing is on; the fixed template otherwise (or whenever the adapted draft cannot be
 * trusted). Never changes the points made or adds facts.
 */
export async function personalObjectionReply(ai, key, { firstName, sender, customerText, log = null, lessons = [] }) {
  const base = objectionReply(key, { firstName, sender })
  if (!base) return null
  if (!ai?.enabled?.('compose') || !ai.adapt || !customerText) return { ...base, adapted: false }
  try {
    const r = await ai.adapt({ senderName: sender || 'Elliot', customerFirstName: firstName || null, customerText, reference: base, purpose: `Reply to a customer who, after receiving our quote, said: ${OBJECTIONS.find((o) => o.key === key)?.label || key}. Keep them warm and leave the door open without pushing.`, facts: { public_liability: '$1M', google_rating: 'five stars', ...(lessons.length ? { owner_corrections: lessons } : {}) } })
    if (!r.needsHuman && r.body.trim()) return { subject: base.subject, body: r.body, adapted: true, model: r.model || null }
    if (log) await log(`objection reply kept as template: ${r.needsHumanReason || 'model asked for a person'}`)
  } catch (e) { if (log) await log(`objection reply kept as template: ${e.message}`) }
  return { ...base, adapted: false }
}
