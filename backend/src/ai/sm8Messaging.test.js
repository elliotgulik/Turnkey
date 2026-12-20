import test from 'node:test'
import assert from 'node:assert/strict'
import { createSm8Messaging, createEmailRouter, jobUuidFromUrl, fill } from './sm8Messaging.js'

const JOB = '01a27576-ab28-7b43-afc0-3acdee5b96bb'
function fakeDb() {
  const rows = new Map()
  const q = (table) => {
    let mode = 'select', patch = null, filters = {}, statusIn = null
    const api = {
      select: () => api, limit: () => api, order: () => api,
      eq: (k, v) => { filters[k] = v; return api },
      upsert: (row) => { if (table === 'conversation_drafts' && !rows.has(row.id)) rows.set(row.id, { ...row }); return Promise.resolve({ data: null, error: null }) },
      update: (p) => { mode = 'update'; patch = p; return api },
      maybeSingle: () => Promise.resolve({ data: table === 'conversation_drafts' ? rows.get(filters.id) || null : table === 'ai_global_controls' ? { sender_user_id: 'u1' } : table === 'businesses' ? { pricing_config: {} } : null, error: null }),
      then: (res, rej) => {
        if (mode === 'update' && table === 'conversation_drafts') {
          const r = rows.get(filters.id)
          if (r && (!filters.status || r.status === filters.status)) { Object.assign(r, patch); return Promise.resolve({ data: [{ id: r.id }], error: null }).then(res, rej) }
          return Promise.resolve({ data: [], error: null }).then(res, rej)
        }
        return Promise.resolve({ data: [], error: null }).then(res, rej)
      },
    }
    return api
  }
  return { from: q, rows }
}

function harness({ authMode = 'oauth', scope = 'read_jobs publish_email', ignoresFlag = false, emailFails = false, stampsOnChange = true, startFlagged = false } = {}) {
  const startFields = startFlagged ? { quote_sent: '1', quote_sent_stamp: '0000-00-00 00:00:00' } : {}
  const calls = []
  const jobFields = { ...startFields }
  const request = async (biz, path, opts = {}) => {
    calls.push({ path, opts })
    if (path === `/job/${JOB}.json` && opts.method === 'POST') { if ('quote_sent_stamp' in opts.body) throw Object.assign(new Error('ServiceM8 POST job request failed (400).'), { providerReason: 'read-only' }); if ('quote_sent' in opts.body && !ignoresFlag) { const on = [1, '1', true].includes(opts.body.quote_sent), was = [1, '1', true].includes(jobFields.quote_sent); if (on && !was && stampsOnChange) jobFields.quote_sent_stamp = '2026-12-16 16:00:00' }  if (!(ignoresFlag && 'quote_sent' in opts.body)) Object.assign(jobFields, opts.body); return { data: {} } }
    if (path === '/platform_service_email' && emailFails) throw new Error('ServiceM8 email failed (500)')
    if (path === '/platform_service_email') return { data: { errorCode: 0, messageID: 'm-1' } }
    if (path === '/platform_produce_document') return { bytes: new Uint8Array([37, 80, 68, 70]) }
    if (path === '/attachment.json') return { recordUuid: '11111111-2222-3333-4444-555555555555', data: {} }
    if (path.startsWith('/attachment.json?')) return { data: /Guide/.test(decodeURIComponent(path)) ? [{ uuid: '22222222-2222-3333-4444-555555555555' }] : /TERMS  CONDITIONS/.test(decodeURIComponent(path)) ? [{ uuid: '33333333-2222-3333-4444-555555555555' }] : [] }
    if (path === `/job/${JOB}.json` && !opts.method) return { data: { uuid: JOB, active: 1, generated_job_id: 683, job_address: '1 Kearns Drive, Hobsonville', total_invoice_amount: '603.00', quote_sent: '0', ...jobFields } }
    if (path === '/queue.json') return { data: [{ uuid: 'q-pending', name: 'Pending Quotes', default_timeframe: '14' }] }
    if (path.startsWith('/jobcontact.json')) return { data: [{ type: 'JOB', first: 'Oliver', email: 'oliver@example.com' }] }
    return { data: {} }
  }
  const db = fakeDb()
  const m = createSm8Messaging({ db, request, connection: async () => ({ auth_mode: authMode, scope }), now: () => Date.parse('2026-12-16T03:00:00Z') })
  return { m, calls, db, jobFields }
}

