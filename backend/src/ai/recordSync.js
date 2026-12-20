// Everything Radar and ServiceM8 do lands on the TurnKey record the way the app's
// own buttons would write it (Elliot, 21 Dec 2026: "radar information transfers to
// turnkey ... follow ups, analytics, bookings and everything").
//
// The ServiceM8 state sync (sync_servicem8_job_state) already copies status and
// the booking onto jobs.details (serviceM8Status, serviceM8Booking) but stamps no
// milestones, so analytics (TK_SALES, TK_METRICS, TK_LEAD_RESPONSE) missed them.
// This sweep fills them in from that evidence, once each:
//   accepted  -> wonAt, clientResponded, follow-ups cleared, "Quote accepted" history
//   reopened  -> lost stamps removed when an Unsuccessful job comes back
//   lost      -> lostAt / lostReason / lostFromStage, "Quote unsuccessful" history
//   booked    -> "Booked" history, start minute and duration for the calendar
//   follow-up -> each Radar follow-up in history, nextFollowUpAt to the next step
// and marks ServiceM8-quoted records followupsBy:'radar' so TurnKey's own
// follow-up emails never double up on Radar's.

import { QUOTE_FOLLOW_UP_STEPS } from './quoteFollowUps.js'

const DAY = 86400000
const WON_SM8 = new Set(['Work Order', 'Completed'])
const WON_STAGES = new Set(['won', 'scheduled', 'completed', 'paid'])
const OPEN_STAGES = new Set(['quoted', 'followup', 'contacted', 'quoting'])

const ms = (v) => (typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN)
const okTime = (t) => Number.isFinite(t) && t > Date.parse('2020-01-01')

/** Minutes after midnight in Auckland, for the calendar's scheduledStartMin. */
export function nzMinutes(iso) {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return null
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(t)).map((x) => [x.type, x.value]))
  return Number(p.hour) * 60 + Number(p.minute)
}

/**
 * What a record needs, from evidence already gathered. Pure.
 * @returns {{ status?:string, details:object, quoteStatus?:string, events:string[] } | null}
 */
