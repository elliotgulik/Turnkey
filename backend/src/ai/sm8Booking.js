// Writes bookings to ServiceM8 as scheduled job activities, safely.
//
//  1. Local reservation: insert ai_bookings rows (one per crew member). A unique
//     index on (business, staff, start) makes two concurrent journeys lose/win
//     deterministically. The journey-level idempotency key makes retries no-ops.
//  2. Live re-check: list that staff member's scheduled activities for the day
//     from ServiceM8 and reject on overlap (another dispatcher may have booked).
//  3. Write: POST /jobactivity.json with activity_was_scheduled=1 for each crew
//     member, against the ServiceM8 job the TurnKey handoff created.
//  4. Any failure leaves the reservation 'failed' with the error, the customer is
//     never told "confirmed", and the journey retries later.
import { formatNz } from './scheduling.js'
import { planJob, planNote } from './jobPlan.js'
import { equipmentRules, kitsFor, createEquipmentCheck } from './sharedEquipment.js'

const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }

/** ServiceM8 wants account-local wall clock "YYYY-MM-DD HH:MM:SS". */
export function wallClock(utcIso, timeZone = 'Pacific/Auckland') {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(utcIso)).map((p) => [p.type, p.value]))
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`
}
export function overlaps(aStart, aEnd, bStart, bEnd) { return aStart < bEnd && bStart < aEnd }

/**
 * @param {{db, sm8:{request:(businessId,path,opts)=>Promise<{data,recordUuid}>, connection:(businessId)=>Promise<object|null>}, now?:()=>number}} deps
 */
export function createBookingWriter({ db, sm8, now = () => Date.now(), setupBufferMin = 15 }) {
  const tzCache = new Map()
  async function timeZone(businessId) {
    if (!tzCache.has(businessId)) {
      try { const v = (await sm8.request(businessId, '/vendor.json')).data; tzCache.set(businessId, (Array.isArray(v) ? v[0] : v)?.timezone_name || 'Pacific/Auckland') } catch { tzCache.set(businessId, 'Pacific/Auckland') }
    }
    return tzCache.get(businessId)
  }

  async function sm8JobUuid(businessId, jobId) {
    const c = await sm8.connection(businessId)
    if (!c) return { uuid: null, reason: 'servicem8_not_connected' }
    const m = await unwrap(db.from('external_object_mappings').select('external_uuid,synced_at').eq('business_id', businessId).eq('connection_generation', c.generation).eq('object_type', 'job').eq('local_id', String(jobId)).maybeSingle())
    if (!m?.synced_at) return { uuid: null, reason: 'servicem8_job_pending', generation: c.generation }
    return { uuid: m.external_uuid, generation: c.generation }
  }

  async function staffDayActivities(businessId, staffUuid, dayStartUtc, dayEndUtc, tz) {
    const filter = `staff_uuid eq '${staffUuid}' and activity_was_scheduled eq 1 and active eq 1 and start_date ge '${wallClock(dayStartUtc, tz).slice(0, 10)} 00:00:00' and start_date le '${wallClock(dayEndUtc, tz).slice(0, 10)} 23:59:59'`
    const r = await sm8.request(businessId, `/jobactivity.json?$filter=${encodeURIComponent(filter)}`)
    return Array.isArray(r.data) ? r.data : []
  }

  /**
   * @param {{businessId, journeyId, jobId, quoteId, customerId, slot:{startUtc,endUtc,staffIds:string[]}, job:{address, services, elapsedMin}}} p
   * @returns {Promise<{ok:boolean, reason?:string, retry?:boolean, activityUuids?:string[], jobUuid?:string, bookingIds?:string[]}>}
   */
  async function create(p) {
    const key = `journey:${p.journeyId}:${p.slot.startUtc}`
    const staff = (p.slot.staffIds || []).map((s) => String(s))
    if (!staff.length) return { ok: false, reason: 'no_staff_on_slot' }
    // Already written (retry after a crash)?
    const prior = await unwrap(db.from('ai_bookings').select('id,status,servicem8_activity_uuid,servicem8_job_uuid,staff_key').eq('business_id', p.businessId).like('idempotency_key', `${key}%`))
    if (prior.length && prior.every((b) => ['written', 'confirmed'].includes(b.status))) return { ok: true, duplicate: true, activityUuids: prior.map((b) => b.servicem8_activity_uuid), jobUuid: prior[0].servicem8_job_uuid, bookingIds: prior.map((b) => b.id) }
    // 1. reserve
    const ids = []
    for (const s of staff) {
      const { data, error } = await db.from('ai_bookings').insert({ business_id: p.businessId, journey_id: p.journeyId, job_id: p.jobId, customer_id: p.customerId, staff_key: s, start_utc: p.slot.startUtc, end_utc: p.slot.endUtc, status: 'reserved', idempotency_key: `${key}:${s}` }).select('id,status').maybeSingle()
      if (error) {
        if (error.code === '23505') {
          const mine = await unwrap(db.from('ai_bookings').select('id,status').eq('business_id', p.businessId).eq('idempotency_key', `${key}:${s}`).maybeSingle())
          if (mine && mine.status !== 'cancelled') { ids.push(mine.id); continue }
          await release(p.businessId, ids, 'slot_taken')
          return { ok: false, reason: 'slot_taken' }
        }
        await release(p.businessId, ids, error.message); throw error
      }
      ids.push(data.id)
    }
    // 2. the ServiceM8 job must exist (created by the TurnKey handoff)
    const sj = await sm8JobUuid(p.businessId, p.jobId)
    if (!sj.uuid) { await release(p.businessId, ids, sj.reason); return { ok: false, reason: sj.reason, retry: sj.reason === 'servicem8_job_pending' } }
    const tz = await timeZone(p.businessId)
    const start = Date.parse(p.slot.startUtc), end = Date.parse(p.slot.endUtc)
    // 3. live overlap re-check per crew member
    for (const s of staff) {
      const uuid = s.replace(/^servicem8:/, '')
      if (!/^[0-9a-f-]{36}$/i.test(uuid)) continue
      let existing
      try { existing = await staffDayActivities(p.businessId, uuid, p.slot.startUtc, p.slot.endUtc, tz) } catch (e) { await release(p.businessId, ids, 'servicem8_unavailable'); throw Object.assign(new Error('ServiceM8 is unavailable; booking will be retried'), { code: 'SM8_UNAVAILABLE' }) }
      const clash = existing.find((a) => { const as = parseWall(a.start_date, tz), ae = parseWall(a.end_date, tz); return as && ae && overlaps(start - setupBufferMin * 60000, end + setupBufferMin * 60000, as, ae) })
      if (clash) { await release(p.businessId, ids, 'slot_taken'); return { ok: false, reason: 'slot_taken', clashWith: clash.uuid } }
    }
    // 3b. shared gear (one set of window cleaning equipment): not on two jobs at once, whichever crew has it
    if (sm8.readList) {
      const rules = (await (async () => unwrap(db.from('businesses').select('pricing_config').eq('id', p.businessId).maybeSingle()))().catch(() => null))?.pricing_config?.schedulingRules || {}
      const kits = equipmentRules(rules)
      const needs = kitsFor({ services: p.job?.services || [] }, kits)
      if (needs.length) {
        let gear
        try { gear = await createEquipmentCheck({ readList: sm8.readList }).clash(p.businessId, { jobUuid: sj.uuid, needs, startWall: wallClock(p.slot.startUtc, tz), endWall: wallClock(p.slot.endUtc, tz), kits }) } catch (e) { await release(p.businessId, ids, 'servicem8_unavailable'); throw Object.assign(new Error('ServiceM8 is unavailable; booking will be retried'), { code: 'SM8_UNAVAILABLE' }) }
        if (gear) { await release(p.businessId, ids, 'equipment_taken'); return { ok: false, reason: 'slot_taken', clashWith: `equipment:${gear.key}` } }
      }
    }
    // 4. write
    const activityUuids = []
    try {
      for (const s of staff) {
        const uuid = s.replace(/^servicem8:/, '')
        const r = await sm8.request(p.businessId, '/jobactivity.json', { method: 'POST', generation: sj.generation, body: { job_uuid: sj.uuid, staff_uuid: uuid, start_date: wallClock(p.slot.startUtc, tz), end_date: wallClock(p.slot.endUtc, tz), activity_was_scheduled: 1 } })
        const au = r.recordUuid || r.data?.uuid || null
        activityUuids.push(au)
        await unwrap(db.from('ai_bookings').update({ status: 'written', servicem8_job_uuid: sj.uuid, servicem8_activity_uuid: au, updated_at: new Date(now()).toISOString() }).eq('business_id', p.businessId).eq('idempotency_key', `${key}:${s}`))
      }
    } catch (e) {
      // Partial writes stay recorded as written; the rest fail and will be retried by the journey.
      await unwrap(db.from('ai_bookings').update({ status: 'failed', last_error: String(e.message).slice(0, 300) }).eq('business_id', p.businessId).in('id', ids).eq('status', 'reserved'))
      throw Object.assign(new Error('ServiceM8 booking write failed; it will be retried'), { code: 'SM8_WRITE_FAILED', cause: e })
    }
    // The crew's brief on the ServiceM8 job: people, gear and the estimated cost. Never blocks the booking.
    if (p.job?.services?.length) {
      const plan = planJob({ services: p.job.services, storeys: p.job.storeys, elapsedMin: p.job.elapsedMin, costExGst: p.job.costExGst })
      await sm8.request(p.businessId, '/note.json', { method: 'POST', generation: sj.generation, body: { related_object: 'job', related_object_uuid: sj.uuid, note: planNote(plan) } }).catch(() => null)
    }
    // Mirror onto the TurnKey job so the calendar and crew app see it immediately.
    if (p.jobId) {
      const job = await unwrap(db.from('jobs').select('details,status').eq('business_id', p.businessId).eq('id', p.jobId).maybeSingle())
      if (job) await unwrap(db.from('jobs').update({ scheduled_date: wallClock(p.slot.startUtc, tz).slice(0, 10), status: ['completed', 'paid'].includes(job.status) ? job.status : 'scheduled', details: { ...(job.details || {}), booking: { startUtc: p.slot.startUtc, endUtc: p.slot.endUtc, staff, servicem8ActivityUuids: activityUuids, bookedBy: 'duet_ai', label: formatNz(new Date(start)) } } }).eq('business_id', p.businessId).eq('id', p.jobId))
    }
    return { ok: true, activityUuids, jobUuid: sj.uuid, bookingIds: ids, label: formatNz(new Date(start)) }
  }

  async function release(businessId, ids, reason) {
    if (!ids.length) return
    await db.from('ai_bookings').update({ status: 'cancelled', last_error: reason || null }).eq('business_id', businessId).in('id', ids).eq('status', 'reserved')
  }

  /** Cancel this journey's own booking only. Never touches other activities. */
  async function cancel({ businessId, journeyId, booking, reason }) {
    const rows = await unwrap(db.from('ai_bookings').select('id,servicem8_activity_uuid,status').eq('business_id', businessId).eq('journey_id', journeyId).in('status', ['reserved', 'written', 'confirmed']))
    const errors = []
    for (const b of rows) {
      if (b.servicem8_activity_uuid) {
        try { await sm8.request(businessId, `/jobactivity/${b.servicem8_activity_uuid}.json`, { method: 'POST', body: { active: 0 } }) } catch (e) { errors.push(e.message); continue }
      }
      await unwrap(db.from('ai_bookings').update({ status: 'cancelled', last_error: reason || null, updated_at: new Date(now()).toISOString() }).eq('id', b.id))
    }
    if (errors.length) throw Object.assign(new Error('Could not cancel the ServiceM8 booking; a person must check the schedule'), { code: 'SM8_CANCEL_FAILED' })
    if (booking?.jobId || rows.length) {
      const jobId = booking?.jobId
      if (jobId) { const job = await unwrap(db.from('jobs').select('details').eq('business_id', businessId).eq('id', jobId).maybeSingle()); if (job) await db.from('jobs').update({ scheduled_date: null, details: { ...(job.details || {}), booking: null, bookingCancelled: { at: new Date(now()).toISOString(), reason } } }).eq('business_id', businessId).eq('id', jobId) }
    }
    return { ok: true, cancelled: rows.length }
  }

  function parseWall(s, tz) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(s || '').trim())
    if (!m) return null
    // Find the UTC instant whose wall clock in tz equals the given parts (DST-safe iteration).
    let guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0))
    for (let i = 0; i < 3; i++) {
      const shown = wallClock(new Date(guess).toISOString(), tz)
      const sm = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(shown)
      const shownUtc = Date.UTC(+sm[1], +sm[2] - 1, +sm[3], +sm[4], +sm[5], +sm[6])
      const target = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0))
      const adj = target - shownUtc
      if (!adj) break
      guess += adj
    }
    return guess
  }

  return { create, cancel, wallClock, parseWall, timeZone }
}
