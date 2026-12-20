import test from 'node:test'
import assert from 'node:assert/strict'
import { createEmailRecaps, recapFor, gist } from './emailRecaps.js'

test('recap shows what they asked and what was sent, without greetings', () => {
  assert.equal(gist('Hi Rob,\n\nTuesday works for us at 10am.\n\nCheers,\nAnton'), 'Tuesday works for us at 10am.')
  const r = recapFor({ subject: 'Re: Nova Exterior Quote', message_text: 'Hi Rob,\nYes, gutters are included in the house wash outside only.\nCheers,\nAnton', to_email: 'rob@x.nz' }, { message_text: 'Does that include the gutters?\nOn Sun, 20 Dec 2026, 9:06 pm Nova wrote: old' }, { customer: 'Rob Samuels', number: '778' })
  assert.equal(r.title, 'Email sent: Rob Samuels #778')
  assert.match(r.message, /They asked: “Does that include the gutters\?”/)
  assert.match(r.message, /We sent: “Yes, gutters are included/)
})

test('announces each outbound email once', async () => {
  const NOW = Date.parse('2026-12-20T10:00:00Z') // 23:00 NZDT
  const logged = []
  const db = { from: () => { const q = { select: () => q, eq: () => q, gte: () => q, limit: () => q, then: (ok) => ok({ data: logged.map((l) => ({ detail: l.detail })), error: null }) }; return q } }
  const readList = async (_b, path) => {
    const p = decodeURIComponent(path)
    if (p.startsWith('/email.json') && p.includes('outbound')) return [{ uuid: 'o1', related_object_uuid: 'j1', timestamp: '2026-12-20 22:30:00', subject: 'Nova Exterior Quote 2 Main Rd', message_text: 'Hi Sam,\nYour quote is attached.\nCheers' }, { uuid: 'old', related_object_uuid: 'j1', timestamp: '2026-12-19 10:00:00' }]
    if (p.startsWith('/email.json')) return [{ uuid: 'i1', related_object_uuid: 'j1', timestamp: '2026-12-20 22:00:00', message_text: 'Can you quote the roof too?' }]
    if (p.startsWith('/job.json')) return [{ uuid: 'j1', generated_job_id: '790', company_uuid: 'c1' }]
    if (p.startsWith('/company.json')) return [{ uuid: 'c1', name: 'Sam Lee' }]
    return []
  }
  const notes = []
  const recaps = createEmailRecaps({ db, readList, notify: async (_db, n) => notes.push(n), log: async (_b, e) => logged.push(e), now: () => NOW })
  const first = await recaps.scan('b')
  assert.equal(first.sent.length, 1)
  assert.equal(notes[0].type, 'email_sent'); assert.equal(notes[0].title, 'Quote sent: Sam Lee #790')
  assert.match(notes[0].message, /Can you quote the roof too\?/)
  const second = await recaps.scan('b')
  assert.equal(second.sent.length, 0); assert.equal(notes.length, 1)
})