test('capabilities: only an OAuth connection with publish_email may send', async () => {
  assert.equal((await harness().m.capabilities('b')).email, true)
  const key = await harness({ authMode: 'api_key', scope: null }).m.capabilities('b')
  assert.equal(key.email, false); assert.match(key.reason, /API key/)
  assert.match((await harness({ scope: 'read_jobs' }).m.capabilities('b')).reason, /without permission to send email/)
})

test('sendEmail posts to the Messaging API linked to the job, once per key', async () => {
  const { m, calls } = harness()
  const r = await m.sendEmail('b', { to: 'jo@example.com', subject: 'Re: quote', bodyText: 'Hi Jo,\n\n<b>x</b>', jobUuid: JOB, idempotencyKey: 'k1' })
  assert.equal(r.via, 'servicem8'); assert.equal(r.id, 'm-1')
  const c = calls.find((x) => x.path === '/platform_service_email')
  assert.equal(c.opts.base, 'https://api.servicem8.com'); assert.equal(c.opts.body.regardingJobUUID, JOB)
  assert.match(c.opts.body.htmlBody, /&lt;b&gt;x&lt;\/b&gt;/, 'html escaped')
  const again = await m.sendEmail('b', { to: 'jo@example.com', subject: 'Re: quote', bodyText: 'Hi Jo', jobUuid: JOB, idempotencyKey: 'k1' })
  assert.equal(again.duplicate, true)
  assert.equal(calls.filter((x) => x.path === '/platform_service_email').length, 1, 'no second send')
  await assert.rejects(m.sendEmail('b', { to: 'nope', bodyText: 'x' }), /invalid/)
})

test('sendQuote: ServiceM8 quote PDF saved to the job, guide and T&Cs attached, email linked, quote flagged sent', async () => {
  const { m, calls } = harness()
  const r = await m.sendQuote('b', { jobUuid: JOB, sender: 'Elliot' })
  assert.equal(r.to, 'oliver@example.com'); assert.equal(r.documents, 2); assert.equal(r.quoteFlagged, true)
  const doc = calls.find((x) => x.path === '/platform_produce_document')
  assert.deepEqual(doc.opts.body, { objectType: 'Job', objectUUID: JOB, templateType: 'Quote', outputFormat: 'pdf' }); assert.equal(doc.opts.raw, true)
  const mail = calls.find((x) => x.path === '/platform_service_email').opts.body
  assert.equal(mail.attachments.length, 3)
  assert.equal(mail.subject, 'Nova Exterior Quote 1 Kearns Drive, Hobsonville')
  assert.match(mail.textBody, /^Hi Oliver,/); assert.match(mail.textBody, /valid for 30 days from 16\/12\/2026/); assert.match(mail.textBody, /Our cleaning process:\n• Initial assessment/); assert.match(mail.textBody, /The Nova Exterior Team\nHouse & Exterior Cleaning\nM 022 091 1825/)
  assert.match(mail.htmlBody, /<strong>Expected outcome:<\/strong>/); assert.match(mail.htmlBody, /<li>\$1 million public liability insurance<\/li>/); assert.match(mail.htmlBody, /<img src="https:\/\/turnkeycrm\.net\/assets\/nova-email-signature\.png"/); assert.doesNotMatch(mail.htmlBody, /<script/)
  // The flag (and its time) is set before the email, so ServiceM8's follow-ups see a sent quote.
  const flagAt = calls.findIndex((x) => x.path === `/job/${JOB}.json` && x.opts.method === 'POST' && x.opts.body.quote_sent === 1)
  assert.ok(flagAt >= 0 && flagAt < calls.findIndex((x) => x.path === '/platform_service_email'))
  assert.equal('quote_sent_stamp' in calls[flagAt].opts.body, false)
})

test('sendQuote: a flag ServiceM8 ignores is reported, not assumed; a failed email takes the flag back', async () => {
  const ignored = harness({ ignoresFlag: true })
  assert.equal((await ignored.m.sendQuote('b', { jobUuid: JOB })).quoteFlagged, false)
  const failed = harness({ emailFails: true })
  await assert.rejects(failed.m.sendQuote('b', { jobUuid: JOB }), /email failed/)
  assert.equal(failed.jobFields.quote_sent, 0)
  const marked = await harness().m.markQuoteSent('b', JOB)
  assert.equal(marked.verified, true); assert.equal(marked.stamp, '2026-12-16 16:00:00')
})

