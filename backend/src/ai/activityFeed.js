// One timeline of everything that happened with customers: Radar's own actions
// (ai_activity_log) merged with ServiceM8's job emails in both directions and,
// where ServiceM8 exposes them, job SMS. Read-only.
//
// A Radar email and the ServiceM8 copy of it are the same message: when an
// outbound ServiceM8 email lands within a few minutes of a Radar send on the same
// job, they are shown once, credited to Radar.

const DAY = 86400000
const MATCH_MS = 5 * 60000
export const FEED_TYPES = Object.freeze(['quote', 'email', 'text', 'followup', 'booking', 'radar'])

const STAGE_TYPE = {
  quote_sent: 'quote', quoted: 'quote', quote_generated: 'quote', quote_flagged_sent: 'quote', price_adjusted: 'quote', approval_requested: 'radar',
  email_sent: 'email', quote_reply: 'email', email_classified: 'email', form_answered: 'email',
  quote_followup: 'followup',
  booking_moved: 'booking', booked: 'booking', booking_created: 'booking', slots_offered: 'booking', confirmed: 'booking',
}

/** Classify a Radar activity-log row. */
export function radarType(stage = '') {
  const s = String(stage)
  if (STAGE_TYPE[s]) return STAGE_TYPE[s]
  if (/book|slot|schedul/.test(s)) return 'booking'
  if (/follow/.test(s)) return 'followup'
  if (/quote/.test(s)) return 'quote'
  if (/email|reply/.test(s)) return 'email'
  return 'radar'
}

/** Classify a ServiceM8 email by its subject and text. */
export function emailType(e) {
  const subject = String(e.subject || ''), text = String(e.message_text || '')
  if (e.direction === 'outbound' && /\bquote\b/i.test(subject) && /just checking|following up|follow up|closing the loop|about to expire/i.test(text)) return 'followup'
  if (e.direction === 'outbound' && /^(nz )?nova exterior quote\b/i.test(subject.trim())) return 'quote'
  return 'email'
}

