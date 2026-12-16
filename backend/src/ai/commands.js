// The Radar prompt box, without a model. A staff member types a plain request
// ("see if the Thursday booking can move to Friday", "what's the weather this
// week", "chase the quotes", "review requests", "payment reminders") and this
// module reads it with fixed rules, looks the facts up (ServiceM8 schedule mirror,
// forecast, quotes, invoices), and answers with findings plus proposed customer
// messages. Nothing is sent from here: every message becomes an approval item
// and goes out only when a person approves it. Nothing is invented: every
// figure, date and name comes from the records read.
import { nzDateString, nzToUtc, nzWeekday, formatNz, haversineKm } from './scheduling.js'
import { renderTemplate } from './templates.js'

const DAY_INDEX = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 }
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const DAY_TOKEN = /\b(today|tomorrow|tmrw|(?:next |this )?(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|(?:the )?\d{1,2}(?:st|nd|rd|th)?(?: (?:of )?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*)?)\b/gi

function addDays(dateStr, n) { const d = new Date(`${dateStr}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
function weekdayOf(dateStr) { return new Date(`${dateStr}T12:00:00Z`).getUTCDay() }

/** Turn a day phrase into an Auckland calendar date on or after today. Null when it is not a date. */
export function resolveDay(token, today) {
  const t = String(token || '').trim().toLowerCase().replace(/^the /, '')
  if (!t) return null
  if (t === 'today') return today
  if (t === 'tomorrow' || t === 'tmrw') return addDays(today, 1)
  let m = t.match(/^(?:(next|this) )?(mon|tue|wed|thu|fri|sat|sun)[a-z]*$/)
  if (m) {
    const want = DAY_INDEX[m[2]], cur = weekdayOf(today)
    let ahead = (want - cur + 7) % 7
    if (m[1] === 'next') ahead += 7
    return addDays(today, ahead)
  }
  if ((m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/))) return t
  if ((m = t.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/))) {
    const y = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : Number(today.slice(0, 4))
    return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
  }
  if ((m = t.match(/^(\d{1,2})(?:st|nd|rd|th)?(?: (?:of )?([a-z]{3})[a-z]*)?$/))) {
    const day = Number(m[1]); if (day < 1 || day > 31) return null
    let month = m[2] ? MONTHS.indexOf(m[2]) + 1 : Number(today.slice(5, 7)); if (!month) return null
    let year = Number(today.slice(0, 4))
    let out = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    if (out < today) { if (m[2]) year++; else month = month === 12 ? (year++, 1) : month + 1; out = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` }
    return out
  }
  return null
}

/**
 * Read a staff request. Pure: same text and date give the same result.
 * @returns {{intent:string, days:string[], from?:string, to?:string, day?:string, horizonDays?:number, text:string, needs?:string}}
 */
export function parseCommand(text, { today }) {
  const raw = String(text || '').trim().slice(0, 300)
  const t = raw.toLowerCase().replace(/[“”]/g, '"').replace(/\s+/g, ' ')
  const days = []
  for (const m of t.matchAll(DAY_TOKEN)) { const d = resolveDay(m[1], today); if (d && !days.includes(d)) days.push(d) }
  const has = (re) => re.test(t)
  const base = { text: raw, days }
  const horizon = has(/next week/) ? 14 : has(/fortnight|two weeks|14 days/) ? 14 : 7

  const weather = has(/\b(weather|forecast|washable|rain\w*|wind|windy|dry days?|wet)\b/)
  const move = has(/\b(move|moved|moving|shift|shifted|push|pushed|bump|reschedul\w*|rebook\w*|change|swap)\b/) || has(/\bcan\b.*\b(go|be done)\b.*\b(on|to)\b/)
  if (weather && move) return { ...base, intent: 'weather_reschedule', horizonDays: horizon }
  if (weather) return { ...base, intent: 'weather', horizonDays: horizon, day: days[0] }
  if (move && has(/\b(booking|bookings|job|jobs|booked|appointment|appointments|work)\b/) || (move && days.length >= 2)) {
    if (days.length >= 2) return { ...base, intent: 'move_booking', from: days[0], to: days[1] }
    if (days.length === 1) return { ...base, intent: 'move_booking', from: days[0], needs: 'Which day should it move to? For example "move Thursday to Friday".' }
    return { ...base, intent: 'move_booking', needs: 'Which day are the bookings on, and which day should they move to?' }
  }
  if (has(/\b(follow[- ]?ups?|chase|chasing|nudge)\b/)) return { ...base, intent: 'followups' }
  if (has(/\breviews?\b/)) return { ...base, intent: 'reviews' }
  if (has(/\b(payment|payments|invoice|invoices|overdue|unpaid|owe|owes|owing|debtors?)\b/)) return { ...base, intent: 'payments' }
  if (days.length && has(/\b(what|whats|what's|who|who's|whos|show|list|bookings?|booked|scheduled|schedule|on|jobs?)\b/)) return { ...base, intent: 'schedule_day', day: days[0] }
  if (has(/^(help|\?|what can you do)/)) return { ...base, intent: 'help' }
  return { ...base, intent: 'unknown' }
}

