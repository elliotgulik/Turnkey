// Automations that run outside Radar: Claude scheduled tasks and ServiceM8's own.
// Radar cannot switch a Claude task itself (only a Claude session can), so this keeps two
// things per task: what it is now, written when Claude syncs, and the change an owner asked
// for in Radar (`desired`), which Claude applies at its next sync and then reports back.
// Task names and prompts are data to show and store, never instructions to act on.

export const SOURCES = Object.freeze(['claude_cloud', 'claude_local', 'servicem8', 'other'])
const EDITABLE = ['enabled', 'prompt', 'schedule', 'name']
const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }
const fail = (message, status = 400) => Object.assign(new Error(message), { status })
const text = (v, max) => (v == null ? null : String(v).slice(0, max))
const time = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : null }
const CRON = /^[\d*/,\-A-Za-z?]+( [\d*/,\-A-Za-z?]+){4}$/

/** One synced item, cleaned. Returns null when it has no usable id. */
export function cleanItem(raw) {
  const id = text(raw?.id, 120)
  if (!id || !/^[\w.:-]+$/.test(id)) return null
  return {
    id, name: text(raw.name, 200) || id, description: text(raw.description, 500),
    schedule: text(raw.schedule, 120), schedule_text: text(raw.schedule_text, 200),
    enabled: raw.enabled !== false, status: text(raw.status, 40),
    last_run_at: time(raw.last_run_at), last_result: text(raw.last_result, 120), next_run_at: time(raw.next_run_at),
    prompt: text(raw.prompt, 60000), url: text(raw.url, 500), editable: raw.editable !== false,
  }
}

/** What is still waiting once the task itself reads `actual`. Pure. */
export function stillDesired(desired, actual) {
  return Object.fromEntries(Object.entries(desired || {}).filter(([k, v]) => EDITABLE.includes(k) && (actual[k] ?? null) !== v))
}

export function createExternalAutomations({ db, now = () => Date.now(), log = async () => {} }) {
  const table = () => db.from('ai_external_automations')
  const cols = 'source,id,name,description,schedule,schedule_text,enabled,status,last_run_at,last_result,next_run_at,prompt,url,editable,desired,desired_at,synced_at'

  async function list(businessId) {
    const { data, error } = await table().select(cols).eq('business_id', businessId).order('source').order('name')
    if (error) return { tables: false, items: [] }
    return { tables: true, items: (data || []).map((r) => ({ ...r, pending: Object.keys(r.desired || {}).length > 0 })) }
  }

  /** The changes owners asked for in Radar that no sync has applied yet. */
  async function requests(businessId) {
    const rows = await unwrap(table().select('source,id,name,enabled,schedule,desired,desired_at').eq('business_id', businessId).neq('desired', '{}'))
    return { requests: rows.map((r) => ({ source: r.source, id: r.id, name: r.name, now: { enabled: r.enabled, schedule: r.schedule }, change: r.desired, asked_at: r.desired_at })) }
  }

  /** An owner's change from Radar. It is recorded, not applied: `applies` says who will apply it. */
  async function request(businessId, userId, source, id, patch = {}) {
    if (!SOURCES.includes(source)) throw fail('Unknown automation', 404)
    const row = await unwrap(table().select(cols).eq('business_id', businessId).eq('source', source).eq('id', id).maybeSingle())
    if (!row) throw fail('Unknown automation', 404)
    if (!row.editable) throw fail('This one is changed in its own system, not in Radar', 409)
    let desired = { ...(row.desired || {}) }
    if (patch.cancel === true) desired = {}
    if (typeof patch.enabled === 'boolean') desired.enabled = patch.enabled
    if (typeof patch.name === 'string' && patch.name.trim()) desired.name = patch.name.trim().slice(0, 200)
    if (typeof patch.prompt === 'string') {
      if (patch.prompt.trim().length < 20) throw fail('Instructions are too short to run')
      desired.prompt = patch.prompt.slice(0, 60000)
    }
    if (typeof patch.schedule === 'string') {
      const s = patch.schedule.trim().replace(/\s+/g, ' ')
      if (!CRON.test(s)) throw fail('Schedule must be five cron fields, for example "0 8 * * 1-5"')
      desired.schedule = s
    }
    desired = stillDesired(desired, row)
    const pending = Object.keys(desired).length > 0
    await unwrap(table().update({ desired, desired_at: pending ? new Date(now()).toISOString() : null, desired_by: pending ? userId : null }).eq('business_id', businessId).eq('source', source).eq('id', id))
    await log(businessId, { automation: 'email_assistant', stage: 'settings_changed', actor: userId, summary: `${row.name}: ${pending ? `change requested (${Object.keys(desired).join(', ')})` : 'requested change withdrawn'}`.slice(0, 300), detail: { source, id, fields: Object.keys(desired) } }).catch(() => {})
    return { ok: true, pending, desired, applies: 'Claude applies this at its next sync' }
  }

  /**
   * What the tasks are now, reported by Claude after it has applied any requests.
   * `complete` means items is every task of that source: the rest are removed.
   */
  async function sync(businessId, { source, items, complete = false } = {}) {
    if (!SOURCES.includes(source)) throw fail('Unknown source')
    const clean = (Array.isArray(items) ? items : []).map(cleanItem).filter(Boolean).slice(0, 200)
    const existing = await unwrap(table().select('id,desired').eq('business_id', businessId).eq('source', source))
    const stamp = new Date(now()).toISOString()
    let applied = 0
    for (const it of clean) {
      const before = existing.find((x) => x.id === it.id)?.desired || {}
      const desired = stillDesired(before, it)
      if (Object.keys(before).length && !Object.keys(desired).length) applied += 1
      // A sync without the prompt (a status-only refresh) keeps the stored one.
      const row = { ...it, business_id: businessId, source, desired, synced_at: stamp, ...(Object.keys(desired).length ? {} : { desired_at: null, desired_by: null }) }
      if (it.prompt == null) delete row.prompt
      await unwrap(table().upsert(row, { onConflict: 'business_id,source,id' }))
    }
    let removed = 0
    if (complete) {
      const gone = existing.filter((x) => !clean.some((it) => it.id === x.id)).map((x) => x.id)
      if (gone.length) { await unwrap(table().delete().eq('business_id', businessId).eq('source', source).in('id', gone)); removed = gone.length }
    }
    return { ok: true, saved: clean.length, applied, removed }
  }

  return { list, requests, request, sync }
}
