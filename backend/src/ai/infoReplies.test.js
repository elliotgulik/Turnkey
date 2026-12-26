import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addressFromReply, createInfoReplies, inboxSince, toWall } from './infoReplies.js'

test('addressFromReply reads replies shaped like the ones that went unanswered', () => {
  assert.equal(addressFromReply('12 Example Road, 0871 Sampleton\n\nFrom: NZ Nova Exterior <x@y>\nSent: Monday\nHi Sam, could you send the full street address (number, street and suburb)?', ''), '12 Example Road, 0871 Sampleton')
  assert.equal(addressFromReply('Samplebay\n\nGet Outlook for iOS\n________________________________\nFrom: NZ Nova Exterior', '2a Test st'), '2a Test st, Samplebay')
  assert.equal(addressFromReply("Hi Anton,\n\nThat's right what you got as my address\n\nThanks\nAlex\n\nOn Tue, 22 Dec 2026, 10:54 am NZ Nova Exterior, <m@s> wrote:\n> We have 7 Sample Street", '7 Sample Street, Testlynn Auckland 0600'), '7 Sample Street, Testlynn Auckland 0600')
  assert.equal(addressFromReply('Hi Anton,\n\n6a or 1/6 Sample street, Testville, Auckland 0600 and is the house at the back?\n\nBest regards,\n\nPat 021-0000000', '6 Sample'), '6a Sample street, Testville, Auckland 0600')
  assert.equal(addressFromReply('Thanks, will get back to you', '2a Test st'), null)
  assert.equal(addressFromReply('', 'x'), null)
})

function fakeDb(journeys, logs = []) {
  return { from: (t) => { const q = { select: () => q, eq: () => q, gte: () => q, in: () => q, limit: async () => ({ data: t === 'ai_journeys' ? journeys.filter((j) => ['new', 'identified', 'awaiting_info', 'assessing'].includes(j.state)) : logs, error: null }) }; return q } }
}
const NOW = Date.parse('2026-12-22T03:00:00Z') // 4pm Auckland
const asked = [{ key: 'property_address', at: '2026-12-20T20:55:00Z' }]

test('scan hands a reply sent after the question to the waiting enquiry, once', async () => {
  const journeys = [{ id: 'j1', email_address: 'c@x.nz', state: 'awaiting_info', data: { facts: {}, questions: { asked } } }, { id: 'j2', email_address: 'old@x.nz', state: 'awaiting_info', data: { facts: {}, questions: { asked } } }]
  const calls = []
  const engine = { onStructuredAnswers: async (id, p) => { calls.push([id, p]); journeys.find((j) => j.id === id).state = 'assessing'; journeys.find((j) => j.id === id).data.steps = { 'inbound:e1': {} } }, onInboundEmail: async () => { throw new Error('not expected') } }
  const readList = async (b, path) => (/outbound/.test(decodeURIComponent(path)) ? [] : [
    { uuid: 'e1', from_email: 'C@x.nz', timestamp: '2026-12-21 09:56:48', message_text: '12 Example Road, 0871 Sampleton' },
    { uuid: 'e0', from_email: 'old@x.nz', timestamp: '2026-12-20 09:00:00', message_text: 'ok thanks' }, // before the question, and only an acknowledgement
  ])
  const s = createInfoReplies({ db: fakeDb(journeys), readList, engine, log: async () => {}, now: () => NOW })
  const r = await s.scan('biz')
  assert.deepEqual(r.answered, [{ journeyId: 'j1', address: '12 Example Road, 0871 Sampleton' }])
  assert.deepEqual(calls, [['j1', { purpose: 'info', answers: { property_address: '12 Example Road, 0871 Sampleton' } }]])
  assert.equal((await s.scan('biz')).answered.length, 0)
})

test('a reply that is not an address is read by the enquiry like a customer email', async () => {
  const journeys = [{ id: 'j1', email_address: 'c@x.nz', state: 'awaiting_info', data: { facts: {}, steps: {}, questions: { asked } } }]
  const got = []
  const engine = { onStructuredAnswers: async () => { throw new Error('not expected') }, onInboundEmail: async (b, e) => { got.push(e); journeys[0].data.steps[`inbound:${e.id}`] = {} } }
  const readList = async (b, path) => (/outbound/.test(decodeURIComponent(path)) ? [] : [{ uuid: 'e9', from_email: 'c@x.nz', timestamp: '2026-12-22 15:30:00', subject: 'Re: enquiry', message_text: 'Can you also do the roof? It is two storeys.<br>On Mon, 21 Dec 2026 NZ Nova wrote: hi' }])
  const s = createInfoReplies({ db: fakeDb(journeys), readList, engine, log: async () => {}, now: () => NOW })
  assert.equal((await s.scan('biz')).read.length, 1)
  assert.equal(got[0].id, 'e9'); assert.equal(got[0].body_text, 'Can you also do the roof? It is two storeys.')
  assert.equal((await s.scan('biz')).read.length, 0, 'once per email')
})