test('markQuoteSent: the sent time must stick, since ServiceM8 follow-ups key on it', async () => {
  // As production on 19 Dec 2026: the flag was on with no time, and ServiceM8 sets the time only when the flag changes.
  const stuck = harness({ startFlagged: true })
  const r = await stuck.m.markQuoteSent('b', JOB)
  assert.equal(r.stampKept, true); assert.equal(stuck.jobFields.quote_sent_stamp, '2026-12-16 16:00:00')
  const posts = stuck.calls.filter((x) => x.opts.method === 'POST' && x.path === `/job/${JOB}.json`).map((x) => x.opts.body)
  assert.deepEqual(posts, [{ quote_sent: 0 }, { quote_sent: 1 }])
  // ServiceM8 never stamps: the flag is left on and the result says the time did not appear.
  const never = harness({ stampsOnChange: false })
  const n = await never.m.markQuoteSent('b', JOB)
  assert.equal(n.verified, true); assert.equal(n.stampKept, false); assert.ok([1, '1', true].includes(never.jobFields.quote_sent))
  assert.equal((await harness().m.sendQuote('b', { jobUuid: JOB })).quoteStampKept, true)
  assert.deepEqual(await harness().m.quoteFields('b', JOB), { generated_job_id: 683, status: null, quote_date: null, quote_sent: '0', quote_sent_stamp: null, queue_uuid: null, queue_expiry_date: null, edit_date: null })
})

test('router: ServiceM8 when it may send; Gmail plus a job-diary copy when it may not', async () => {
  const sentGmail = []
  const outbound = { send: async (msg) => { sentGmail.push(msg); return { id: 'g1', threadId: 't1' } } }
  const on = createEmailRouter({ messaging: harness().m, outbound })
  assert.equal((await on.send({ businessId: 'b', to: 'a@b.co', subject: 's', bodyText: 'x', jobUuid: JOB, idempotencyKey: 'r1' })).via, 'servicem8')
  assert.equal(sentGmail.length, 0)
  const { m, calls } = harness({ authMode: 'api_key', scope: null })
  const off = createEmailRouter({ messaging: m, outbound })
  const r = await off.send({ businessId: 'b', to: 'a@b.co', subject: 's', bodyText: 'x', jobUuid: JOB, idempotencyKey: 'r2' })
  assert.equal(r.via, 'gmail'); assert.equal(r.diaryCopy, true); assert.match(r.servicem8Reason, /API key/)
  assert.match(calls.find((x) => x.path === '/note.json').opts.body.note, /Emailed a@b.co from Gmail/)
})

test('helpers', () => {
  assert.equal(jobUuidFromUrl(`https://go.servicem8.com/OpenJob/${JOB}`), JOB)
  assert.equal(jobUuidFromUrl('nope'), null)
  assert.equal(fill('Hi {first_name}, {missing}', { first_name: 'Jo' }), 'Hi Jo, {missing}')
})

test('router workaround: with no ServiceM8 send permission, a job email replies to the customer\'s ServiceM8-forwarded email', async () => {
  const sent = []
  const relay = { address: 'messaging-service@post.servicem8.com', threadId: 'th-9', messageId: '<abc@sm8>', references: '<root@sm8> <abc@sm8>', subject: 'Re: NZ Nova Exterior Quote #683' }
  const outbound = { send: async (msg) => { sent.push(msg); return { id: 'g2', threadId: 'th-9' } }, findServiceM8Relay: async (b, q) => (q.customerEmail === 'oliver@example.com' ? relay : null) }
  const { m, calls } = harness({ authMode: 'api_key', scope: null })
  const router = createEmailRouter({ messaging: m, outbound })
  const r = await router.send({ businessId: 'b', to: 'oliver@example.com', subject: 'Your quote', bodyText: 'Hi Oliver', jobUuid: JOB, jobNumber: 683, idempotencyKey: 'x1' })
  assert.equal(r.via, 'servicem8_relay')
  assert.deepEqual({ to: sent[0].to, relayTo: sent[0].relayTo, threadId: sent[0].threadId, inReplyTo: sent[0].inReplyTo, subject: sent[0].subject }, { to: 'oliver@example.com', relayTo: relay.address, threadId: 'th-9', inReplyTo: '<abc@sm8>', subject: 'Re: NZ Nova Exterior Quote #683' })
  assert.equal(calls.filter((c) => c.path === '/note.json').length, 0, 'ServiceM8 records it; no duplicate note')
  const plain = await router.send({ businessId: 'b', to: 'new@example.com', subject: 's', bodyText: 'x', jobUuid: JOB, idempotencyKey: 'x2' })
  assert.equal(plain.via, 'gmail'); assert.equal(plain.diaryCopy, true)
})

