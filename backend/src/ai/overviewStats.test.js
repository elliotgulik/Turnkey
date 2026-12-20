import { test } from 'node:test'
import assert from 'node:assert/strict'
import { recordStats } from './overviewStats.js'

const D = (s) => Date.parse(s)
const lo = D('2026-11-21T00:00:00Z'), hi = D('2026-12-21T00:00:00Z')

test('overview counts ServiceM8 quotes, wins and bookings from the records, Radar-handled only', () => {
  const jobs = [
    // Quoted by Radar, accepted and booked in ServiceM8 this month: $460 incl GST.
    { id: 'a', status: 'scheduled', details: { salesHistory: [{ by: 'radar', to: 'quoted' }], quoteSentAt: D('2026-12-10T00:00:00Z'), wonAt: D('2026-12-15T00:00:00Z'), total: 460, serviceM8Booking: { startAt: '2027-01-05T21:00:00Z' } } },
    // Quoted (ISO time, older records), still open.
    { id: 'b', status: 'quoted', details: { salesHistory: [{ by: 'radar', to: 'quoted' }], quoteSentAt: '2026-12-12T00:00:00Z' } },
    // Won last period: not this month.
    { id: 'c', status: 'completed', details: { salesHistory: [{ by: 'radar', to: 'quoted' }], quoteSentAt: D('2026-10-01T00:00:00Z'), wonAt: D('2026-10-05T00:00:00Z'), total: 999, serviceM8Booking: { startAt: '2026-10-10T21:00:00Z' } } },
    // Not Radar's (never touched): ignored.
    { id: 'd', status: 'scheduled', details: { quoteSentAt: D('2026-12-01T00:00:00Z'), wonAt: D('2026-12-02T00:00:00Z'), total: 500, serviceM8Booking: { startAt: '2026-12-20T21:00:00Z' } } },
    // Radar logged a quote email against it (log only, no quoteSentAt).
    { id: 'e', status: 'quoted', details: {} },
  ]
  const acts = [{ job_id: 'e', stage: 'email_sent', outcome: 'success', summary: 'Quote email to E', created_at: '2026-12-18T00:00:00Z' }, { job_id: 'a', stage: 'quote_sent', outcome: 'success', created_at: '2026-12-10T00:00:00Z' }]
  const s = recordStats(jobs, acts, new Set(['e', 'a']), lo, hi)
  assert.deepEqual(s, { quotesGenerated: 3, quotesAccepted: 1, jobsBooked: 1, revenueBookedExGst: 400, quoteConversionPct: 33.3 })
})
