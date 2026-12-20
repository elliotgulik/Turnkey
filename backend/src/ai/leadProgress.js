// Keep TurnKey's lead list honest. Radar answers leads by email through ServiceM8
// (address questions, quotes) and those sends are recorded against the TurnKey
// job in ai_activity_log and ai_approval_items, but the lead itself stayed
// "new", so the Leads page kept counting it as unanswered.
//
// This sweep moves a "new" lead to "contacted" or "quoted" only on evidence that
// a message actually went out: a successful send in the activity log, an
// executed approval, or ServiceM8's own quote-sent flag on the linked job. The
// time stamped is the send's own time, never "now".

const DAY = 86400000
const QUOTE_STAGES = new Set(['quote_sent', 'quote_flagged_sent'])

/** Which progress a log row proves, or null. */
export function progressFromLog(a) {
  if (!a || a.outcome !== 'success') return null
  if (QUOTE_STAGES.has(a.stage)) return 'quoted'
  if (a.stage === 'email_sent') return /^quote email\b/i.test(String(a.summary || '')) ? 'quoted' : 'contacted'
  return null
}

/** Which progress an executed approval proves, or null. */
export function progressFromApproval(a) {
  if (!a || a.status !== 'executed') return null
  if (a.kind === 'quote' || a.kind === 'send_quote') return 'quoted'
  if (a.kind === 'email_draft') return 'contacted'
  return null
}

const RANK = { contacted: 1, quoted: 2 }

/**
 * Combine evidence per job: the strongest progress wins; each kind keeps its earliest time.
 * @returns {Map<string, {to:'contacted'|'quoted', contactedAt:string, quoteSentAt?:string, sources:string[]}>}
 */
export function combine(evidence) {
  const out = new Map()
  for (const e of evidence) {
    if (!e?.jobId || !e.to) continue
    // A source without a trustworthy time (ServiceM8's blank stamp) still proves the step; others supply the time.
    const at = e.at && Date.parse(e.at) > Date.parse('2020-01-01') ? e.at : null
    const cur = out.get(e.jobId) || { to: e.to, contactedAt: null, sources: [] }
    if (RANK[e.to] > RANK[cur.to]) cur.to = e.to
    if (at && (!cur.contactedAt || at < cur.contactedAt)) cur.contactedAt = at
    if (e.to === 'quoted' && at && (!cur.quoteSentAt || at < cur.quoteSentAt)) cur.quoteSentAt = at
    if (!cur.sources.includes(e.source)) cur.sources.push(e.source)
    out.set(e.jobId, cur)
  }
  return out
}

/**
 * @param {object} d
 * @param {object} d.db supabase client (service role)
 * @param {(businessId:string, path:string) => Promise<{data:object}>} [d.sm8Request]
 * @param {(businessId:string, e:object) => Promise<void>} [d.log]
 */
