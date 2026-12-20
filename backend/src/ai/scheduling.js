import { planJob } from './jobPlan.js'
// Deterministic slot finder and scorer for Nova Exterior bookings.
// All constraint checks are code, not model output. Times are stored in UTC
// and reasoned about in Pacific/Auckland, so NZST/NZDT changes are respected.

export const TZ = 'Pacific/Auckland'
const EARTH_KM = 6371

export function haversineKm(a, b) {
  if (![a?.lat, a?.lng, b?.lat, b?.lng].every(Number.isFinite)) return null
  const r = (d) => (d * Math.PI) / 180
  const dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_KM * Math.asin(Math.sqrt(h))
}

/** Straight-line distance x detour factor at an average urban speed. Replace with a routing API when available. */
export function travelMinutes(a, b, { avgKmh = 32, detour = 1.35, fixedMin = 5 } = {}) {
  const km = haversineKm(a, b)
  if (km == null) return null
  return Math.round(fixedMin + ((km * detour) / avgKmh) * 60)
}

/** Offset of Pacific/Auckland from UTC, in minutes, at a UTC instant. */
export function nzOffsetMinutes(date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-NZ', {
    timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date).map((p) => [p.type, p.value]))
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second)
  return Math.round((asUtc - date.getTime()) / 60000)
}

/** Convert an Auckland wall-clock date+time to a UTC Date. */
export function nzToUtc(dateStr, hhmm) {
  const [y, m, d] = dateStr.split('-').map(Number)
  const [hh, mm] = hhmm.split(':').map(Number)
  const guess = new Date(Date.UTC(y, m - 1, d, hh, mm))
  let utc = new Date(guess.getTime() - nzOffsetMinutes(guess) * 60000)
  utc = new Date(guess.getTime() - nzOffsetMinutes(utc) * 60000) // second pass across DST boundary
  return utc
}