test('an API-key connection may send only after a successful test send is recorded', async () => {
  let pc = {}
  const db = { from: () => { const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { pricing_config: pc }, error: null }), update: (v) => { pc = v.pricing_config; return { eq: async () => ({ error: null }) } } }; return q } }
  let fail = true
  const request = async (b, path) => { if (path === '/platform_service_email') { if (fail) throw Object.assign(new Error('Unauthorized'), { status: 401 }); return { data: { messageID: 'm1' } } } return { data: {} } }
  const m = createSm8Messaging({ db, request, connection: async () => ({ auth_mode: 'api_key', scope: '' }) })
  assert.equal((await m.capabilities('b')).email, false)
  assert.equal((await m.probeEmail('b', { to: 'owner@example.com' })).email.ok, false)
  assert.equal((await m.capabilities('b')).email, false)
  fail = false
  assert.equal((await m.probeEmail('b', { to: 'owner@example.com' })).email.ok, true)
  const caps = await m.capabilities('b')
  assert.equal(caps.email, true); assert.equal(caps.verifiedBy, 'test send')
})

test('the quote PDF is uploaded in two steps: attachment record, then the file bytes', async () => {
  const h = harness()
  const uuid = await h.m.quotePdf('b', JOB, 733)
  assert.equal(uuid, '11111111-2222-3333-4444-555555555555')
  const rec = h.calls.find((c) => c.path === '/attachment.json')
  assert.equal(rec.opts.body.related_object_uuid, JOB); assert.ok(!(rec.opts.body instanceof FormData))
  const file = h.calls.find((c) => c.path === '/Attachment/11111111-2222-3333-4444-555555555555.file')
  assert.ok(file.opts.body instanceof Uint8Array); assert.equal(file.opts.body.length, 4)
})

test('after a quote is sent it goes into Pending Quotes for the queue timeframe', async () => {
  const h = harness()
  const r = await h.m.queueForFollowUp('b', JOB, 'Pending Quotes')
  assert.equal(r.ok, true); assert.equal(r.queue, 'Pending Quotes')
  const set = h.calls.find((c) => c.path === `/job/${JOB}.json` && c.opts.body?.queue_uuid)
  assert.equal(set.opts.body.queue_uuid, 'q-pending'); assert.match(set.opts.body.queue_expiry_date, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  assert.equal((await h.m.queueForFollowUp('b', JOB, 'Nope')).ok, false)
})

test('a best-guess address is put to the customer to confirm, right after the paragraph naming it', async () => {
  const { withAddressCheck } = await import('./sm8Messaging.js')
  const body = 'Hi Alfie,\n\nPlease find your quote for 31 Rewi Street, Torbay, Auckland.\n\nThanks'
  const out = withAddressCheck(body, '31 Rewi Street, Torbay, Auckland').split('\n\n')
  assert.match(out[2], /weren't sure this is the correct address, so the quote is for 31 Rewi Street, Torbay, Auckland\. Please confirm/)
  assert.equal(out[3], 'Thanks')
  assert.equal(withAddressCheck(body, null), body)
})

test('email text reaches the job diary as typed: no &#39; or &quot; codes', async () => {
  const { m, calls } = harness()
  const q = await m.sendEmail('b', { to: 'jo@example.com', subject: 'Re: quote', bodyText: `It's "smart" to compare & check`, jobUuid: JOB, idempotencyKey: 'k-quotes' })
  assert.equal(q.via, 'servicem8')
  const qb = calls.filter((x) => x.path === '/platform_service_email').at(-1).opts.body.htmlBody
  assert.match(qb, /It's "smart" to compare &amp; check/, 'apostrophes and quotes stay as typed, so the job diary shows no &#39; codes')
  assert.doesNotMatch(qb, /&#39;|&quot;/)
})
