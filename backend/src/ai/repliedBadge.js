// "Replied" badge on ServiceM8 jobs.
//
// A job whose latest customer email has been answered carries the badge; when the customer
// writes again it comes off until someone answers. "Answered" means an outbound email on the
// job after the customer's latest one, whoever sent it (Radar, staff in ServiceM8, another
// automation). ServiceM8's own automated emails (follow-ups, reminders, invoices, review
// requests) are not answers.
//
// One process-wide memory of what each job was last set to keeps this to two list reads per
// sweep; a job is only read and written when its state changes (or once after a restart).

import crypto from 'node:crypto'

export const BADGE_NAME = 'Replied'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const AUTOMATED = /follow[\s-]?up|reminder|invoice|receipt|review|statement|booking confirmation/i

/** jobUuid -> true (answered) | false (waiting on us), for jobs with a customer email since `since`. */
export function repliedState(inbound = [], outbound = [], since = '') {
  const lastIn = new Map(), lastOut = new Map()
  for (const e of inbound) {
    const j = e.related_object_uuid, t = String(e.timestamp || '')
    if (!j || !e.from_email || t < since) continue
    if (t > (lastIn.get(j) || '')) lastIn.set(j, t)
  }
  for (const e of outbound) {
    const j = e.related_object_uuid, t = String(e.timestamp || '')
    if (!j || !lastIn.has(j) || AUTOMATED.test(String(e.subject || ''))) continue
    if (t > (lastOut.get(j) || '')) lastOut.set(j, t)
  }
  const state = new Map()
  for (const [j, t] of lastIn) state.set(j, (lastOut.get(j) || '') > t)
  return state
}

export function createRepliedBadge({ readList, request, wall, now = () => Date.now(), lookbackDays = 30, maxWrites = 25 }) {
  const known = new Map() // `${businessId}:${jobUuid}` -> boolean last applied
  const badgeIds = new Map()
  const list = (businessId, direction) => readList(businessId, '/email.json?$filter=' + encodeURIComponent(`direction eq ${direction} and related_object eq job`) + '&limit=500&cursor=-1').then((r) => r || [])

  async function badgeId(businessId) {
    if (badgeIds.has(businessId)) return badgeIds.get(businessId)
    const catalog = (await readList(businessId, '/badge.json')) || []
    let id = catalog.find((b) => String(b.name || '').toLowerCase() === BADGE_NAME.toLowerCase() && Number(b.active ?? 1) !== 0)?.uuid
    if (!id) {
      id = crypto.randomUUID()
      await request(businessId, '/badge.json', { method: 'POST', body: { uuid: id, name: BADGE_NAME } })
    }
    if (!UUID_RE.test(String(id))) throw new Error('ServiceM8 returned an invalid badge identifier')
    badgeIds.set(businessId, id)
    return id
  }

  async function apply(businessId, jobUuid, on, id) {
    const path = `/job/${jobUuid}.json`
    const job = (await request(businessId, path)).data
    if (!job?.uuid) return false
    let badges = job.badges || []
    if (typeof badges === 'string') { try { badges = JSON.parse(badges || '[]') } catch { return false } }
    if (!Array.isArray(badges) || badges.some((b) => !UUID_RE.test(String(b)))) return false
    const has = badges.includes(id)
    if (has === on) return false
    const next = on ? [...badges, id] : badges.filter((b) => b !== id)
    await request(businessId, path, { method: 'POST', body: { badges: JSON.stringify(next) } })
    return true
  }

  async function sync(businessId) {
    const since = wall(now() - lookbackDays * 86400000)
    const [inbound, outbound] = await Promise.all([list(businessId, 'inbound'), list(businessId, 'outbound')])
    const state = repliedState(inbound, outbound, since)
    const pending = [...state].filter(([j, on]) => known.get(`${businessId}:${j}`) !== on)
    if (!pending.length) return { jobs: state.size, added: 0, removed: 0 }
    const id = await badgeId(businessId)
    let added = 0, removed = 0
    for (const [j, on] of pending.slice(0, maxWrites)) {
      try {
        const changed = await apply(businessId, j, on, id)
        known.set(`${businessId}:${j}`, on)
        if (changed) { if (on) added++; else removed++ }
      } catch { /* left for the next sweep */ }
    }
    return { jobs: state.size, added, removed }
  }

  return { sync, state: repliedState }
}