export function nzDateString(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}
export function nzWeekday(dateStr) {
  return new Intl.DateTimeFormat('en-NZ', { timeZone: TZ, weekday: 'short' }).format(nzToUtc(dateStr, '12:00'))
}
export function formatNz(date) {
  return new Intl.DateTimeFormat('en-NZ', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' }).format(date)
}

function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

export const DEFAULT_SCHEDULING_RULES = Object.freeze({
  dayStart: '07:30',
  dayEnd: '17:00',
  workDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
  setupBufferMin: 15,
  slotStepMin: 30,
  maxDailyMinutesPerPerson: 540,  // 9h incl. travel; beyond this counts as overtime
  maxClusterKm: 18,               // further than this from the day's other work needs justification
  hourlyRevenueTarget: 120,       // ex GST, used to rank the day's revenue efficiency
  homeBase: { lat: -36.8485, lng: 174.7633 },
  roofMinCrew: 2,                 // never roof work alone
  maxJobsPerDay: 4,               // Elliot, 20 Dec 2026: two van setups x two jobs each
  standardStarts: ['10:00', '13:30'], // Elliot, 20 Dec 2026: jobs start at 10am, with room for another in the afternoon
  largeJobMin: 300,
  soloPeriods: [],                // [{ from:'YYYY-MM-DD', to:'YYYY-MM-DD', staffKeys:[...], maxElapsedMin }]
  soloMaxElapsedMin: 180,         // a "smaller job" for someone working alone: one person, three hours or less               // a job this long or longer may start at dayStart instead
})

/**
 * Find and score bookable slots.
 * @param {object} p
 * @param {{lat:number,lng:number, elapsedMin:number, crew:number, services:string[], valueExGst:number, commercial?:boolean}} p.job
 * @param {Array<{id:string,name:string, skills:string[], independent:boolean, unavailable?:string[]}>} p.staff
 * @param {Array<{staffIds:string[], startUtc:string, endUtc:string, lat?:number, lng?:number, valueExGst?:number}>} p.existing
 * @param {(date:string)=>Promise<{suitable:boolean, reason?:string}>|{suitable:boolean,reason?:string}} [p.weather]
 * @param {{days?:string[], timeOfDay?:'morning'|'afternoon'|null, notBefore?:string}} [p.preferences]
 * @param {string} p.fromDate  YYYY-MM-DD (Auckland)
 * @param {number} [p.horizonDays=14]
 * @param {Array<{id:string, tags:string[]}>} [p.equipment]
 */
export async function findSlots(p) {
  const rules = { ...DEFAULT_SCHEDULING_RULES, ...(p.rules || {}) }
  const job = p.job
  // Crew size comes from the job plan (roof, storeys, size); an explicit crew can only raise it.
  const plan = planJob({ services: job.services, storeys: job.storeys, elapsedMin: job.elapsedMin, commercial: job.commercial, costExGst: job.costExGst }, rules.jobPlan || {})
  const crewNeeded = Math.max(job.crew || 1, plan.crew, job.services.includes('roof_treatment') ? rules.roofMinCrew : 1)
  const out = []
  const rejected = { weather: 0, crew: 0, capacity: 0 }
  for (let i = 0; i < (p.horizonDays || 14); i++) {
    const date = addDays(p.fromDate, i)
    if (!rules.workDays.includes(nzWeekday(date))) continue
    if (p.preferences?.notBefore && date < p.preferences.notBefore) continue
    const wx = p.weather ? await p.weather(date) : { suitable: true, unknown: true }
    if (!wx.suitable) { rejected.weather++; continue }
    // Solo period (Elliot, 21 Dec 2026: owners away 28 Dec-2 Jan, new staff work alone): only the named people,
    // one at a time, on small one-person jobs.
    const solo = (rules.soloPeriods || []).find((sp) => date >= sp.from && date <= sp.to)
    let crews
    if (solo) {
      const small = crewNeeded === 1 && Number(job.elapsedMin || 0) <= (solo.maxElapsedMin ?? rules.soloMaxElapsedMin)
      if (!small) { rejected.solo = (rejected.solo || 0) + 1; continue }
      crews = (p.staff || []).filter((st) => (solo.staffKeys || []).includes(st.id) && !(st.unavailable || []).includes(date) && job.services.every((svc) => !st.skills?.length || st.skills.includes(svc) || st.skills.includes('*')))
        .map((st) => ({ ids: [st.id], names: [st.name] }))
    } else crews = candidateCrews(p.staff || [], job, crewNeeded, date)
    if (!crews.length) { rejected.crew++; continue }
    const dayStart = nzToUtc(date, rules.dayStart).getTime()
    const dayEnd = nzToUtc(date, rules.dayEnd).getTime()
    // Day full: count distinct jobs already on it (one job can have several staff entries).
    const dayJobs = new Set((p.existing || []).filter((e) => { const s = Date.parse(e.startUtc); return s >= dayStart - 3 * 3600000 && s < dayEnd }).map((e) => e.jobId || `${e.startUtc}|${e.lat ?? ''}|${e.lng ?? ''}`))
    if (rules.maxJobsPerDay && dayJobs.size >= rules.maxJobsPerDay) { rejected.capacity++; continue }
    for (const crew of crews) {
      const busy = (p.existing || []).filter((e) => e.staffIds.some((id) => crew.ids.includes(id)))
        .map((e) => ({ ...e, s: Date.parse(e.startUtc), e: Date.parse(e.endUtc) }))
        .filter((e) => e.e > dayStart && e.s < dayEnd)
        .sort((a, b) => a.s - b.s)
      const starts = job.elapsedMin >= rules.largeJobMin || !rules.standardStarts?.length
        ? Array.from({ length: Math.max(0, Math.floor((dayEnd - dayStart - job.elapsedMin * 60000) / (rules.slotStepMin * 60000)) + 1) }, (_, k) => dayStart + k * rules.slotStepMin * 60000)
        : rules.standardStarts.map((h) => nzToUtc(date, h).getTime())
      for (const t of starts) {
        if (t + job.elapsedMin * 60000 > dayEnd) continue
        const scored = scoreSlot({ t, busy, crew, job, rules, dayStart, date, wx, preferences: p.preferences })
        if (scored) out.push(scored)
      }
      if (!out.some((s) => s.date === date)) rejected.capacity++
    }
  }
  // Best slot per day/crew, then overall ranking.
  const best = new Map()
  for (const s of out) {
    const key = `${s.date}|${s.crew.ids.join(',')}`
    if (!best.has(key) || best.get(key).score < s.score) best.set(key, s)
  }
  const ranked = [...best.values()].sort((a, b) => b.score - a.score)
  return { slots: ranked.slice(0, p.limit || 5), considered: out.length, rejected, crewNeeded, plan }
}

function candidateCrews(staff, job, crewNeeded, date) {
  const available = staff.filter((s) => !(s.unavailable || []).includes(date))
  const skilled = available.filter((s) => job.services.every((svc) => !s.skills?.length || s.skills.includes(svc) || s.skills.includes('*')))
  const crews = []
  const combos = (arr, k, start = 0, acc = []) => {
    if (acc.length === k) { crews.push(acc.slice()); return }
    for (let i = start; i < arr.length; i++) { acc.push(arr[i]); combos(arr, k, i + 1, acc); acc.pop() }
  }
  combos(skilled, crewNeeded)
  // At least one person must be able to work unsupervised.
  return crews.filter((c) => c.some((s) => s.independent)).slice(0, 10).map((c) => ({ ids: c.map((s) => s.id), names: c.map((s) => s.name) }))
}

function scoreSlot({ t, busy, crew, job, rules, dayStart, date, wx, preferences }) {
  const durMs = job.elapsedMin * 60000
  const prev = busy.filter((b) => b.e <= t).at(-1)
  const next = busy.find((b) => b.s >= t)
  const from = prev && Number.isFinite(prev.lat) ? prev : rules.homeBase
  const travelIn = travelMinutes(from, job) ?? 30
  const travelOut = next && Number.isFinite(next.lat) ? travelMinutes(job, next) ?? 30 : 0
  const bufferMs = rules.setupBufferMin * 60000
  // Hard constraints: no overlap, travel and buffers must fit.
  if (busy.some((b) => b.s < t + durMs && b.e > t)) return null
  if (prev && prev.e + (travelIn * 60000 + bufferMs) > t) return null
  if (!prev && t - dayStart < 0) return null
  if (next && t + durMs + bufferMs + travelOut * 60000 > next.s) return null

  const dayJobs = busy.filter((b) => Number.isFinite(b.lat))
  const nearestKm = dayJobs.length ? Math.min(...dayJobs.map((b) => haversineKm(b, job))) : haversineKm(rules.homeBase, job)
  const bookedMin = busy.reduce((s, b) => s + (b.e - b.s) / 60000, 0)
  const projectedMin = bookedMin + job.elapsedMin + travelIn + travelOut
  const overtimeMin = Math.max(0, projectedMin - rules.maxDailyMinutesPerPerson)
  const dayRevenue = busy.reduce((s, b) => s + (b.valueExGst || 0), 0) + (job.valueExGst || 0)

  const reasons = []
  let score = 100
  score -= travelIn * 0.6 + travelOut * 0.4
  if (dayJobs.length && nearestKm != null) {
    if (nearestKm <= 5) { score += 15; reasons.push(`${nearestKm.toFixed(1)} km from other work that day`) }
    else if (nearestKm > rules.maxClusterKm) { score -= 40; reasons.push(`${Math.round(nearestKm)} km from the rest of the day's work`) }
  }
  if (overtimeMin > 0) { score -= overtimeMin * 0.8; reasons.push(`${overtimeMin} min overtime`) }
  score += Math.min(20, (dayRevenue / Math.max(1, projectedMin / 60) / rules.hourlyRevenueTarget) * 10)
  const localHour = (t - dayStart) / 3600000 + Number(rules.dayStart.split(':')[0])
  if (preferences?.timeOfDay === 'morning' && localHour < 12) { score += 10; reasons.push('matches morning preference') }
  if (preferences?.timeOfDay === 'afternoon' && localHour >= 12) { score += 10; reasons.push('matches afternoon preference') }
  if (preferences?.days?.length && preferences.days.includes(nzWeekday(date))) { score += 10; reasons.push('preferred day') }
  if (wx?.unknown) reasons.push('weather not checked')
  else if (wx?.reason) reasons.push(wx.reason)
  return {
    date, startUtc: new Date(t).toISOString(), endUtc: new Date(t + durMs).toISOString(),
    label: formatNz(new Date(t)), crew, travelInMin: travelIn, travelOutMin: travelOut,
    nearestJobKm: nearestKm != null ? Math.round(nearestKm * 10) / 10 : null, overtimeMin,
    score: Math.round(score * 10) / 10, reasons,
  }
}

/** Re-check one chosen slot against fresh bookings immediately before writing it. */
export function slotStillFree(slot, existing, { setupBufferMin = DEFAULT_SCHEDULING_RULES.setupBufferMin } = {}) {
  const s = Date.parse(slot.startUtc), e = Date.parse(slot.endUtc), buf = setupBufferMin * 60000
  return !existing.some((x) => x.staffIds.some((id) => slot.crew.ids.includes(id)) && Date.parse(x.startUtc) < e + buf && Date.parse(x.endUtc) > s - buf)
}
