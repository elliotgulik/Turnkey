import test from 'node:test'
import assert from 'node:assert/strict'
import { createActivityFeed, emailType, radarType, freshText } from './activityFeed.js'

// Minimal supabase-style query stub: every builder method returns itself; awaiting resolves rows.
function fakeDb(rows) {
  const q = { select: () => q, eq: () => q, gte: () => q, order: () => q, limit: () => q, then: (ok) => ok({ data: rows, error: null }) }
  return { from: () => q }
}
const NOW = Date.parse('2026-12-20T10:00:00Z') // 23:00 NZDT

test('classifies quotes, follow-ups and plain emails', () => {
  assert.equal(emailType({ direction: 'outbound', subject: 'Nova Exterior Quote 12 Main Road' }), 'quote')
  assert.equal(emailType({ direction: 'outbound', subject: 'Your Quote from Nova Exterior', message_text: 'Hi Sam, just checking you received our quote' }), 'followup')
  assert.equal(emailType({ direction: 'inbound', subject: 'Re: Nova Exterior Quote 12 Main Road' }), 'email')
  assert.equal(radarType('quote_followup'), 'followup')
  assert.equal(radarType('booking_moved'), 'booking')
  assert.equal(radarType('quote_sent'), 'quote')
})

test('drops the quoted thread from a reply snippet', () => {
  assert.equal(freshText('Tuesday please.\n\nOn Sun, 20 Dec 2026, 8:05 pm Nova wrote:\n> old').trim(), 'Tuesday please.')
})

test('merges ServiceM8 emails with Radar actions and shows a Radar send once', async () => {
  const radar = [
    { id: 'r1', automation: 'quoting', stage: 'quote_sent', outcome: 'success', summary: 'Quote emailed to a@b.nz through ServiceM8', created_at: '2026-12-20T08:06:36Z', detail: { jobUuid: 'job-1' } },
    { id: 'r2', automation: 'auto_booking', stage: 'booking_moved', outcome: 'success', summary: 'Moved a booking', created_at: '2026-12-20T07:00:00Z', detail: {} },
    { id: 'r3', automation: 'ml_training', stage: 'model_trained', outcome: 'success', summary: 'internal', created_at: '2026-12-20T07:30:00Z', detail: {} },
  ]
  const lists = {
    outbound: [{ uuid: 'e1', timestamp: '2026-12-20 21:06:38', subject: 'Nova Exterior Quote 2 Main Road', related_object_uuid: 'job-1', message_text: 'Hi Rob' }],
    inbound: [{ uuid: 'e2', timestamp: '2026-12-20 21:09:13', subject: 'Re: Nova Exterior Quote', from_email: 'rob@x.nz', related_object_uuid: 'job-1', message_text: 'Not going ahead.\nOn Sun, 20 Dec 2026, 9:06 pm Nova wrote: old' }],
  }
  const readList = async (_b, path) => {
    if (path.startsWith('/email.json')) return decodeURIComponent(path).includes('outbound') ? lists.outbound : lists.inbound
    if (path.startsWith('/job.json')) return [{ uuid: 'job-1', generated_job_id: '778', company_uuid: 'c1', job_address: '2 Main Road' }]
    if (path.startsWith('/company.json')) return [{ uuid: 'c1', name: 'Rob Samuels' }]
    throw new Error('404')
  }
  const { feed } = createActivityFeed({ db: fakeDb(radar), readList, now: () => NOW })
  const r = await feed('biz', { days: 7 })
  assert.equal(r.sources.text, 'unavailable from ServiceM8')
  const ids = r.items.map((i) => i.id)
  assert.ok(!ids.includes('radar:r1'), 'the Radar quote send is shown once, as the ServiceM8 email')
  assert.ok(!ids.includes('radar:r3'), 'internal housekeeping is left out')
  const quote = r.items.find((i) => i.id === 'sm8e:e1')
  assert.equal(quote.type, 'quote'); assert.equal(quote.actor, 'Radar'); assert.equal(quote.job.customer, 'Rob Samuels'); assert.equal(quote.job.number, '778')
  const reply = r.items.find((i) => i.id === 'sm8e:e2')
  assert.equal(reply.direction, 'inbound'); assert.equal(reply.text, 'Not going ahead.')
  assert.equal(r.items[0].id, 'sm8e:e2', 'newest first')
  const only = await feed('biz', { days: 7, type: 'booking' })
  assert.deepEqual(only.items.map((i) => i.id), ['radar:r2'])
  const found = await feed('biz', { days: 7, q: 'samuels' })
  assert.equal(found.items.length, 2)
})
