// What Nova Exterior's customer-facing documents say, for replies that explain
// scope, process and terms. Source: the Service & Process Guide and the Terms &
// Conditions Elliot supplied on 16 Dec 2026, plus his scope rule for house washes.
// Prices never live here.

export const SCOPE_RULES = Object.freeze({
  house_wash: 'A house wash covers the house itself: walls and cladding, and the OUTSIDE face of the guttering and fascia as part of the exterior. It does not include clearing the inside of the gutters (that is gutter cleaning, a separate service), roofs, windows beyond the rinse, decks, fences, driveways or paths.',
  gutter: 'Gutter cleaning is the inside of the gutters and downpipes: debris removed by hand, bagged, then a flush test. It is separate from a house wash.',
  roof_treatment: 'Roof treatment is a chemical moss, mould and lichen treatment applied to the roof; the growth dies off and weathers away over the following weeks and months. Tank downpipes must be disconnected before and for 3 days after.',
  windows: 'Exterior window cleaning uses a water-fed pole with purified water: glass and frames, streak-free, no ladders. Interiors are not included unless quoted.',
  driveway: 'Driveway and concrete cleaning is a two-stage clean: chemical pre-treatment then a high-pressure wash. Oil stains, rust, tyre marks, graffiti and weeds between pavers are not included unless agreed.',
  deck: 'Deck cleaning is a soft wash with sodium percarbonate, safe on timber, painted or stained finishes.',
  fence: 'Fence cleaning is a soft wash with sodium percarbonate, safe on timber and painted fences.',
  spider: 'Spider treatment is a residual spray around the exterior to deter spiders and webs.',
})

export const SERVICE_GUIDE = Object.freeze({
  house_wash: { name: 'House soft wash', what: 'Low-pressure chemical soft wash (sodium hypochlorite mix) that removes mould, algae, dirt and environmental staining from weatherboard, brick, painted surfaces and cladding.', process: 'Inspect and set up (protect outlets, pre-wet plants); apply the solution evenly; let it dwell; low-pressure rinse top to bottom.', result: 'Mould, algae and staining removed; brighter exterior; slower regrowth.' },
  fence: { name: 'Fence cleaning (soft wash)', what: 'Gentle sodium percarbonate clean of timber or painted fences that lifts algae and weather staining without damaging the wood.', process: 'Pre-wet; apply; dwell; low-to-medium pressure rinse depending on the timber.', result: 'Natural timber look restored, green algae and grime gone; safe on painted or stained finishes.' },
  deck: { name: 'Deck cleaning (soft wash)', what: 'Same sodium percarbonate system as fences, for timber decking.', process: 'Pre-wet; apply; dwell; controlled rinse.', result: 'Cleaner, brighter deck; less algae and slip risk.' },
  driveway: { name: 'Driveway and concrete cleaning', what: 'Two-stage clean for concrete, pavers, paths and driveways.', process: 'Sodium hypochlorite pre-treatment for moss and algae; high-pressure wash in overlapping passes; final rinse.', result: 'Clean, even surface; moss, algae and dirt removed.' },
  gutter: { name: 'Gutter cleaning', what: 'Manual removal of leaves, sludge and organic debris from gutters and downpipes so water flows properly.', process: 'Inspect for blockages and overflow points; remove debris by hand and bag it; flush gutters and downpipes to confirm flow.', result: 'Clear water flow.' },
  windows: { name: 'Window cleaning (water-fed pole)', what: 'Streak-free exterior window cleaning with purified water through a resin filter.', process: 'Purify the water; apply with a water-fed pole and agitate glass and frames; final pure-water rinse, dries spot-free.', result: 'Streak-free, no chemical residue, safe high-reach cleaning without ladders.' },
})

export const TERMS = Object.freeze([
  'Water supply: we use the property\'s outdoor tap during the service.',
  'Cancellation: less than 24 hours\' notice incurs a 10% cancellation fee.',
  'Power outlets: the client covers and waterproofs outdoor outlets; we are not liable for water getting into unprotected ones.',
  'Service scope: only what is on the quote is included; extra work is quoted separately.',
  'Exclusions: weeds between paving, rust, tyre marks, graffiti and oil stains are not included unless agreed.',
  'Leaks: tell us before the day about any windows, doors, seals or areas known to let water in; we are not liable for intrusion through pre-existing faults we were not told about.',
  'Surface condition: results vary with the age and condition of the surface; pre-existing damage, loose paint and some permanent staining are not our responsibility.',
  'Roof treatments and water tanks: tank downpipes must be disconnected before the treatment and for at least 3 days after.',
  'Safety and access: the work area should be clear of vehicles, furniture and obstacles; moving items may cost extra or affect the result.',
  'Weather: services may be rescheduled when conditions are unsuitable or unsafe.',
  'Photos: we may photograph the exterior for marketing; nothing identifying is shared without consent.',
  'Payment: due within 7 days of the invoice unless otherwise agreed.',
])