// ServiceM8 timestamps are account wall-clock "YYYY-MM-DD HH:MM:SS" (Pacific/Auckland).
function sm8ToIso(ts, tz = 'Pacific/Auckland') {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(ts || ''))
  if (!m) return null
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
  const offset = (t) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t)).map((x) => [x.type, x.value])); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t }
  const guess = asUtc - offset(asUtc)
  return new Date(asUtc - offset(guess)).toISOString()
}
function sm8Wall(ms, tz = 'Pacific/Auckland') {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`
}
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }
// Drop the quoted earlier conversation from a reply so the snippet is the new text.
export function freshText(text) {
  const t = String(text || '')
  const cut = t.search(/\n\s*(On .{4,80} wrote:|From: .+|-----Original Message-----|Sent from my )/i)
  return cut > 0 ? t.slice(0, cut) : t
}

/**
 * @param {object} d
 * @param {object} d.db supabase client
 * @param {(businessId:string, path:string) => Promise<object[]>} [d.readList] ServiceM8 list reader
 */
export function createActivityFeed({ db, readList = null, now = () => Date.now(), cacheMs = 5 * 60000 }) {
  const cache = new Map()
  async function cached(key, fn) {
    const hit = cache.get(key)
    if (hit && now() - hit.at < cacheMs) return hit.value
    const value = await fn()
    cache.set(key, { at: now(), value })
    return value
  }

  async function jobIndex(businessId) {
    return cached(`jobs:${businessId}`, async () => {
      const [jobs, companies] = await Promise.all([
        readList(businessId, '/job.json?$filter=' + encodeURIComponent('active eq 1')).catch(() => []),
        readList(businessId, '/company.json?$filter=' + encodeURIComponent('active eq 1')).catch(() => []),
      ])
      const names = new Map((companies || []).map((c) => [c.uuid, c.name]))
      return new Map((jobs || []).map((j) => [j.uuid, { uuid: j.uuid, number: j.generated_job_id || null, customer: names.get(j.company_uuid) || null, address: j.job_address || null, status: j.status || null }]))
    })
  }

  async function sms(businessId, since) {
    // ServiceM8 does not document an SMS list for every account; report what happened.
    for (const path of ['/sms.json', '/smsmessage.json']) {
      try {
        const rows = await readList(businessId, `${path}?$filter=${encodeURIComponent(`timestamp gt '${since}'`)}`)
        if (Array.isArray(rows)) return { rows, source: path }
      } catch (e) { /* try the next */ }
    }
    return { rows: [], source: null }
  }

  /**
   * @param {string} businessId
   * @param {{days?:number, type?:string, automation?:string, q?:string, limit?:number}} o
   */
  async function feed(businessId, { days = 7, type = null, automation = null, q = null, limit = 300 } = {}) {
    days = Math.min(60, Math.max(1, Number(days) || 7))
    const sinceMs = now() - days * DAY
    const sources = { radar: 'ok', email: readList ? 'ok' : 'not connected', text: readList ? 'unavailable' : 'not connected' }
    let radarQ = db.from('ai_activity_log').select('id,automation,stage,outcome,summary,created_at,job_id,detail,actor').eq('business_id', businessId).gte('created_at', new Date(sinceMs).toISOString()).order('created_at', { ascending: false }).limit(1000)
    if (automation) radarQ = radarQ.eq('automation', automation)
    const radarRes = await radarQ
    if (radarRes.error) throw radarRes.error
    const radar = (radarRes.data || []).filter((a) => !['settings_changed', 'settings', 'model_trained', 'training_skipped', 'data_imported', 'validation_run', 'historical_validation', 'storey_evaluation', 'tracking_setting', 'template_edited', 'load', 'verify', 'email_recap', 'leads_progressed'].includes(a.stage))

    let emails = [], texts = [], jobs = new Map()
    if (readList && !automation) {
      const since = sm8Wall(sinceMs)
      const list = (direction) => readList(businessId, '/email.json?$filter=' + encodeURIComponent(`direction eq ${direction} and related_object eq job`) + '&limit=500&cursor=-1').then((r) => r || [])
      const [out, inbound, idx, sm] = await Promise.all([
        list('outbound').catch((e) => { sources.email = `failed: ${String(e.message || e).slice(0, 80)}`; return [] }),
        list('inbound').catch(() => []),
        jobIndex(businessId).catch(() => new Map()),
        sms(businessId, since),
      ])
      jobs = idx
      emails = [...out.map((e) => ({ ...e, direction: 'outbound' })), ...inbound.map((e) => ({ ...e, direction: 'inbound' }))].filter((e) => String(e.timestamp || '') >= since)
      texts = sm.rows
      sources.text = sm.source ? 'ok' : 'unavailable from ServiceM8'
    }

    const items = []
    const radarSends = radar.filter((a) => ['email_sent', 'quote_sent', 'quote_followup', 'quote_reply'].includes(a.stage)).map((a) => ({ a, t: Date.parse(a.created_at), job: a.detail?.jobUuid || a.detail?.job_uuid || null }))
    const credited = new Set()
    for (const e of emails) {
      const at = sm8ToIso(e.timestamp)
      if (!at) continue
      const job = jobs.get(e.related_object_uuid) || { uuid: e.related_object_uuid }
      let actor = e.direction === 'inbound' ? (job.customer || e.from_email || 'Customer') : 'Nova (ServiceM8)'
      if (e.direction === 'outbound') {
        const t = Date.parse(at)
        const m = radarSends.find((r) => !credited.has(r.a.id) && Math.abs(r.t - t) < MATCH_MS && (!r.job || r.job === e.related_object_uuid))
        if (m) { credited.add(m.a.id); actor = 'Radar' }
      }
      items.push({ id: `sm8e:${e.uuid}`, at, type: emailType(e), direction: e.direction, actor, title: clip(e.subject || (e.direction === 'inbound' ? 'Customer email' : 'Email'), 140), text: clip(freshText(e.message_text), 280), to: e.direction === 'outbound' ? (e.to_email || e.to || null) : null, from: e.direction === 'inbound' ? (e.from_email || null) : null, job, source: 'servicem8' })
    }
    for (const s of texts) {
      const at = sm8ToIso(s.timestamp || s.sent_timestamp || s.create_date)
      if (!at) continue
      const inbound = String(s.direction || '').toLowerCase() === 'inbound'
      const job = jobs.get(s.related_object_uuid || s.job_uuid) || (s.related_object_uuid ? { uuid: s.related_object_uuid } : null)
      items.push({ id: `sm8s:${s.uuid}`, at, type: 'text', direction: inbound ? 'inbound' : 'outbound', actor: inbound ? (job?.customer || 'Customer') : 'Nova (ServiceM8)', title: inbound ? 'Text from customer' : 'Text sent', text: clip(s.message || s.message_text || s.body, 280), to: inbound ? null : (s.to_number || s.mobile || null), from: inbound ? (s.from_number || null) : null, job, source: 'servicem8' })
    }
    for (const a of radar) {
      if (credited.has(a.id)) continue
      const job = a.detail?.jobUuid ? (jobs.get(a.detail.jobUuid) || { uuid: a.detail.jobUuid }) : null
      items.push({ id: `radar:${a.id}`, at: a.created_at, type: radarType(a.stage), direction: null, actor: 'Radar', title: clip(a.summary || a.stage.replace(/_/g, ' '), 200), text: '', outcome: a.outcome || null, automation: a.automation, stage: a.stage, job, source: 'radar' })
    }

    let out = items
    if (type && FEED_TYPES.includes(type)) out = out.filter((i) => i.type === type)
    if (q) { const n = String(q).toLowerCase(); out = out.filter((i) => [i.title, i.text, i.actor, i.to, i.from, i.job?.customer, i.job?.address, i.job?.number].some((x) => x && String(x).toLowerCase().includes(n))) }
    out.sort((x, y) => (y.at > x.at ? 1 : y.at < x.at ? -1 : 0))
    const counts = Object.fromEntries(FEED_TYPES.map((t) => [t, items.filter((i) => i.type === t).length]))
    return { items: out.slice(0, Math.min(500, Number(limit) || 300)), counts, total: items.length, days, sources }
  }

  return { feed }
}
