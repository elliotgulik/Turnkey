// Radar overview figures from the job records themselves, so quotes sent from ServiceM8 and
// bookings made there count the same as Radar's own (Elliot, 21 Dec 2026: "make sure these
// stats update and are accurate"). Before this, the overview counted only a few log entries
// Radar writes on its own path, so bookings and revenue read 0.

const QUOTE_STAGES = new Set(['quote_generated', 'quote_sent', 'quote_flagged_sent'])
const WON = new Set(['won', 'scheduled', 'completed', 'paid'])
const ms = (v) => (typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN)
const inRange = (t, lo, hi) => Number.isFinite(t) && t >= lo && t < hi

/** True when Radar touched this record (its activity, its history entries or its follow-ups). */
export function radarHandled(job, radarJobIds) {
  const d = job.details || {}
  if (radarJobIds.has(String(job.id))) return true
  if (d.duetJourneyId || d.source === 'duet_ai') return true
  return Array.isArray(d.salesHistory) && d.salesHistory.some((h) => h?.by === 'radar')
}

/** When the booking on a record was made: its "scheduled" history entry, else the win. */
function bookedAt(d) {
  const h = (Array.isArray(d.salesHistory) ? d.salesHistory : []).filter((x) => x?.to === 'scheduled').map((x) => ms(x.at)).filter(Number.isFinite)
  return h.length ? Math.min(...h) : ms(d.wonAt)
}

/**
 * @param {object[]} jobs jobs rows (id, status, details)
 * @param {object[]} acts activity rows (stage, outcome, summary, created_at, job_id)
 * @param {Set<string>} radarJobIds every job id Radar logged against
 */
export function recordStats(jobs, acts, radarJobIds, lo, hi) {
  const handled = jobs.filter((j) => radarHandled(j, radarJobIds))
  const quoted = new Set()
  for (const j of handled) if (inRange(ms(j.details?.quoteSentAt), lo, hi)) quoted.add(String(j.id))
  for (const a of acts) {
    if (a.outcome !== 'success' || !a.job_id || !inRange(Date.parse(a.created_at), lo, hi)) continue
    if (QUOTE_STAGES.has(a.stage) || (a.stage === 'email_sent' && /^quote email\b/i.test(String(a.summary || '')))) quoted.add(String(a.job_id))
  }
  const accepted = handled.filter((j) => inRange(ms(j.details?.wonAt), lo, hi) && (WON.has(j.status) || j.details?.serviceM8Status === 'Completed' || j.details?.serviceM8Status === 'Work Order'))
  const booked = handled.filter((j) => {
    const d = j.details || {}
    const hasBooking = d.serviceM8Booking?.startAt || d.scheduledDateISO || j.scheduled_date
    return hasBooking && WON.has(j.status) && inRange(bookedAt(d), lo, hi)
  })
  const total = (j) => Number(j.details?.total) || 0
  return {
    quotesGenerated: quoted.size,
    quotesAccepted: accepted.length,
    jobsBooked: booked.length,
    // Prices include GST; revenue is reported excluding it.
    revenueBookedExGst: Math.round(booked.reduce((t, j) => t + total(j), 0) / 1.15),
    quoteConversionPct: quoted.size ? Math.round((accepted.length / quoted.size) * 1000) / 10 : null,
  }
}
