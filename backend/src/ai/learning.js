// Radar learns from every correction (Elliot, 21 Dec 2026: "every time something
// is corrected you learn why"). Three sources, each turned into one ai_lessons row:
//
//  1. An approval the owner edited or rejected: what Radar wrote vs what went out.
//  2. A price changed on a quote Radar sent: Radar's line vs the ServiceM8 line now.
//  3. A person's follow-up email on a job soon after Radar replied: what Radar said
//     and what the person added.
//
// The reason is the owner's own note when there is one; otherwise Claude's best
// reading of the change, stored as "inferred" so it is never mistaken for the
// owner's words, and editable in the Learning tab. Lessons feed every customer
// reply and, for prices, a bounded per-service adjustment (see priceFactors).

const DAY = 86400000
const clip = (s, n) => { const t = String(s ?? '').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }
const round2 = (n) => Math.round(n * 100) / 100

/** Text of an approval payload for comparison: the email body, or the quote lines. */
export function payloadText(p = {}) {
  if (p.bodyText) return String(p.bodyText)
  const lines = p.quote?.lines || p.lines
  if (Array.isArray(lines)) return lines.map((l) => `${l.label || l.service}: $${l.priceInclGst ?? l.price ?? '?'}`).join('\n') + (p.quote?.totalInclGst != null ? `\nTotal: $${p.quote.totalInclGst}` : '')
  if (p.slot?.label) return `Booking: ${p.slot.label}`
  return ''
}

/** Service price changes between two quote payloads: [{service, from, to, ratio}]. */
export function linePriceChanges(before = {}, after = {}) {
  const b = before.quote?.lines || before.lines || [], a = after.quote?.lines || after.lines || []
  const out = []
  for (const l of b) {
    const m = a.find((x) => x.service === l.service)
    const from = Number(l.priceInclGst), to = Number(m?.priceInclGst)
    if (m && from > 0 && to > 0 && Math.abs(to - from) / from >= 0.03) out.push({ service: l.service, from, to, ratio: round2(to / from) })
  }
  return out
}

const KIND_OF = { quote: 'quote', send_quote: 'quote', email_draft: 'reply', customer_reply: 'reply', booking_proposal: 'booking' }

/**
 * Per-service price adjustment learned from the owner's price corrections: the median of
 * corrected/Radar ratios, only once a service has at least `min` corrections, bounded to ±maxPct.
 */
export function priceFactors(lessons, { min = 3, maxPct = 15 } = {}) {
  const by = {}
  for (const l of lessons) if (l.kind === 'quote' && l.service && Number(l.ratio) > 0 && l.active !== false) (by[l.service] ||= []).push(Number(l.ratio))
  const out = {}
  for (const [svc, rs] of Object.entries(by)) {
    if (rs.length < min) continue
    const s = [...rs].sort((x, y) => x - y)
    const med = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
    const f = Math.min(1 + maxPct / 100, Math.max(1 - maxPct / 100, med))
    if (Math.abs(f - 1) >= 0.02) out[svc] = { factor: round2(f), corrections: rs.length }
  }
  return out
}

/** Apply learned factors to effort rates (setup, rate and minimum move together). */
export function adjustRates(rates, factors) {
  const out = { ...rates }
  for (const [svc, { factor }] of Object.entries(factors || {})) {
    const r = out[svc]
    if (!r) continue
    out[svc] = { ...r, ...(r.setup != null ? { setup: Math.round(r.setup * factor) } : {}), ...(r.rate != null ? { rate: round2(r.rate * factor) } : {}), ...(r.min != null ? { min: Math.round(r.min * factor) } : {}), learnedFactor: factor }
  }
  return out
}

/**
 * @param {object} d
 * @param {object} d.db
 * @param {object} [d.ai] provider with explainCorrection()
 * @param {(b:string, path:string) => Promise<object[]>} [d.readList]
 * @param {(name:string) => string|null} [d.classifyLine] ServiceM8 line name -> service key
 */
