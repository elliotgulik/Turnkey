import test from 'node:test'
import assert from 'node:assert/strict'
import { createEmailRecaps, recapFor, gist, cleanText } from './emailRecaps.js'
import { bookingNotice, nzWhen } from './recordSync.js'

test('recap shows what they asked and what was sent, without greetings', () => {
  assert.equal(gist('Hi Rob,\n\nTuesday works for us at 10am.\n\nCheers,\nAnton'), 'Tuesday works for us at 10am.')
  const r = recapFor({ subject: 'Re: Nova Exterior Quote', message_text: 'Hi Rob,\nYes, gutters are included in the house wash outside only.\nCheers,\nAnton', to_email: 'rob@x.nz' }, { message_text: 'Does that include the gutters?\nOn Sun, 20 Dec 2026, 9:06 pm Nova wrote: old' }, { customer: 'Rob Samuels', number: '778' })
  assert.equal(r.title, 'Replied · Rob Samuels #778')
  assert.match(r.message, /^They: Does that include the gutters\?\nWe: Yes, gutters are included/)
})

test('announces each outbound email once', async () => {
  const NOW = Date.parse('2026-12-20T10:00:00Z') // 23:00 NZDT
  const logged = []
  const db = { from: () => { const q = { select: () => q, eq: () => q, gte: () => q, limit: () => q, then: (ok) => ok({ data: logged.map((l) => ({ detail: l.detail })), error: null }) }; return q } }
  const readList = async (_b, path) => {
    const p = decodeURIComponent(path)
    if (p.startsWith('/email.json') && p.includes('outbound')) return [{ uuid: 'o1', related_object_uuid: 'j1', timestamp: '2026-12-20 22:30:00', subject: 'Nova Exterior Quote 2 Main Rd', message_text: 'Hi Sam,\nYour quote is attached.\nCheers' }, { uuid: 'old', related_object_uuid: 'j1', timestamp: '2026-12-19 10:00:00' }]
    if (p.startsWith('/email.json')) return [{ uuid: 'i1', related_object_uuid: 'j1', timestamp: '2026-12-20 22:00:00', message_text: 'Can you quote the roof too?' }]
    if (p.startsWith('/job.json')) return [{ uuid: 'j1', generated_job_id: '790', company_uuid: 'c1', total_invoice_amount: '342.0000', job_description: 'Window Cleaning (Outside)\nPatio Cleaning', job_address: '2 Main Rd, Karaka' }]
    if (p.startsWith('/company.json')) return [{ uuid: 'c1', name: 'Sam Lee' }]
    return []
  }
  const notes = []
  const recaps = createEmailRecaps({ db, readList, notify: async (_db, n) => notes.push(n), log: async (_b, e) => logged.push(e), now: () => NOW })
  const first = await recaps.scan('b')
  assert.equal(first.sent.length, 1)
  assert.equal(notes[0].type, 'email_sent'); assert.equal(notes[0].title, 'Quote sent · $342 · Sam Lee #790')
  assert.equal(notes[0].message, 'Window Cleaning (Outside), Patio Cleaning\n2 Main Rd, Karaka')
  const second = await recaps.scan('b')
  assert.equal(second.sent.length, 0); assert.equal(notes.length, 1)
})

test('messy real emails become one short line each way (from the 21 Dec screenshots)', () => {
  assert.equal(cleanText('Hi there<br />Payment has been made.<br />Thank you <br />Kind regards <br />Nanthini <br /><br />On 18 Dec 2026, at 4:03 PM, NZ Nova Exterior wrote: old').includes('<br'), false)
  const pay = recapFor({ subject: 'Re: payment', message_text: 'Hi Nanthini, thanks for that, payment received.' }, { message_text: 'Hi there<br />Payment has been made.<br />Thank you <br />Kind regards <br />Nanthini <br /><br />On 18 Dec 2026, at 4:03 PM, NZ Nova Exterior <x>' }, { customer: 'Nanthini', number: '357' })
  assert.match(pay.message, /^They: Payment has been made\./)
  const naomi = recapFor({ subject: 'Re: Your Quote', message_text: "Hi Naomi,\nPerfect, you're booked in for Monday 4 January at 10am for your deck and fence clean.\nCheers,\nAnton" }, { message_text: '4/01/2027 On Sun, 20 Dec 2026, 8:16 pm NZ Nova Exterior, <hello@x> wrote: old stuff' }, { customer: 'Naomi Pita', number: '725' })
  assert.equal(naomi.message, "They: 4/01/2027\nWe: Perfect, you're booked in for Monday 4 January at 10am for your deck and fence clean.")
  const ai = recapFor({ subject: 'Re: quote', message_text: 'long' }, { message_text: 'x' }, { customer: 'Rob Samuels', number: '778' }, { they: 'Not going ahead with the quote.', we: 'Thanked them; quote closed.' })
  assert.equal(ai.message, 'They: Not going ahead with the quote.\nWe: Thanked them; quote closed.')
})

test('booking notice: exactly when, what, and that it is in ServiceM8', () => {
  assert.equal(nzWhen('2027-01-03T21:00:00Z'), 'Mon 4 Jan, 10:00am')
  const n = bookingNotice({ customer: 'Manulelei Coe', address: '5 Lusitano Drive, Karaka', booking: { startAt: '2027-01-03T21:00:00Z' }, staffNames: ['Elliot'], services: ['Window Cleaning (Outside)', 'Patio Cleaning'], total: 342 })
  assert.equal(n.title, 'Booked · Mon 4 Jan, 10:00am · Manulelei Coe')
  assert.equal(n.message, 'Window Cleaning (Outside), Patio Cleaning · $342\nIn ServiceM8 ✓ · Elliot · 5 Lusitano Drive, Karaka')
})