export function createLeadProgress({ db, sm8Request = null, log = async () => {}, now = () => Date.now(), lookbackDays = 45 }) {
  const unwrap = async (q) => { const r = await q; if (r.error) throw r.error; return r.data || [] }
  const chunks = (xs, n = 100) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n))

  async function evidenceFor(businessId, ids) {
    const evidence = []
    for (const part of chunks(ids)) {
      const logs = await unwrap(db.from('ai_activity_log').select('job_id,stage,outcome,summary,created_at').eq('business_id', businessId).in('job_id', part).in('stage', ['email_sent', 'quote_sent', 'quote_flagged_sent']))
      for (const a of logs) { const to = progressFromLog(a); if (to) evidence.push({ jobId: a.job_id, to, at: a.created_at, source: 'radar' }) }
      const approvals = await unwrap(db.from('ai_approval_items').select('job_id,kind,status,executed_at,decided_at,updated_at').eq('business_id', businessId).eq('status', 'executed').in('job_id', part))
      for (const a of approvals) { const to = progressFromApproval(a); if (to) evidence.push({ jobId: a.job_id, to, at: a.executed_at || a.decided_at || a.updated_at, source: 'approval' }) }
    }
    if (sm8Request) {
      // A quote sent from the ServiceM8 job itself (Send Quote button or Radar's API send).
      for (const part of chunks(ids)) {
        const maps = await unwrap(db.from('external_object_mappings').select('local_id,external_uuid').eq('business_id', businessId).eq('object_type', 'job').in('local_id', part)).catch(() => [])
        for (const m of maps.slice(0, 40)) {
          const job = await sm8Request(businessId, `/job/${m.external_uuid}.json`).then((r) => r?.data, () => null)
          if (job && ['1', 1, true].includes(job.quote_sent)) {
            const stamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(job.quote_sent_stamp || '')) ? nzToIso(job.quote_sent_stamp) : null
            evidence.push({ jobId: m.local_id, to: 'quoted', at: stamp, source: 'servicem8' })
          }
        }
      }
    }
    return evidence
  }

  /** Move answered "new" leads on. Returns what changed. */
  async function sync(businessId, { dryRun = false } = {}) {
    const since = new Date(now() - lookbackDays * DAY).toISOString()
    const leads = await unwrap(db.from('jobs').select('id,status,details,created_at').eq('business_id', businessId).in('status', ['new', 'contacted']).gte('created_at', since).limit(1000))
    if (!leads.length) return { checked: 0, changed: [] }
    const progress = combine(await evidenceFor(businessId, leads.map((l) => String(l.id))))
    const changed = []
    for (const lead of leads) {
      const p = progress.get(String(lead.id))
      if (!p) continue
      const to = p.to === 'quoted' ? 'quoted' : lead.status === 'new' ? 'contacted' : null
      if (!to || to === lead.status) continue
      const d = lead.details || {}
      const history = Array.isArray(d.salesHistory) ? d.salesHistory : []
      const fallback = new Date(now()).toISOString()
      p.contactedAt ||= p.quoteSentAt || fallback
      if (p.to === 'quoted') p.quoteSentAt ||= fallback
      const at = to === 'quoted' ? p.quoteSentAt : p.contactedAt
      // The same fields the app's own buttons write (epoch ms), so analytics and response times count it.
      const atMs = Date.parse(at), firstMs = Date.parse(p.contactedAt)
      const prevQuote = typeof d.quoteSentAt === 'number' ? d.quoteSentAt : Date.parse(d.quoteSentAt)
      const details = {
        ...d,
        contactedAt: d.contactedAt || p.contactedAt,
        firstResponseAt: d.firstResponseAt || firstMs,
        ...(to === 'quoted' ? { quoteSentAt: Number.isFinite(prevQuote) ? prevQuote : atMs, lastQuoteSentAt: atMs, followupsBy: 'radar' } : {}),
        responseEvents: [...(Array.isArray(d.responseEvents) ? d.responseEvents : []), { at: atMs, type: to === 'quoted' ? 'quote_sent' : 'email_sent', by: 'radar', byName: 'Radar' }],
        salesHistory: [...history, { from: lead.status, to, at: atMs, label: to === 'quoted' ? 'Quote sent' : 'Contacted', automatic: true, by: 'radar', evidence: p.sources }],
      }
      changed.push({ jobId: lead.id, from: lead.status, to, at, sources: p.sources })
      if (dryRun) continue
      // Only move a lead that is still where we read it, so a staff change in between wins.
      const r = await db.from('jobs').update({ status: to, details }).eq('business_id', businessId).eq('id', lead.id).eq('status', lead.status).select('id')
      if (r.error) { changed[changed.length - 1].error = r.error.message; continue }
    }
    if (!dryRun && changed.length) await log(businessId, { automation: 'email_assistant', stage: 'leads_progressed', outcome: 'success', summary: `${changed.length} answered lead${changed.length === 1 ? '' : 's'} moved out of New (${changed.filter((c) => c.to === 'quoted').length} quoted, ${changed.filter((c) => c.to === 'contacted').length} contacted)`, detail: { changed: changed.slice(0, 50) } }).catch(() => {})
    return { checked: leads.length, changed }
  }

  return { sync }
}

// ServiceM8 wall clock (Pacific/Auckland) to ISO.
function nzToIso(ts, tz = 'Pacific/Auckland') {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(ts)
  if (!m || +m[1] < 2020) return null // ServiceM8 writes 0000-00-00 00:00:00 for "never"
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
  const off = (t) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t)).map((x) => [x.type, x.value])); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t }
  return new Date(asUtc - off(asUtc - off(asUtc))).toISOString()
}