export function planRecord(job, { now, mapped = false, declined = false, followUps = [], steps = QUOTE_FOLLOW_UP_STEPS } = {}) {
  const d0 = job.details || {}
  const d = { ...d0 }
  const history = Array.isArray(d.salesHistory) ? [...d.salesHistory] : []
  const events = []
  let quoteStatus = null
  const sm8 = d.serviceM8Status || null
  const when = now
  const push = (h) => history.push({ automatic: true, by: 'radar', ...h })

  // The app does arithmetic on quoteSentAt: epoch ms, never an ISO string.
  if (typeof d.quoteSentAt === 'string' && okTime(Date.parse(d.quoteSentAt))) { d.quoteSentAt = Date.parse(d.quoteSentAt); events.push('quote_time_fixed') }
  if (mapped && d.followupsBy !== 'radar' && (OPEN_STAGES.has(job.status) || d.quoteSentAt)) { d.followupsBy = 'radar'; events.push('followups_by_radar') }

  // Undo the 20 Dec 2026 12:26–12:45 UTC run that dated old ServiceM8 states to that moment. Stale copies of
  // those records (open app tabs, an old worker) kept saving them back, so the sweep keeps removing them.
  const BAD_FROM = Date.parse('2026-12-20T12:20:00Z'), BAD_TO = Date.parse('2026-12-20T12:50:00Z')
  const badEntry = (h) => h?.by === 'radar' && h.automatic && (h.label === 'Quote unsuccessful' || /^Booked for /.test(h.label || '')) && h.at >= BAD_FROM && h.at < BAD_TO
  if (history.some(badEntry) || (d.lostNote === 'Marked Unsuccessful in ServiceM8' && ms(d.lostAt) < BAD_TO)) {
    const keep = history.filter((h) => !badEntry(h)); history.length = 0; history.push(...keep)
    if (d.lostNote === 'Marked Unsuccessful in ServiceM8' && ms(d.lostAt) < BAD_TO) for (const k of ['lostAt', 'lostReason', 'lostNote', 'lostFromStage']) delete d[k]
    events.push('incident_cleaned')
  }
  // First sight of a record: note where it stands and stamp nothing. ServiceM8 does not say when a
  // job changed status, so only changes seen from here on are dated (within one sweep).
  if (!('radarSeenSm8' in d)) {
    d.radarSeenSm8 = sm8
    const b0 = d.serviceM8Booking
    d.radarBookingLogged = b0?.startAt ? (b0.activityUuid || b0.startAt) : null
    events.push('baseline')
    d.salesHistory = history
    return { details: d, quoteStatus: null, events }
  }
  const changedStatus = sm8 !== d.radarSeenSm8
  d.radarSeenSm8 = sm8
  const won = WON_SM8.has(sm8) && changedStatus
  if (changedStatus) events.push('status_seen')
  if (won) {
    if (!okTime(ms(d.wonAt))) {
      d.wonAt = when; d.clientResponded = true; d.nextFollowUpAt = null
      push({ at: when, from: d.lostAt ? 'cancelled' : job.status, to: 'won', label: 'Quote accepted' })
      events.push('won'); quoteStatus = 'accepted'
    }
    if (d.lostAt || d.lostReason) {
      for (const k of ['lostAt', 'lostReason', 'lostNote', 'lostFromStage']) delete d[k]
      push({ at: when, to: 'won', label: 'Came back and accepted (reopened)' })
      events.push('reopened'); quoteStatus = 'accepted'
    }
  } else if (changedStatus && sm8 === 'Unsuccessful' && !okTime(ms(d.wonAt)) && !okTime(ms(d.approvedAt)) && !d.lostAt) {
    d.lostAt = when; d.lostReason = declined ? 'other' : 'no_response'; d.lostFromStage = d.quoteSentAt ? 'quoted' : (job.status === 'cancelled' ? 'quoted' : job.status)
    d.lostNote = declined ? 'Customer declined by email (Radar)' : 'Marked Unsuccessful in ServiceM8'
    d.nextFollowUpAt = null
    push({ at: when, from: d.lostFromStage, to: 'cancelled', label: 'Quote unsuccessful' })
    events.push('lost'); quoteStatus = 'declined'
  }

  const b = d.serviceM8Booking
  if (b?.startAt && d.radarBookingLogged !== (b.activityUuid || b.startAt)) {
    const start = nzMinutes(b.startAt)
    if (start != null) d.scheduledStartMin = start
    const dur = Math.round((Date.parse(b.endAt) - Date.parse(b.startAt)) / 60000)
    if (dur > 0) d.scheduledDurationMin = dur
    d.radarBookingLogged = b.activityUuid || b.startAt
    push({ at: now, to: 'scheduled', label: `Booked for ${String(b.startAt).slice(0, 10)}` })
    events.push('booked')
  }

  const logged = new Set((Array.isArray(d.radarFollowUps) ? d.radarFollowUps : []).map((f) => f.step))
  const fresh = followUps.filter((f) => !logged.has(f.step)).sort((a, b2) => a.step - b2.step)
  if (fresh.length) {
    d.radarFollowUps = [...(d.radarFollowUps || []), ...fresh.map((f) => ({ step: f.step, at: f.at }))]
    for (const f of fresh) push({ at: f.at, label: `Follow-up ${f.step} sent (Radar)` })
    events.push('followups')
  }
  // Next follow-up date for the Follow-ups page, while the quote is still open.
  if (!WON_SM8.has(sm8) && !WON_STAGES.has(job.status) && !d.lostAt && OPEN_STAGES.has(job.status) && okTime(ms(d.quoteSentAt)) && d.followupsBy === 'radar') {
    const done = Math.max(0, ...[...logged, ...fresh.map((f) => f.step)])
    const next = steps.find((s) => s.step > done && (s.body || s.days))
    const iso = next ? new Date(ms(d.quoteSentAt) + next.days * DAY).toISOString() : null
    if (d.nextFollowUpAt !== iso) { d.nextFollowUpAt = iso; events.push('next_followup') }
  }

  if (!events.length) return null
  d.salesHistory = history
  return { details: d, quoteStatus, events }
}

/** "Mon 4 Jan, 10:00am" in Auckland. */
export function nzWhen(iso) {
  const t = new Date(iso)
  if (!Number.isFinite(t.getTime())) return String(iso || '')
  const day = new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', weekday: 'short', day: 'numeric', month: 'short' }).format(t).replace(/,/g, '')
  const time = new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', hour: 'numeric', minute: '2-digit', hour12: true }).format(t).replace(/\s/g, '').toLowerCase()
  return `${day}, ${time}`
}

/** The phone notification for a booking that is in ServiceM8. */
export function bookingNotice({ customer, address, booking, staffNames = [], services = [], total = null }) {
  const price = Number(total) > 0 ? ` · $${Math.round(Number(total)).toLocaleString('en-NZ')}` : ''
  return {
    title: `Booked · ${nzWhen(booking.startAt)} · ${customer || 'customer'}`.slice(0, 90),
    message: [`${services.length ? services.join(', ') : 'Job'}${price}`, ['In ServiceM8 ✓', staffNames.join(' + ') || null, address || null].filter(Boolean).join(' · ')].join('\n').slice(0, 300),
  }
}