export const HELP = [
  'Move bookings: "see if the Thursday bookings can move to Friday"',
  'A day\'s schedule: "what\'s on Monday"',
  'Weather: "weather this week", "which bookings are at risk from rain"',
  'Weather moves: "reschedule rained-out jobs" (finds the next dry day each crew is free)',
  'Quotes: "follow ups" (quotes still waiting after ServiceM8\'s own reminders)',
  'Reviews: "review requests" (recently completed, paid jobs)',
  'Payments: "payment reminders" (invoices sent and still unpaid)',
  'Add how to say it: "move Thursday to Friday, apologise for the rain" rewords the messages',
]

/** Nova's messages for the prompt box. Only the named placeholders are filled, from records. */
export const COMMAND_TEMPLATES = Object.freeze({
  move_request: {
    subject: 'Your {{service_summary}} booking on {{from_label}}',
    body: `Hi {{first_name}},

Quick one about your {{service_summary}} booked for {{from_label}}. Would it work for you if we came on {{to_label}} instead, around the same time ({{time_label}})?

If that's fine, just reply "yes" and we'll lock it in. If it doesn't suit, tell us a day that does and we'll sort it.

Cheers,
{{sender}}`,
  },
  weather_move: {
    subject: 'Weather on {{from_label}}: can we rebook your {{service_summary}}?',
    body: `Hi {{first_name}},

The forecast for {{from_label}} is looking {{weather_reason}}, and a wash in that isn't fair on you or the finish. The next clear day we have free is {{to_label}}, around {{time_label}}.

Does that work? Reply "yes" and it's done, or tell us another day that suits. Sorry for the shuffle, Auckland weather does what it likes.

Cheers,
{{sender}}`,
  },
  quote_followup: {
    subject: 'Your quote for {{address}}',
    body: `Hi {{first_name}},

Just checking in on the quote we sent for {{address}} ({{total}} incl. GST). No pressure at all. If the timing isn't right that's fine, and if something in the quote doesn't sit right, the price, the scope or when we could do it, I'd rather know so I can fix it.

Happy to answer anything.

Cheers,
{{sender}}`,
  },
  review_request: {
    subject: 'Thanks from the Nova team',
    body: `Hi {{first_name}},

Thanks again for having us round to {{address}}. Hope the place is looking the way you wanted.

If you've got a minute, a quick Google review helps a small business like ours more than you'd think: {{review_url}}

And if anything isn't right, reply here first and we'll come back and sort it.

Cheers,
{{sender}}`,
  },
  payment_reminder: {
    subject: 'Invoice for {{address}}',
    body: `Hi {{first_name}},

Hope all's well. Just a nudge that the invoice for the work at {{address}} ({{total}} incl. GST) is still showing as unpaid on our side. If it's already on its way, ignore this and thank you.

If anything about the invoice needs sorting, reply here and we'll fix it.

Cheers,
{{sender}}`,
  },
})

const NZ_TIME = new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', hour: 'numeric', minute: '2-digit' })
const NZ_DAY = new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', weekday: 'long', day: 'numeric', month: 'long' })
export function dayLabel(dateStr) { return NZ_DAY.format(nzToUtc(dateStr, '12:00')).replace(',', '') }
const first = (name) => String(name || '').trim().split(/\s+/)[0] || 'there'
const nzd = (v) => (Number.isFinite(Number(v)) ? '$' + Math.round(Number(v)).toLocaleString('en-NZ') : '')
const sm8Wall = (iso) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Pacific/Auckland', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(iso)).map((x) => [x.type, x.value])); return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}` }
const sm8Date = (wall) => (wall ? String(wall).slice(0, 10) : null)

