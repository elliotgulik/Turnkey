// How long jobs really take, from ServiceM8.
//
// Two sources, both facts rather than estimates:
//  1. job.checked_in / job.checked_out webhook events (a staff member arrived at
//     or left a job site, as recorded by the ServiceM8 app). Their payload shape is
//     not documented, so every event is stored raw and read defensively.
//  2. The crew's last-known position from GET /staff.json (lat, lng, geo_timestamp),
//     polled while an owner has tracking on. A position within ON_SITE_M of a
//     booked job's address counts as being on site; the first and last such
//     positions bracket the visit when no check-in events exist.
// Sessions are paired per staff member per job; a job's elapsed time is the span
// from the first arrival to the last departure, and labour is the sum of each
// person's time. Nothing here is a prediction.
import { haversineKm } from './scheduling.js'

export const ON_SITE_M = 150
const MAX_SESSION_MIN = 12 * 60

const ts = (v) => { const n = Date.parse(v); return Number.isFinite(n) ? n : null }

/** Read a ServiceM8 event webhook body into rows for ai_job_time_events. Unknown shapes return []. */
export function eventRowsFromWebhook(body, { receivedAt = new Date().toISOString() } = {}) {
  if (!body || typeof body !== 'object') return []
  const name = String(body.event || body.eventName || body.event_name || body.type || '').toLowerCase()
  const kind = /checked[_.]?in/.test(name) ? 'checked_in' : /checked[_.]?out/.test(name) ? 'checked_out' : /clocked[_.]?on/.test(name) ? 'clocked_on' : /clocked[_.]?off/.test(name) ? 'clocked_off' : null
  if (!kind) return []
  const entries = Array.isArray(body.entry) ? body.entry : Array.isArray(body.data) ? body.data : [body.eventArgs || body.payload || body]
  return entries.map((e) => {
    const o = e && typeof e === 'object' ? e : {}
    const at = ts(o.timestamp || o.time || o.event_time || o.edit_date || body.timestamp || body.time) || ts(receivedAt)
    const lat = Number(o.lat ?? o.latitude), lng = Number(o.lng ?? o.lon ?? o.longitude)
    return {
      event: kind, job_uuid: o.job_uuid || o.jobUuid || o.job?.uuid || null, staff_uuid: o.staff_uuid || o.staffUuid || o.staff?.uuid || null,
      at: new Date(at).toISOString(), lat: Number.isFinite(lat) ? lat : null, lng: Number.isFinite(lng) ? lng : null, source: 'webhook', raw: body,
    }
  })
}

/** Turn a /staff.json listing into location rows (only staff with a position). */
export function locationRowsFromStaff(staff, { now = () => Date.now() } = {}) {
  return (Array.isArray(staff) ? staff : []).filter((s) => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)) && Number(s.lat) !== 0).map((s) => ({
    event: 'location', staff_uuid: s.uuid, job_uuid: s.navigating_to_job_uuid || null,
    at: new Date(ts(s.geo_timestamp) || now()).toISOString(), lat: Number(s.lat), lng: Number(s.lng), source: 'poll', raw: { geo_timestamp: s.geo_timestamp || null, navigating_to_job_uuid: s.navigating_to_job_uuid || null },
  }))
}

/**
 * Pair check-ins with check-outs per staff member and job.
 * @param {Array<{event:string, job_uuid:string|null, staff_uuid:string|null, at:string}>} events
 * @returns {Array<{job_uuid:string, staff_uuid:string|null, startAt:string, endAt:string|null, minutes:number|null, open:boolean, source:'checkin'}>}
 */
export function sessionsFromCheckins(events) {
  const open = new Map(), out = []
  for (const e of [...events].filter((e) => e.job_uuid && (e.event === 'checked_in' || e.event === 'checked_out')).sort((a, b) => ts(a.at) - ts(b.at))) {
    const k = `${e.job_uuid}:${e.staff_uuid || '?'}`
    if (e.event === 'checked_in') { if (!open.has(k)) open.set(k, e); continue }
    const start = open.get(k)
    if (!start) continue // a check-out with no arrival on record: ignored rather than guessed
    open.delete(k)
    const minutes = Math.round((ts(e.at) - ts(start.at)) / 60000)
    out.push({ job_uuid: e.job_uuid, staff_uuid: e.staff_uuid || null, startAt: start.at, endAt: e.at, minutes: minutes > MAX_SESSION_MIN ? null : minutes, open: false, source: 'checkin' })
  }
  for (const s of open.values()) out.push({ job_uuid: s.job_uuid, staff_uuid: s.staff_uuid || null, startAt: s.at, endAt: null, minutes: null, open: true, source: 'checkin' })
  return out
}

/**
 * From location pings, the time each staff member spent within ON_SITE_M of a job's coordinates on the booked day.
 * @param {Array<{staff_uuid:string, at:string, lat:number, lng:number}>} pings
 * @param {{job_uuid:string, lat:number, lng:number, dayStartUtc:string, dayEndUtc:string}} job
 */
export function sessionsFromLocations(pings, job, { radiusM = ON_SITE_M } = {}) {
  if (![job?.lat, job?.lng].every(Number.isFinite)) return []
  const byStaff = new Map()
  for (const p of pings) {
    if (!p.staff_uuid || ts(p.at) < ts(job.dayStartUtc) || ts(p.at) > ts(job.dayEndUtc)) continue
    const km = haversineKm({ lat: p.lat, lng: p.lng }, { lat: job.lat, lng: job.lng })
    if (km == null || km * 1000 > radiusM) continue
    const arr = byStaff.get(p.staff_uuid) || []; arr.push(ts(p.at)); byStaff.set(p.staff_uuid, arr)
  }
  const out = []
  for (const [staff, times] of byStaff) {
    times.sort((a, b) => a - b)
    const minutes = Math.round((times.at(-1) - times[0]) / 60000)
    out.push({ job_uuid: job.job_uuid, staff_uuid: staff, startAt: new Date(times[0]).toISOString(), endAt: new Date(times.at(-1)).toISOString(), minutes, open: false, source: 'location', pings: times.length })
  }
  return out
}

/** Roll sessions up per job: elapsed (first arrival to last departure), labour (sum per person), crew size. */
export function summariseJob(sessions) {
  const closed = sessions.filter((s) => !s.open && s.minutes != null)
  if (!closed.length) return { elapsedMin: null, labourMin: null, crew: new Set(sessions.map((s) => s.staff_uuid)).size, open: sessions.some((s) => s.open), source: sessions[0]?.source || null }
  const start = Math.min(...closed.map((s) => ts(s.startAt))), end = Math.max(...closed.map((s) => ts(s.endAt)))
  return { elapsedMin: Math.round((end - start) / 60000), labourMin: closed.reduce((n, s) => n + s.minutes, 0), crew: new Set(closed.map((s) => s.staff_uuid)).size, open: sessions.some((s) => s.open), source: closed.every((s) => s.source === 'checkin') ? 'checkin' : closed.every((s) => s.source === 'location') ? 'location' : 'mixed', firstArrival: new Date(start).toISOString(), lastDeparture: new Date(end).toISOString() }
}