export function createRecordSync({ db, log = async () => {}, notify = null, now = () => Date.now(), lookbackDays = 60 }) {
  const unwrap = async (q) => { const r = await q; if (r.error) throw r.error; return r.data || [] }
  const chunks = (xs, n = 100) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n))

  async function sweep(businessId, { dryRun = false } = {}) {
    const since = new Date(now() - lookbackDays * DAY).toISOString()
    const jobs = await unwrap(db.from('jobs').select('id,status,details,quote_id,customer_id').eq('business_id', businessId).in('status', ['contacted', 'quoting', 'quoted', 'followup', 'won', 'scheduled', 'completed', 'cancelled']).gte('created_at', since).limit(2000))
    if (!jobs.length) return { checked: 0, changed: [] }
    const ids = jobs.map((j) => String(j.id))
    const uuidOf = new Map()
    for (const part of chunks(ids)) {
      const maps = await unwrap(db.from('external_object_mappings').select('local_id,external_uuid').eq('business_id', businessId).eq('object_type', 'job').in('local_id', part)).catch(() => [])
      for (const m of maps) uuidOf.set(String(m.local_id), String(m.external_uuid).toLowerCase())
    }
    const idOf = new Map([...uuidOf].map(([id, u]) => [u, id]))
    const declined = new Set((await unwrap(db.from('ai_quote_replies').select('job_uuid,kind').eq('business_id', businessId).eq('kind', 'decline')).catch(() => [])).map((r) => String(r.job_uuid).toLowerCase()))
    const fuRows = await unwrap(db.from('ai_activity_log').select('stage,outcome,detail,created_at').eq('business_id', businessId).eq('stage', 'quote_followup').eq('outcome', 'success').gte('created_at', since).limit(2000)).catch(() => [])
    const followUps = new Map()
    for (const r of fuRows) {
      const id = idOf.get(String(r.detail?.jobUuid || '').toLowerCase())
      if (!id || !r.detail?.step) continue
      followUps.set(id, [...(followUps.get(id) || []), { step: Number(r.detail.step), at: Date.parse(r.created_at) }])
    }
    const changed = []
    for (const job of jobs) {
      const id = String(job.id), uuid = uuidOf.get(id)
      const opts = { now: now(), mapped: !!uuid, declined: uuid ? declined.has(uuid) : false, followUps: followUps.get(id) || [] }
      if (!planRecord(job, opts)) continue
      // Plan again on the record as it is right now: the bulk read can be minutes old by the time this
      // job's turn comes, and writing from it would undo anything changed in between.
      const fresh = dryRun ? job : (await db.from('jobs').select('id,status,details,quote_id,customer_id').eq('business_id', businessId).eq('id', job.id).maybeSingle()).data
      if (!fresh) continue
      const plan = planRecord(fresh, opts)
      if (!plan) continue
      changed.push({ jobId: job.id, events: plan.events })
      if (dryRun) continue
      // Only write a record that is still where we read it; a staff change in between wins.
      const r = await db.from('jobs').update({ details: plan.details }).eq('business_id', businessId).eq('id', job.id).eq('status', fresh.status).select('id')
      if (r.error) { changed.at(-1).error = r.error.message; continue }
      if (plan.quoteStatus && fresh.quote_id) await db.from('quotes').update({ status: plan.quoteStatus }).eq('business_id', businessId).eq('id', fresh.quote_id)
      // Tell the owner about a new booking (not the backlog the first sweep finds).
      const b = plan.details.serviceM8Booking
      if (notify && plan.events.includes('booked') && b?.startAt && Date.parse(b.startAt) > now()) {
        const cust = fresh.customer_id ? (await db.from('customers').select('name,address').eq('id', job.customer_id).maybeSingle()).data : null
        const staff = (await db.from('ai_staff_profiles').select('staff_key,display_name').eq('business_id', businessId)).data || []
        const staffNames = (b.assignedStaffIds || []).map((k) => staff.find((x) => x.staff_key === k)?.display_name?.split(' ')[0]).filter(Boolean)
        const services = (Array.isArray(plan.details.services) ? plan.details.services : []).map((x) => (typeof x === 'string' ? x : x?.label || x?.name || x?.service)).filter(Boolean).slice(0, 4)
        const n = bookingNotice({ customer: cust?.name, address: cust?.address, booking: b, staffNames, services, total: plan.details.total })
        await Promise.resolve(notify({ business_id: businessId, type: 'booking_confirmed', title: n.title, message: n.message, url: '/index.html?open=ai&tab=activity' })).catch(() => {})
      }
    }
    const count = (e) => changed.filter((c) => c.events.includes(e)).length
    const real = changed.filter((c) => c.events.some((e) => ['won', 'reopened', 'lost', 'booked', 'followups'].includes(e)))
    if (!dryRun && real.length) await log(businessId, { automation: 'email_assistant', stage: 'records_synced', outcome: 'success', summary: `TurnKey records updated: ${count('won')} accepted, ${count('lost')} lost, ${count('booked')} booked, ${count('followups')} follow-ups, ${count('reopened')} reopened`, detail: { changed: real.slice(0, 50) } }).catch(() => {})
    return { checked: jobs.length, changed, summary: { won: count('won'), lost: count('lost'), reopened: count('reopened'), booked: count('booked'), followups: count('followups'), quoteTimesFixed: count('quote_time_fixed'), followupsByRadar: count('followups_by_radar'), nextFollowUp: count('next_followup') } }
  }

  return { sweep }
}