/**
 * @param {object} deps
 * @param {object} deps.db Supabase client
 * @param {() => number} [deps.now]
 * @param {(businessId:string) => Promise<{forecast(lat,lng), forDate(lat,lng,date)}>} deps.weatherFor
 * @param {(businessId:string, path:string) => Promise<Array>} [deps.readList] ServiceM8 GET list; null when ServiceM8 is not connected
 * @param {(businessId:string, path:string, opts:object) => Promise<{data}>} [deps.sm8Request] ServiceM8 write (moving an activity)
 * @param {(businessId:string) => Promise<string>} deps.senderName
 * @param {(businessId:string, item:object) => Promise<{id?:string, duplicate?:boolean}>} deps.enqueueApproval
 * @param {(businessId:string, entry:object) => Promise<void>} deps.log
 */
export function createCommandRunner({ db, now = () => Date.now(), weatherFor, readList = null, sm8Request = null, senderName, enqueueApproval, log , ai = null }) {
  const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }
  const today = () => nzDateString(new Date(now()))

  async function business(businessId) {
    const b = await unwrap(db.from('businesses').select('name,phone,home_lat,home_lng,region_lat,region_lng,post_job_settings').eq('id', businessId).maybeSingle())
    const lat = Number(b?.home_lat ?? b?.region_lat), lng = Number(b?.home_lng ?? b?.region_lng)
    return { name: b?.name || 'Nova Exterior', phone: b?.phone || '', lat: Number.isFinite(lat) ? lat : -36.8485, lng: Number.isFinite(lng) ? lng : 174.7633, reviewUrl: String(b?.post_job_settings?.reviewUrl || '') }
  }

  /** Bookings mirrored from ServiceM8 (and any TurnKey-made ones) that start on an Auckland calendar day. */
  async function bookingsBetween(businessId, fromDate, toDate) {
    const rows = await unwrap(db.from('calendar_events').select('id,external_id,title,start_time,end_time,details,source').eq('business_id', businessId).gte('start_time', nzToUtc(fromDate, '00:00').toISOString()).lte('start_time', nzToUtc(toDate, '23:59').toISOString()).order('start_time'))
    return rows.map((e) => {
      const d = e.details || {}
      return {
        id: e.id, activityUuid: e.source === 'servicem8' ? e.external_id : null, jobUuid: d.jobUuid || null, title: e.title || d.personName || 'Booking',
        name: d.personName || e.title || '', email: d.email || '', phone: d.phone || '', address: d.address || '', services: d.services || [],
        staffIds: Array.isArray(d.assignedStaffIds) && d.assignedStaffIds.length ? d.assignedStaffIds : null, staffNames: d.assignedStaff || [],
        startUtc: e.start_time, endUtc: e.end_time, date: nzDateString(new Date(e.start_time)), time: NZ_TIME.format(new Date(e.start_time)), status: d.status || '',
      }
    }).filter((b) => !/^(completed|unsuccessful|cancelled)$/i.test(b.status))
  }
  const bookingsOn = (businessId, date) => bookingsBetween(businessId, date, date)
  const staffProfiles = (businessId) => unwrap(db.from('ai_staff_profiles').select('staff_key,display_name,unavailable_days,active').eq('business_id', businessId).eq('active', true))
  const serviceSummary = (b) => (b.services?.length ? b.services.slice(0, 3).map((s) => String(s).toLowerCase()).join(' and ') : 'exterior clean')

  /** Could this booking happen on `toDate` at the same time? Checks the day, the crew's other bookings, their days off and the forecast. */
  async function canMove(businessId, b, toDate, { bookingsThatDay, staff, wx, home }) {
    const reasons = []
    const wd = nzWeekday(toDate)
    if (wd === 'Sun') reasons.push('Sunday is not a work day')
    if (toDate < today()) reasons.push('that day has passed')
    const durMs = new Date(b.endUtc) - new Date(b.startUtc)
    const startUtc = nzToUtc(toDate, new Intl.DateTimeFormat('en-GB', { timeZone: 'Pacific/Auckland', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(new Date(b.startUtc)))
    const endUtc = new Date(startUtc.getTime() + durMs)
    const crew = b.staffIds || staff.map((s) => s.staff_key)
    for (const s of staff.filter((s) => crew.includes(s.staff_key))) if ((s.unavailable_days || []).includes(wd)) reasons.push(`${s.display_name || 'a crew member'} is off on ${wd}`)
    const clash = bookingsThatDay.filter((o) => o.id !== b.id && (o.staffIds || staff.map((s) => s.staff_key)).some((id) => crew.includes(id)) && new Date(o.startUtc) < endUtc && startUtc < new Date(o.endUtc))
    for (const o of clash) reasons.push(`clashes with ${o.name || o.title} at ${o.time}`)
    let weather = { suitable: true, unknown: true, reason: 'not checked' }
    if (wx) weather = await wx.forDate(home.lat, home.lng, toDate).catch(() => ({ suitable: true, unknown: true, reason: 'forecast unavailable', risks: [] }))
    if (weather.suitable === false) reasons.push(`forecast: ${weather.reason}`)
    return { ok: reasons.length === 0, reasons, startUtc: startUtc.toISOString(), endUtc: endUtc.toISOString(), weather }
  }

  function draft(kind, vars, extra) {
    const t = COMMAND_TEMPLATES[kind]
    return { kind: 'email_draft', template: kind, subject: renderTemplate(t.subject, vars), bodyText: renderTemplate(t.body, vars), firstName: vars.first_name || null, facts: vars, ...extra }
  }

  async function moveBooking(businessId, p) {
    const [home, staff, from, dest, wx, sender] = await Promise.all([business(businessId), staffProfiles(businessId), bookingsOn(businessId, p.from), bookingsOn(businessId, p.to), weatherFor ? weatherFor(businessId).catch(() => null) : null, senderName(businessId)])
    const findings = [], proposals = [], warnings = []
    if (!from.length) return { summary: `Nothing is booked on ${dayLabel(p.from)}.`, findings, proposals, warnings }
    for (const b of from) {
      const r = await canMove(businessId, b, p.to, { bookingsThatDay: dest, staff, wx, home })
      const label = `${b.name || b.title}${b.address ? ', ' + b.address : ''} (${b.time}${b.staffNames.length ? ', ' + b.staffNames.join(' & ') : ''})`
      findings.push({ booking: label, ok: r.ok, detail: r.ok ? `Free on ${dayLabel(p.to)} at ${b.time}${r.weather.unknown ? ' (forecast not checked)' : r.weather.risks?.length ? '' : ', forecast clear'}` : r.reasons.join('; '), activityUuid: b.activityUuid, jobUuid: b.jobUuid })
      if (!r.ok) continue
      if (!b.email) { warnings.push(`${b.name || b.title}: no email on file, text them from the ServiceM8 job instead.`); continue }
      const vars = { first_name: first(b.name), service_summary: serviceSummary(b), from_label: dayLabel(p.from), to_label: dayLabel(p.to), time_label: b.time, sender }
      proposals.push(draft('move_request', vars, { to: b.email, title: `Ask ${b.name || b.title} to move ${dayLabel(p.from)} → ${dayLabel(p.to)}`, key: `move:${b.activityUuid || b.id}:${p.to}`, jobUuid: b.jobUuid, move: b.activityUuid ? { activityUuid: b.activityUuid, startUtc: r.startUtc, endUtc: r.endUtc } : null }))
    }
    const okCount = findings.filter((f) => f.ok).length
    return { summary: `${from.length} booking${from.length === 1 ? '' : 's'} on ${dayLabel(p.from)}; ${okCount} can move to ${dayLabel(p.to)}.`, findings, proposals, warnings }
  }

  async function scheduleDay(businessId, p) {
    const items = await bookingsOn(businessId, p.day)
    return { summary: items.length ? `${items.length} booking${items.length === 1 ? '' : 's'} on ${dayLabel(p.day)}.` : `Nothing is booked on ${dayLabel(p.day)}.`, findings: items.map((b) => ({ booking: `${b.time} ${b.name || b.title}${b.address ? ', ' + b.address : ''}`, ok: true, detail: [serviceSummary(b), b.staffNames.join(' & '), b.status].filter(Boolean).join(' · ') })), proposals: [], warnings: [] }
  }

  function verdict(day) {
    if (!day) return 'unknown'
    if (day.rain >= 70 || [95, 96, 99].includes(day.code)) return 'not suitable'
    if (day.rain >= 45 || day.wind >= 25) return 'marginal'
    return 'good'
  }
  async function weather(businessId, p, { propose = false } = {}) {
    const [home, wx, staff, sender] = await Promise.all([business(businessId), weatherFor ? weatherFor(businessId) : null, staffProfiles(businessId), senderName(businessId)])
    const warnings = [], proposals = []
    if (!wx) return { summary: 'Weather is not configured on this server.', findings: [], proposals, warnings }
    let days
    try { days = await wx.forecast(home.lat, home.lng) } catch (e) { return { summary: `The forecast could not be read: ${e.message}`, findings: [], proposals, warnings } }
    const start = today(), end = addDays(start, p.horizonDays || 7)
    const bookings = await bookingsBetween(businessId, start, end)
    const findings = days.filter((d) => d.date >= start && d.date <= end).map((d) => {
      const v = verdict(d), onDay = bookings.filter((b) => b.date === d.date)
      return { day: d.date, booking: `${dayLabel(d.date)}: ${v}`, ok: v === 'good', detail: `rain ${d.rain ?? '?'}%, wind ${d.wind ?? '?'} km/h${onDay.length ? ` · ${onDay.length} booking${onDay.length === 1 ? '' : 's'}: ${onDay.map((b) => b.name || b.title).join(', ')}` : ''}`, verdict: v, bookings: onDay }
    })
    const atRisk = findings.filter((f) => f.verdict !== 'good' && f.bookings.length)
    if (propose) {
      for (const f of atRisk) for (const b of f.bookings) {
        // The next good day within the horizon where the crew is free.
        let found = null
        for (const cand of findings.filter((c) => c.day > f.day && c.verdict === 'good')) {
          const r = await canMove(businessId, b, cand.day, { bookingsThatDay: bookings.filter((o) => o.date === cand.day), staff, wx: null, home })
          if (r.ok) { found = { day: cand.day, ...r }; break }
        }
        if (!found) { warnings.push(`${b.name || b.title} (${dayLabel(f.day)}): no clear day with the crew free in the next ${p.horizonDays || 7} days.`); continue }
        if (!b.email) { warnings.push(`${b.name || b.title}: no email on file, text them from the ServiceM8 job instead.`); continue }
        const d = days.find((x) => x.date === f.day)
        const vars = { first_name: first(b.name), service_summary: serviceSummary(b), from_label: dayLabel(f.day), to_label: dayLabel(found.day), time_label: b.time, weather_reason: d?.rain >= 45 ? `wet (${d.rain}% chance of rain)` : 'too windy for a clean finish', sender }
        proposals.push(draft('weather_move', vars, { to: b.email, title: `Weather: ask ${b.name || b.title} to move ${dayLabel(f.day)} → ${dayLabel(found.day)}`, key: `wxmove:${b.activityUuid || b.id}:${found.day}`, jobUuid: b.jobUuid, move: b.activityUuid ? { activityUuid: b.activityUuid, startUtc: found.startUtc, endUtc: found.endUtc } : null }))
      }
    }
    const good = findings.filter((f) => f.verdict === 'good').length
    return { summary: `${good} of ${findings.length} days look good for washing. ${atRisk.length ? `${atRisk.reduce((n, f) => n + f.bookings.length, 0)} booking(s) sit on marginal or wet days.` : 'No bookings are on wet days.'} Forecasts are planning guidance, not warnings.`, findings: findings.map(({ bookings: _b, ...f }) => f), proposals, warnings }
  }

  // ---- ServiceM8 reads for quotes, completed jobs and invoices ----
  async function sm8Jobs(businessId, filter) {
    if (!readList) return null
    return readList(businessId, `/job.json?$filter=${encodeURIComponent(filter)}`)
  }
  async function contactFor(businessId, companyUuid) {
    if (!readList || !companyUuid) return null
    const rows = await readList(businessId, `/companycontact.json?$filter=${encodeURIComponent(`company_uuid eq '${companyUuid}' and active eq 1`)}`).catch(() => [])
    const c = rows.find((x) => ['1', 1, true].includes(x.is_primary_contact)) || rows[0]
    return c ? { name: [c.first, c.last].filter(Boolean).join(' '), email: c.email || '', mobile: c.mobile || c.phone || '' } : null
  }
  const ageDays = (wall) => (wall ? Math.floor((now() - nzToUtc(sm8Date(wall), '12:00').getTime()) / 86400000) : null)
  async function alreadyProposed(businessId, keys) {
    if (!keys.length) return new Set()
    const rows = await unwrap(db.from('ai_approval_items').select('idempotency_key,status').eq('business_id', businessId).in('idempotency_key', keys))
    return new Set(rows.filter((r) => r.status !== 'rejected').map((r) => r.idempotency_key))
  }

  async function followups(businessId) {
    const warnings = [], proposals = [], findings = []
    const jobs = await sm8Jobs(businessId, "status eq 'Quote' and active eq 1")
    if (!jobs) return { summary: 'ServiceM8 is not connected, so quotes could not be read.', findings, proposals, warnings }
    const sender = await senderName(businessId)
    const open = jobs.map((j) => ({ ...j, age: ageDays(j.quote_date || j.date) })).filter((j) => j.age != null).sort((a, b) => b.age - a.age).slice(0, 40)
    const done = await alreadyProposed(businessId, open.map((j) => `followup:${j.uuid}:${today()}`))
    for (const j of open) {
      const total = Number(j.total_invoice_amount || 0)
      const stage = j.age < 14 ? `ServiceM8's own follow-up emails are still running (day ${j.age} of 14)` : j.age >= 30 ? 'past 30 days: ServiceM8 should have marked it Unsuccessful' : 'ServiceM8 reminders finished; a personal note is the next step'
      findings.push({ booking: `#${j.generated_job_id} ${j.job_address || ''}`, ok: j.age >= 14 && j.age < 30, detail: `${total ? nzd(total) + ' · ' : ''}quoted ${j.age} day${j.age === 1 ? '' : 's'} ago · ${stage}`, jobUuid: j.uuid })
      if (j.age < 14 || j.age >= 30 || done.has(`followup:${j.uuid}:${today()}`)) continue
      const c = await contactFor(businessId, j.company_uuid)
      if (!c?.email) { warnings.push(`#${j.generated_job_id}: no email on the ServiceM8 contact.`); continue }
      proposals.push(draft('quote_followup', { first_name: first(c.name), address: j.job_address || 'your place', total: nzd(total) || 'as quoted', sender }, { to: c.email, title: `Personal follow-up: #${j.generated_job_id} ${c.name}`, key: `followup:${j.uuid}:${today()}`, jobUuid: j.uuid }))
    }
    return { summary: `${open.length} quote${open.length === 1 ? '' : 's'} open in ServiceM8; ${proposals.length} ready for a personal follow-up.`, findings, proposals, warnings }
  }

  async function reviews(businessId) {
    const warnings = [], proposals = [], findings = []
    const since = sm8Wall(new Date(now() - 21 * 86400000).toISOString())
    const jobs = await sm8Jobs(businessId, `status eq 'Completed' and active eq 1 and completion_date ge '${since}'`)
    if (!jobs) return { summary: 'ServiceM8 is not connected, so completed jobs could not be read.', findings, proposals, warnings }
    const { reviewUrl } = await business(businessId)
    if (!reviewUrl) warnings.push('No Google review link is saved (Settings → Post-job checklist), so no review emails can be drafted.')
    const sender = await senderName(businessId)
    const done = await alreadyProposed(businessId, jobs.map((j) => `review:${j.uuid}`))
    for (const j of jobs.sort((a, b) => String(b.completion_date).localeCompare(String(a.completion_date))).slice(0, 40)) {
      const paid = ['1', 1, true].includes(j.payment_received) || Number(j.payment_received) > 0
      const age = ageDays(j.completion_date)
      findings.push({ booking: `#${j.generated_job_id} ${j.job_address || ''}`, ok: paid && !done.has(`review:${j.uuid}`), detail: `completed ${age} day${age === 1 ? '' : 's'} ago · ${paid ? 'paid' : 'not yet paid (ask once it is)'}${done.has(`review:${j.uuid}`) ? ' · review already asked' : ''}`, jobUuid: j.uuid })
      if (!paid || !reviewUrl || done.has(`review:${j.uuid}`) || age < 1) continue
      const c = await contactFor(businessId, j.company_uuid)
      if (!c?.email) { warnings.push(`#${j.generated_job_id}: no email on the ServiceM8 contact.`); continue }
      proposals.push(draft('review_request', { first_name: first(c.name), address: j.job_address || 'your place', review_url: reviewUrl, sender }, { to: c.email, title: `Review request: #${j.generated_job_id} ${c.name}`, key: `review:${j.uuid}`, jobUuid: j.uuid }))
    }
    return { summary: `${jobs.length} job${jobs.length === 1 ? '' : 's'} completed in the last 3 weeks; ${proposals.length} review request${proposals.length === 1 ? '' : 's'} ready.`, findings, proposals, warnings }
  }

  async function payments(businessId) {
    const warnings = [], proposals = [], findings = []
    const jobs = await sm8Jobs(businessId, "status eq 'Completed' and active eq 1 and invoice_sent eq 1")
    if (!jobs) return { summary: 'ServiceM8 is not connected, so invoices could not be read.', findings, proposals, warnings }
    const sender = await senderName(businessId)
    const unpaid = jobs.filter((j) => !(['1', 1, true].includes(j.payment_received) || Number(j.payment_received) > 0) && Number(j.total_invoice_amount) > 0).map((j) => ({ ...j, age: ageDays(j.completion_date || j.date) })).sort((a, b) => b.age - a.age).slice(0, 40)
    const done = await alreadyProposed(businessId, unpaid.map((j) => `payment:${j.uuid}:${today()}`))
    for (const j of unpaid) {
      const overdue = j.age != null && j.age > 7
      findings.push({ booking: `#${j.generated_job_id} ${j.job_address || ''}`, ok: overdue, detail: `${nzd(j.total_invoice_amount)} · invoiced about ${j.age} day${j.age === 1 ? '' : 's'} ago · ${overdue ? 'past the 7-day terms' : 'within terms'}`, jobUuid: j.uuid })
      if (!overdue || done.has(`payment:${j.uuid}:${today()}`)) continue
      const c = await contactFor(businessId, j.company_uuid)
      if (!c?.email) { warnings.push(`#${j.generated_job_id}: no email on the ServiceM8 contact.`); continue }
      proposals.push(draft('payment_reminder', { first_name: first(c.name), address: j.job_address || 'your place', total: nzd(j.total_invoice_amount), sender }, { to: c.email, title: `Payment reminder: #${j.generated_job_id} ${c.name}`, key: `payment:${j.uuid}:${today()}`, jobUuid: j.uuid }))
    }
    warnings.push('Paid status comes from ServiceM8. Check Xero too before chasing anyone, since the Xero sync has been behind.')
    return { summary: `${unpaid.length} invoice${unpaid.length === 1 ? '' : 's'} unpaid in ServiceM8; ${proposals.length} past terms and ready for a reminder.`, findings, proposals, warnings }
  }

  /** Read and answer one request. Never sends anything. */
  /** Claude reads the request when it is on (it also catches an instruction about wording); the fixed rules otherwise, and whenever Claude cannot place it. */
  async function read(businessId, text) {
    let p = parseCommand(text, { today: today() })
    if (p.intent !== 'help' && ai?.enabled?.('triage') && ai.readCommand) {
      try {
        const t = today()
        const r = await ai.readCommand({ text, today: t, weekday: nzWeekday(t), help: HELP })
        if (r.intent && r.intent !== 'unknown') {
          p = { ...p, intent: r.intent, readBy: 'claude', note: r.note || null, needs: r.needs || null }
          if (r.intent === 'move_booking') { p.from = r.from || p.from; p.to = r.to || p.to; if (!p.from || !p.to) p.needs = p.needs || 'Which day are the bookings on, and which day should they move to?'; else p.needs = null }
          if (r.intent === 'schedule_day' || r.intent === 'weather') p.day = r.day || p.day || p.days?.[0]
          if (['weather', 'weather_reschedule'].includes(r.intent)) p.horizonDays = r.horizonDays || p.horizonDays || 7
          if (r.intent === 'schedule_day' && !p.day) p.needs = r.needs || 'Which day?'
        } else if (r.needs) p = { ...p, needs: r.needs, readBy: 'claude' }
      } catch (e) { if (log) await log(businessId, { automation: 'email_assistant', stage: 'command', outcome: 'info', summary: `Prompt box: Claude could not read the request (${e.code || e.message})` }).catch(() => {}) }
    }
    return p
  }

  /** With an instruction from staff ("say sorry about the rain"), Claude rewords each message around it; the template otherwise. */
  async function reword(businessId, proposals, p) {
    if (!p.note || !ai?.enabled?.('compose') || !ai.adapt) return proposals
    const sender = await senderName(businessId)
    const out = []
    for (const pr of proposals) {
      try {
        const r = await ai.adapt({ senderName: sender, customerFirstName: pr.firstName || null, reference: { subject: pr.subject, body: pr.bodyText }, purpose: pr.title, note: p.note, facts: pr.facts || {} })
        out.push(!r.needsHuman && r.body.trim() ? { ...pr, bodyText: r.body, subject: r.subject || pr.subject, reworded: true } : pr)
      } catch { out.push(pr) }
    }
    return out
  }

  async function run(businessId, text) {
    const p = await read(businessId, text)
    const base = { intent: p.intent, parsed: p, summary: '', findings: [], proposals: [], warnings: [], help: null, readBy: p.readBy || 'rules' }
    if (p.needs) return { ...base, summary: p.needs }
    try {
      const result = await runIntent(businessId, p)
      if (result) return { ...base, ...result, proposals: await reword(businessId, result.proposals || [], p) }
    } finally {
      if (log) await log(businessId, { automation: 'email_assistant', stage: 'command', outcome: 'info', summary: `Prompt box: ${p.intent}${p.readBy === 'claude' ? ' (read by Claude)' : ''} — ${text.slice(0, 120)}` }).catch(() => {})
    }
    return { ...base, summary: p.intent === 'help' ? 'Here is what the prompt box understands.' : 'I did not understand that. Try one of these.', help: HELP }
  }

  async function runIntent(businessId, p) {
    {
      if (p.intent === 'move_booking') return moveBooking(businessId, p)
      if (p.intent === 'schedule_day') return scheduleDay(businessId, p)
      if (p.intent === 'weather') return weather(businessId, p)
      if (p.intent === 'weather_reschedule') return weather(businessId, p, { propose: true })
      if (p.intent === 'followups') return followups(businessId)
      if (p.intent === 'reviews') return reviews(businessId)
      if (p.intent === 'payments') return payments(businessId)
    }
    return null
  }

  /** Park chosen proposals as approval items. Each is sent only when a person approves it. */
  async function propose(businessId, proposals, { userId } = {}) {
    const out = []
    for (const pr of (Array.isArray(proposals) ? proposals : []).slice(0, 40)) {
      if (!pr?.to || !pr.subject || !pr.bodyText || !pr.key) continue
      const r = await enqueueApproval(businessId, {
        kind: 'email_draft', automation: 'email_assistant', idempotency_key: `cmd:${String(pr.key).slice(0, 120)}`, priority: 'normal', confidence: 1,
        title: String(pr.title || pr.subject).slice(0, 200), reason: 'Prompt box: approve to send',
        payload: { approvalKind: 'email_draft', to: pr.to, subject: pr.subject, bodyText: pr.bodyText, command: { template: pr.template, jobUuid: pr.jobUuid || null, move: pr.move || null, by: userId || null } },
      })
      out.push({ key: pr.key, id: r.id || null, duplicate: !!r.duplicate })
    }
    return out
  }

  /** Move one ServiceM8 activity to new times (a staff action on the schedule, not a customer message). */
  async function moveActivity(businessId, { activityUuid, startUtc, endUtc }) {
    if (!sm8Request) throw Object.assign(new Error('ServiceM8 is not connected'), { status: 501 })
    if (!/^[0-9a-f-]{36}$/i.test(String(activityUuid || ''))) throw Object.assign(new Error('activityUuid is required'), { status: 400 })
    if (!Number.isFinite(Date.parse(startUtc)) || !Number.isFinite(Date.parse(endUtc)) || Date.parse(endUtc) <= Date.parse(startUtc)) throw Object.assign(new Error('startUtc and endUtc are required'), { status: 400 })
    await sm8Request(businessId, `/jobactivity/${activityUuid}.json`, { method: 'POST', body: { start_date: sm8Wall(startUtc), end_date: sm8Wall(endUtc) } })
    if (log) await log(businessId, { automation: 'schedule_optimisation', stage: 'booking_moved', outcome: 'success', summary: `Booking moved to ${formatNz(new Date(startUtc))}`, detail: { activityUuid } }).catch(() => {})
    return { ok: true, label: formatNz(new Date(startUtc)) }
  }

  return { run, propose, moveActivity, parse: (text) => parseCommand(text, { today: today() }) }
}

export { haversineKm }