export const OFFERS = Object.freeze({ package_discount: '10% off when two services are booked together, 15% off three or more', public_liability: '$1M public liability insurance', reviews: 'five-star Google rating' })

// How Elliot and Luca actually write to customers: read from ~60 replies they sent from
// ServiceM8 between Oct and Dec 2026 (21 Dec 2026), not from templates. Phrasing patterns only.
export const HOUSE_VOICE = Object.freeze([
  'Short and plain. A confirmation is one or two lines ("Great, see you then." / "Perfect, we will see you then."). Only explain when they asked something.',
  'Open with "Hi <first name>," (or "Hi," when there is no name). Easy-going acknowledgements: "No worries", "No problem at all", "Thanks for getting back to us".',
  'Offer a concrete time and ask: "Our soonest slot is Saturday 19th at 10am. Would you like to book in for then?" or "How is Monday 7th at 10am for you? That is our soonest spot, but we have a few more if that doesn\'t work."',
  'Explain the work the way a tradesperson would, in one or two sentences: "We do clean the exterior gutters in a house wash, but not the inside of them." / "If the roof has moss, mould or lichen we spray a treatment that kills it off; usually you want it done every year or so." / "We use a water filtration system that leaves windows spotless."',
  'Suggest a related service only when it fits what they are booking, and say why: "doing the spider treatment on the same visit as the house wash works best".',
  'When a customer is comparing quotes: it\'s smart to compare; similar reputable companies are usually within about $100 either way; check exactly what is included and their reviews.',
  'When they are not ready: "No worries, let us know when you\'d like to book in." No pressure, no chasing in the same email.',
  'A smiley or 👍 is fine occasionally, never more than one. No marketing words.',
  'Problems after a job (complaint, damage, unhappy with the result, invoice disputes) are always answered by Elliot or Luca personally; never offer a discount or refund yourself.',
])

// Facts from the Company Brain (Claude Doc, owners' source of truth) that help answer customers. No prices.
export const BRAIN_FACTS = Object.freeze([
  'Nova Exterior Limited is an Auckland company owned by co-directors Elliot Gulik and Luca Anderson. Main phone 022 091 1825.',
  'We carry $1M public liability insurance and have cleaned 300+ properties with a five-star Google rating.',
  'We never wash cedar houses (the bleach stains bleed).',
  'Roof treatment is sprayed from the ground where possible; the moss and lichen die off and the roof keeps improving over about 10 weeks. It needs a dry roof and 8 dry hours afterwards.',
  'Roof pre-treat and powerwash is only for flat or safely accessible roofs.',
  'Exterior windows use pure water through a water-fed pole: no streaks, no ladders. Inside windows are quoted separately.',
  'Gutter cleaning: debris out by hand into green waste, then a flush test of gutters and downpipes.',
  'Spider treatment is often done on the same visit as a house wash.',
  'Driveways and paths: chemical pre-treatment, then a surface cleaner, edges with a turbo nozzle.',
  'Solar panels: cleaned with a panel-safe solution, scrubbed and rinsed at low pressure; if there is lichen we recommend a roof treatment as well.',
  'Commercial work (buildings, carparks, entranceways, high-reach windows) is quoted after a site visit.',
  'House washes, spider and roof treatments depend on the weather; we check the hourly forecast and move the booking if it is unsuitable.',
  'Jobs usually start at 10am; a second, smaller job can be in the afternoon. Weekends are closed in ServiceM8.',
  'Customers do not have to be home; we ask them to be when we need access (a balcony, a locked gate). We use the property\'s outdoor tap.',
  'Calls only between 8am and 7pm.',
])

/** The block the model sees in every customer-facing prompt. */
export const KNOWLEDGE_BLOCK = `What our services cover (Service & Process Guide):
${Object.values(SERVICE_GUIDE).map((s) => `- ${s.name}: ${s.what} Process: ${s.process}`).join('\n')}
Scope rules:
${Object.values(SCOPE_RULES).map((r) => `- ${r}`).join('\n')}
About Nova Exterior (Company Brain):
${BRAIN_FACTS.map((f) => `- ${f}`).join('\n')}
How Elliot and Luca write (match this voice):
${HOUSE_VOICE.map((f) => `- ${f}`).join('\n')}
Terms and conditions (sent with every quote):
${TERMS.map((t) => `- ${t}`).join('\n')}`

/** The same knowledge as a facts object for drafts that work from FACTS. */
export function knowledgeFacts(services = null) {
  const keys = services?.length ? services.filter((s) => SERVICE_GUIDE[s] || SCOPE_RULES[s]) : Object.keys(SCOPE_RULES)
  return { service_scope: Object.fromEntries(keys.map((k) => [k, SCOPE_RULES[k]]).filter(([, v]) => v)), service_process: Object.fromEntries(keys.map((k) => [k, SERVICE_GUIDE[k]?.process]).filter(([, v]) => v)), terms: TERMS, offers: OFFERS }
}