test('a customer email with no reply after three hours raises one notification', async () => {
  const logs = [], notes = []
  const readList = async (b, path) => (/outbound/.test(decodeURIComponent(path))
    ? [{ to_email: 'answered@x.nz', timestamp: '2026-12-22 10:00:00' }]
    : [{ uuid: 'u1', from_email: 'waiting@x.nz', timestamp: '2026-12-22 09:00:00', message_text: 'Friday 8 January around 9am works' },
      { uuid: 'u2', from_email: 'answered@x.nz', timestamp: '2026-12-22 09:30:00', message_text: 'How much for gutters?' },
      { uuid: 'u3', from_email: 'fresh@x.nz', timestamp: '2026-12-22 15:30:00', message_text: 'Just sent now' },
      { uuid: 'u4', from_email: 'ack@x.nz', timestamp: '2026-12-22 09:00:00', message_text: 'Ok thanks' }])
  const s = createInfoReplies({ db: fakeDb([], logs), readList, engine: {}, notify: async (db, n) => notes.push(n), log: async (b, e) => logs.push(e), now: () => NOW })
  const r = await s.scan('biz')
  assert.deepEqual(r.unanswered.map((x) => x.emailUuid), ['u1'])
  assert.match(notes[0].title, /No reply yet · waiting@x.nz/); assert.match(notes[0].message, /Friday 8 January/)
  assert.equal((await s.scan('biz')).unanswered.length, 0, 'told once')
})

test('a reply with no job behind it is read from the ServiceM8 Inbox (27 Dec 2026: answered leads stayed parked)', async () => {
  const journeys = [{ id: 'j1', email_address: 'c@x.nz', state: 'awaiting_info', data: { facts: {}, questions: { asked } } }]
  const calls = []
  const engine = { onStructuredAnswers: async (id, p) => { calls.push([id, p]); journeys[0].state = 'assessing' }, onInboundEmail: async () => { throw new Error('not expected') } }
  const readList = async () => [] // the job email history has nothing: the lead has no job yet
  const readInbox = async (b, offset) => (offset ? { messages: [], pagination: { has_more: false } } : { messages: [
    { uuid: 'i1', message_type: 'email', from_email: 'C@x.nz', timestamp: '2026-12-21T09:56:48+13:00', subject: 'Re: Your enquiry', message_text: 'Hi Anton,\n\nAddress is 19a example road sampleton\n\nThanks\n\nOn Sun, Dec 20, 2026 at 10:23 PM NZ Nova Exterior <m@s> wrote:\n> what is the full street address' },
    { uuid: 'i2', message_type: 'online_booking', from_email: 'c@x.nz', timestamp: '2026-12-21 10:00:00', message_text: '5 Other Street' },
  ], pagination: { total: 2, has_more: false } })
  const s = createInfoReplies({ db: fakeDb(journeys), readList, readInbox, engine, log: async () => {}, now: () => NOW })
  const r = await s.scan('biz')
  assert.deepEqual(r.answered, [{ journeyId: 'j1', address: '19a example road sampleton' }])
  assert.deepEqual(r.sources, { jobEmail: 0, inbox: 1 })
  assert.equal(calls.length, 1)
})

test('an Inbox that cannot be read is reported and the job-email replies are still handled', async () => {
  const journeys = [{ id: 'j1', email_address: 'c@x.nz', state: 'awaiting_info', data: { facts: {}, questions: { asked } } }]
  const engine = { onStructuredAnswers: async () => { journeys[0].state = 'assessing' }, onInboundEmail: async () => {} }
  const readList = async (b, path) => (/outbound/.test(decodeURIComponent(path)) ? [] : [{ uuid: 'e1', from_email: 'c@x.nz', timestamp: '2026-12-21 09:56:48', message_text: '12 Example Road, Sampleton' }])
  const s = createInfoReplies({ db: fakeDb(journeys), readList, readInbox: async () => { throw new Error('Inbox not enabled') }, engine, log: async () => {}, now: () => NOW })
  const r = await s.scan('biz')
  assert.equal(r.answered.length, 1)
  assert.equal(r.sources.inbox, 'failed: Inbox not enabled')
})

test('inboxSince reads only the recent end, whichever way the Inbox is ordered', async () => {
  const mk = (n) => ({ uuid: `m${n}`, timestamp: `2026-12-${String(n).padStart(2, '0')} 10:00:00` })
  const asc = Array.from({ length: 25 }, (_, i) => mk(i + 1)), desc = [...asc].reverse()
  const pager = (rows, seen) => async (offset, limit) => { seen.push(offset); return { messages: rows.slice(offset, offset + limit), pagination: { total: rows.length, has_more: offset + limit < rows.length } } }
  let seen = []
  assert.deepEqual((await inboxSince(pager(asc, seen), '2026-12-23 00:00:00', { pageSize: 5, maxPages: 3 })).map((m) => m.uuid).sort(), ['m23', 'm24', 'm25'])
  assert.deepEqual(seen, [0, 15, 20])
  seen = []
  assert.deepEqual((await inboxSince(pager(desc, seen), '2026-12-23 00:00:00', { pageSize: 5, maxPages: 3 })).map((m) => m.uuid).sort(), ['m23', 'm24', 'm25'])
  assert.deepEqual(seen, [0], 'the first page already reaches past the window')
  assert.equal(toWall('2026-12-20T20:56:48Z'), '2026-12-21 09:56:48')
  assert.equal(toWall('2026-12-21T09:56:48'), '2026-12-21 09:56:48')
})