export function createLearning({ db, ai = null, readList = null, classifyLine = null, log = async () => {}, now = () => Date.now(), lookbackDays = 30 }) {
  const unwrap = async (q) => { const r = await q; if (r.error) throw r.error; return r.data || [] }

  async function existing(businessId, source, refs) {
    if (!refs.length) return new Set()
    const rows = await unwrap(db.from('ai_lessons').select('source_ref').eq('business_id', businessId).eq('source', source).in('source_ref', refs))
    return new Set(rows.map((r) => r.source_ref))
  }

  async function explain(kind, before, after, context) {
    if (!ai?.explainCorrection || (ai.enabled && !ai.enabled('triage'))) return { why: null, rule: null, whySource: 'unknown' }
    try {
      const r = await ai.explainCorrection({ kind, before, after, context })
      return { why: r.why || null, rule: r.clear ? r.rule : null, whySource: r.why ? 'inferred' : 'unknown' }
    } catch { return { why: null, rule: null, whySource: 'unknown' } }
  }

  async function save(businessId, row) {
    const r = await db.from('ai_lessons').upsert({ business_id: businessId, ...row, updated_at: new Date(now()).toISOString() }, { onConflict: 'business_id,source,source_ref', ignoreDuplicates: true })
    if (r.error) throw r.error
  }

  /** 1. Edited and rejected approvals. */
  async function fromApprovals(businessId, since) {
    const rows = await unwrap(db.from('ai_approval_items').select('id,kind,title,status,payload,edited_payload,decision_note,decided_at').eq('business_id', businessId).in('status', ['edited', 'rejected', 'executed']).gte('decided_at', since).order('decided_at', { ascending: false }).limit(200))
    const corrected = rows.filter((r) => r.status === 'rejected' || (r.edited_payload && payloadText({ ...r.payload, ...r.edited_payload }) !== payloadText(r.payload)))
    const seen = await existing(businessId, 'approval', corrected.map((r) => r.id))
    const made = []
    for (const r of corrected.filter((x) => !seen.has(x.id)).slice(0, 20)) {
      const kind = KIND_OF[r.payload?.approvalKind || r.kind] || 'general'
      const before = payloadText(r.payload)
      const after = r.status === 'rejected' ? '(rejected: not sent)' : payloadText({ ...r.payload, ...r.edited_payload })
      const note = String(r.decision_note || '').trim()
      const e = note ? { why: note, rule: null, whySource: 'owner' } : await explain(kind, before, after, r.payload?.customerText || r.title)
      if (note && ai?.explainCorrection) { const x = await explain(kind, before, after, `Owner's reason: ${note}`); e.rule = x.rule }
      await save(businessId, { source: 'approval', source_ref: r.id, kind, title: clip(r.title, 200), before_text: clip(before, 3000), after_text: clip(after, 3000), why: e.why, why_source: e.whySource, rule: e.rule })
      // Price edits on a quote also teach the price, per service.
      for (const c of linePriceChanges(r.payload, { ...r.payload, ...(r.edited_payload || {}) })) await save(businessId, { source: 'approval_price', source_ref: `${r.id}:${c.service}`, kind: 'quote', service: c.service, title: `${c.service}: $${c.from} → $${c.to}`, before_text: String(c.from), after_text: String(c.to), ratio: c.ratio, why: e.why, why_source: e.whySource, rule: e.rule })
      made.push(r.id)
    }
    return made.length
  }

  /** 2. Prices changed in ServiceM8 on quotes Radar sent. */
  async function fromQuotePrices(businessId, since) {
    if (!readList || !classifyLine) return 0
    const journeys = await unwrap(db.from('ai_journeys').select('id,data,updated_at').eq('business_id', businessId).in('state', ['quote_sent', 'accepted', 'slots_offered', 'booking', 'confirmed', 'closed']).gte('updated_at', since).limit(200))
    const sent = journeys.map((j) => {
      const h = j.data?.handoff || {}
      const m = ['approved', 'quote'].map((k) => String(h[k]?.url || '').match(/\/OpenJob\/([0-9a-f-]{36})/i)).find(Boolean)
      return m && j.data?.quote?.lines?.length ? { journeyId: j.id, jobUuid: m[1], lines: j.data.quote.lines, discount: Number(j.data.quote.packageDiscountRate) || 0, address: j.data?.facts?.property_address || '' } : null
    }).filter(Boolean)
    const made = []
    for (const q of sent.slice(0, 40)) {
      const mats = await readList(businessId, `/jobmaterial.json?$filter=${encodeURIComponent(`job_uuid eq '${q.jobUuid}' and active eq 1`)}`).catch(() => null)
      if (!mats?.length) continue
      const now = mats.map((m) => ({ service: classifyLine(m.name), incl: Number(m.price) * (Number(m.quantity) || 1) * 1.15, name: m.name })).filter((m) => m.service && m.incl > 0)
      for (const l of q.lines) {
        const m = now.filter((x) => x.service === l.service)
        if (m.length !== 1 || !(l.priceInclGst > 0)) continue
        const to = round2(m[0].incl), from = Number(l.priceInclGst)
        if (Math.abs(to - from) / from < 0.03) continue
        // A ServiceM8 line showing the package discount (10% / 15%) is the same price, not a correction.
        if ([q.discount, 0.1, 0.15].some((d) => d > 0 && Math.abs(to / from - (1 - d)) < 0.015)) continue
        const ref = `${q.jobUuid}:${l.service}:${Math.round(to)}`
        if ((await existing(businessId, 'quote_price', [ref])).size) continue
        const e = await explain('quote price', `${l.label || l.service} at ${q.address}: $${from} (basis: ${l.basis || 'measured'})`, `${m[0].name}: $${to}`, `Quantity ${l.quantity ?? '?'} ${l.unit || ''}`)
        await save(businessId, { source: 'quote_price', source_ref: ref, kind: 'quote', service: l.service, title: `${l.label || l.service} at ${clip(q.address, 60)}: $${from} → $${to}`, before_text: String(from), after_text: String(to), ratio: round2(to / from), why: e.why, why_source: e.whySource, rule: e.rule })
        made.push(ref)
      }
    }
    return made.length
  }

  /** 3. A person's email on a job within 48h after Radar's reply. */
  async function fromFollowUps(businessId, since, feed) {
    if (!feed) return 0
    const f = await feed(businessId, { days: Math.min(14, lookbackDays), type: null })
    const mail = f.items.filter((i) => String(i.id).startsWith('sm8e:') && i.job?.uuid).sort((a, b) => (a.at < b.at ? -1 : 1))
    const outbound = mail.filter((i) => i.direction === 'outbound')
    const made = []
    for (let k = 0; k < outbound.length; k++) {
      const radar = outbound[k]
      if (radar.actor !== 'Radar') continue
      const person = outbound.slice(k + 1).find((x) => x.job.uuid === radar.job.uuid && x.actor !== 'Radar' && Date.parse(x.at) - Date.parse(radar.at) < 2 * DAY && x.type !== 'followup')
      if (!person) continue
      // A person answering the customer's next email is not a correction of Radar.
      if (mail.some((x) => x.direction === 'inbound' && x.job.uuid === radar.job.uuid && x.at > radar.at && x.at < person.at)) continue
      const ref = person.id
      if ((await existing(businessId, 'staff_followup', [ref])).size) continue
      const e = await explain('customer reply', radar.text, person.text, `Job ${radar.job.number || ''} ${radar.job.customer || ''}`)
      await save(businessId, { source: 'staff_followup', source_ref: ref, kind: 'reply', title: clip(`Follow-up after Radar on #${radar.job.number || '?'} ${radar.job.customer || ''}`, 200), before_text: clip(radar.text, 3000), after_text: clip(person.text, 3000), why: e.why, why_source: e.whySource, rule: e.rule })
      made.push(ref)
    }
    return made.length
  }

  async function sweep(businessId, { feed = null } = {}) {
    const since = new Date(now() - lookbackDays * DAY).toISOString()
    const counts = { approvals: 0, prices: 0, followUps: 0 }
    counts.approvals = await fromApprovals(businessId, since).catch((e) => { console.warn('[AI learning approvals]', e.message); return 0 })
    counts.prices = await fromQuotePrices(businessId, since).catch((e) => { console.warn('[AI learning prices]', e.message); return 0 })
    counts.followUps = await fromFollowUps(businessId, since, feed).catch((e) => { console.warn('[AI learning follow-ups]', e.message); return 0 })
    const total = counts.approvals + counts.prices + counts.followUps
    if (total) await log(businessId, { automation: 'email_assistant', stage: 'lessons_learned', outcome: 'success', summary: `Learned from ${total} correction${total === 1 ? '' : 's'}`, detail: counts }).catch(() => {})
    return counts
  }

  /** Lessons for prompts, newest first: the owner's reasons first-class, inferred ones marked. */
  async function lessons(businessId, { kind = null, limit = 25 } = {}) {
    let q = db.from('ai_lessons').select('kind,service,title,before_text,after_text,why,why_source,rule,created_at').eq('business_id', businessId).eq('active', true).order('created_at', { ascending: false }).limit(limit)
    if (kind) q = q.in('kind', Array.isArray(kind) ? kind : [kind])
    const rows = await unwrap(q).catch(() => [])
    return rows.map((r) => ({ when: String(r.created_at).slice(0, 10), what: r.title, ...(r.rule ? { rule: r.rule } : {}), ...(r.why ? { why: r.why, why_from: r.why_source === 'owner' ? 'owner' : 'inferred by Radar' } : {}), was: clip(r.before_text, 220), now: clip(r.after_text, 220) }))
  }

  async function factors(businessId) {
    const rows = await unwrap(db.from('ai_lessons').select('kind,service,ratio,active').eq('business_id', businessId).eq('kind', 'quote').eq('active', true).not('ratio', 'is', null).limit(500)).catch(() => [])
    return priceFactors(rows)
  }

  return { sweep, lessons, factors }
}
