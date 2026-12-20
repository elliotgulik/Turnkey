// What a job needs before it is booked: one or two people, the gear to load,
// and the cost TurnKey's quote already estimated. Scheduling uses the crew size
// to find slots; the plan is written onto the ServiceM8 job when it is booked.
//
// These are defaults Elliot can change in pricing_config.schedulingRules.jobPlan
// (crew triggers, equipment per service). They are operating rules, not prices.

export const DEFAULT_JOB_PLAN = Object.freeze({
  // Two people when any of these hold; otherwise one.
  twoPersonServices: ['roof_treatment', 'commercial'],  // never roof work alone
  twoPersonFromStoreys: 2,          // house wash, windows or gutters on two or more storeys: one on the ladder, one footing it
  twoPersonStoreyServices: ['house_wash', 'windows', 'gutter', 'solar'],
  twoPersonFromServices: 3,         // three or more services in one visit
  twoPersonFromElapsedMin: 300,     // a job of five hours or more for one person
  equipment: {
    house_wash: ['Soft-wash unit and hose reels', 'House wash chemical', 'Extension wand'],
    roof_treatment: ['Roof treatment sprayer', 'Roof treatment chemical', 'Harness and roof anchors', 'Extension ladder', 'Downpipe disconnect kit'],
    windows: ['Water-fed pole and pure water unit', 'Squeegee kit'],
    gutter: ['Extension ladder', 'Gutter scoop or vac', 'Green waste bags'],
    spider: ['Backpack sprayer', 'Spider treatment'],
    deck: ['Pressure washer', 'Surface cleaner', 'Deck wash chemical'],
    driveway: ['Pressure washer', 'Surface cleaner', 'Concrete treatment'],
    patio: ['Pressure washer', 'Surface cleaner'],
    fence: ['Soft-wash unit and hose reels', 'Pressure washer'],
    solar: ['Water-fed pole and pure water unit'],
    commercial: ['Pressure washer', 'Surface cleaner', 'Soft-wash unit and hose reels', 'Cones and signage'],
  },
  ladderFromStoreys: 2,
  ladder: 'Extension ladder',
})

const LABEL = { house_wash: 'house wash', roof_treatment: 'roof treatment', windows: 'windows', gutter: 'gutters', spider: 'spider treatment', deck: 'deck', driveway: 'driveway', patio: 'patio', fence: 'fence', solar: 'solar panels', commercial: 'commercial' }

/**
 * @param {{services:string[], storeys?:number|null, elapsedMin?:number|null, commercial?:boolean, costExGst?:number|null}} job
 * @param {object} [overrides] pricing_config.schedulingRules.jobPlan
 * @returns {{crew:1|2, reasons:string[], equipment:string[], costExGst:number|null, elapsedMin:number|null}}
 */
export function planJob(job, overrides = {}) {
  const r = { ...DEFAULT_JOB_PLAN, ...overrides, equipment: { ...DEFAULT_JOB_PLAN.equipment, ...(overrides.equipment || {}) } }
  const services = [...new Set((job.services || []).filter(Boolean))]
  if (job.commercial && !services.includes('commercial')) services.push('commercial')
  const storeys = Number(job.storeys) || null
  const reasons = []
  for (const s of services) if (r.twoPersonServices.includes(s)) reasons.push(`${LABEL[s] || s} is a two-person job`)
  const high = services.filter((s) => r.twoPersonStoreyServices.includes(s))
  if (storeys && storeys >= r.twoPersonFromStoreys && high.length) reasons.push(`${storeys}-storey ${high.map((s) => LABEL[s] || s).join(' and ')}`)
  if (services.length >= r.twoPersonFromServices) reasons.push(`${services.length} services in one visit`)
  if (Number(job.elapsedMin) >= r.twoPersonFromElapsedMin) reasons.push(`about ${Math.round(job.elapsedMin / 60)} hours for one person`)
  const equipment = []
  for (const s of services) for (const e of r.equipment[s] || []) if (!equipment.includes(e)) equipment.push(e)
  if (storeys && storeys >= r.ladderFromStoreys && !equipment.includes(r.ladder)) equipment.push(r.ladder)
  const cost = Number(job.costExGst)
  return { crew: reasons.length ? 2 : 1, reasons: reasons.length ? reasons : ['one person can do it safely'], equipment, costExGst: Number.isFinite(cost) && cost > 0 ? Math.round(cost) : null, elapsedMin: Number(job.elapsedMin) || null }
}

/** The ServiceM8 job note for a booked job. */
export function planNote(plan) {
  return [
    `Job plan (Radar): ${plan.crew === 2 ? '2 people' : '1 person'} (${plan.reasons.join('; ')})`,
    plan.elapsedMin ? `Time on site: about ${Math.round(plan.elapsedMin / 30) / 2} h` : null,
    plan.equipment.length ? `Equipment: ${plan.equipment.join(', ')}` : null,
    plan.costExGst ? `Estimated cost to do the job: $${plan.costExGst} ex GST (TurnKey cost engine)` : null,
  ].filter(Boolean).join('\n')
}
