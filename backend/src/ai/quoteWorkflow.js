// One business-scoped orchestration: lead/job id in, quoted-and-transferred
// job out. Claude (or the workspace) starts a run and polls its status rather
// than driving screens.
//
// Stages, each a checkpoint in ai_quote_runs.checkpoints so a retry resumes
// where it stopped and never creates a second quote, job or client:
//   load      job + customer, business settings, customer history, saved assessment (independent reads together)
//   assess    reuse a suitable saved assessment, else measure (concurrent providers, see propertyAssessment.js);
//             stops with status needs_input when storeys or a quantity cannot be established without a person
//   price     pricing-engine / cost-engine through deps.quote.build, always from the current pricing_config
//   save      the TurnKey quote + immutable version through quoteRecord.createQuote (existing persistence)
//   transfer  TurnKey's ServiceM8 handoff queue (contacts, billing lines, PDF lanes already live there)
//   verify    poll the handoff, then read the ServiceM8 job back: status, total to the cent, line count
//
// result flags are kept apart on purpose: quoteSaved, transferQueued,
// transferVerified, customerMessageSent (this workflow never sends to the
// customer). Queued is never reported as done.
import { AsyncLocalStorage } from 'node:async_hooks'
import { createTrace } from './concurrency.js'
import { propertyKey } from './propertyCache.js'
import { quantityFor, applyAnswers, estimateUnknowns } from './propertyAssessment.js'
import { leadFromJob } from './leadIntake.js'
import { SERVICES } from './serviceTaxonomy.js'
import { parseStreetOnly } from './linz.js'

export const runContext = new AsyncLocalStorage()
const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }
const LABEL = Object.fromEntries(Object.entries(SERVICES || {}).map(([k, v]) => [k, v.label || k]))
const STAGES = ['load', 'assess', 'price', 'save', 'transfer', 'verify']

/**
 * @param {object} d
 * @param {object} d.db        service-role Supabase client
 * @param {object} d.assess    createAssessor()
 * @param {object} d.cache     createPropertyCache()
 * @param {object} d.quote     { build } (journeyDeps.quote)
 * @param {object} d.records   { createQuote }
 * @param {object} d.handoff   createHandoffSync()
 * @param {Function} [d.readList] salesPlatform.readList(businessId, path) for the ServiceM8 read-back
 * @param {Function} [d.settingsMap]
 */
export function createQuoteWorkflow(d) {
  const { db, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = d
  const pollMs = d.pollMs ?? 2000, pollMaxMs = d.pollMaxMs ?? 90000
  const iso = () => new Date(now()).toISOString()
  const live = new Map() // runId -> promise, so one process never executes a run twice at once

  // ---------- persistence of the run row ----------
  async function loadRun(businessId, runId) { return unwrap(db.from('ai_quote_runs').select('*').eq('business_id', businessId).eq('id', runId).maybeSingle()) }
  async function liveRun(businessId, jobId) { return (await unwrap(db.from('ai_quote_runs').select('*').eq('business_id', businessId).eq('job_id', jobId).in('status', ['running', 'needs_input', 'failed']).order('created_at', { ascending: false }).limit(1)))[0] || null }
  async function patch(run, fields) { Object.assign(run, fields, { updated_at: iso() }); await unwrap(db.from('ai_quote_runs').update({ ...fields, updated_at: run.updated_at }).eq('id', run.id).eq('business_id', run.business_id)) }
  async function checkpoint(run, stage, value, trace) { run.checkpoints = { ...run.checkpoints, [stage]: { ...value, at: iso() } }; await patch(run, { checkpoints: run.checkpoints, stage, timings: trace.snapshot() }) }

  /**
   * Start (or resume) the workflow for a job. Returns at once with the run id
   * and current state; the stages continue in the background.
   * @param {{businessId:string, jobId:string, inputs?:object, fresh?:boolean}} p
   */
  async function start(p) {
    const existing = await liveRun(p.businessId, p.jobId)
    let run
    if (existing && !p.fresh) {
      if (existing.status === 'running' && live.has(existing.id)) { if (p.wait) { await live.get(existing.id); return view(await loadRun(p.businessId, existing.id)) } return view(existing, { alreadyRunning: true }) }
      const inputs = { ...(existing.checkpoints?.inputs || {}), ...(p.inputs || {}) }
      run = existing
      await patch(run, { status: 'running', error: null, needs: null, attempts: (run.attempts || 1) + 1, checkpoints: { ...run.checkpoints, inputs } })
    } else {
      if (existing) await patch(existing, { status: 'failed', error: existing.error || 'superseded by a fresh run' })
      run = await unwrap(db.from('ai_quote_runs').insert({ business_id: p.businessId, job_id: p.jobId, status: 'running', stage: 'load', checkpoints: { inputs: p.inputs || {} }, result: { quoteSaved: false, transferQueued: false, transferVerified: false, customerMessageSent: false } }).select('*').single())
    }
    const promise = execute(run).catch(() => {}).finally(() => live.delete(run.id))
    live.set(run.id, promise)
    if (p.wait) await promise
    return view(run)
  }

  /** Supply what a needs_input run asked for (e.g. storeys from the assessment pass) and continue. */
  async function resume(p) {
    const run = await loadRun(p.businessId, p.runId)
    if (!run) throw Object.assign(new Error('Run not found'), { status: 404 })
    if (run.status === 'running' && live.has(run.id)) { if (p.wait) { await live.get(run.id); return view(await loadRun(p.businessId, run.id)) } return view(run, { alreadyRunning: true }) }
    const inputs = { ...(run.checkpoints?.inputs || {}), ...(p.inputs || {}) }
    await patch(run, { status: 'running', error: null, needs: null, attempts: (run.attempts || 1) + 1, checkpoints: { ...run.checkpoints, inputs } })
    const promise = execute(run).catch(() => {}).finally(() => live.delete(run.id))
    live.set(run.id, promise)
    if (p.wait) await promise
    return view(run)
  }

  async function status(p) { const run = await loadRun(p.businessId, p.runId); if (!run) throw Object.assign(new Error('Run not found'), { status: 404 }); return view(run) }

  function view(run, extra = {}) {
    const c = run.checkpoints || {}
    return {
      runId: run.id, jobId: run.job_id, status: run.status, stage: run.stage, attempts: run.attempts,
      completed: STAGES.filter((s) => c[s]), needs: run.needs || null, error: run.error || null,
      result: run.result, timings: run.timings, quote: c.save ? { quoteId: c.save.quoteId, publicUrl: c.save.publicUrl, totalInclGst: c.price?.customerTotalInclGst } : null,
      assessment: c.assess ? { reused: !!c.assess.reused, source: c.assess.measurementSource, storeys: c.assess.attributes?.storeys?.value ?? null, perimeterM: c.assess.attributes?.perimeter_m?.value ?? null, footprintM2: c.assess.attributes?.footprint_m2?.value ?? null, propertyKey: c.assess.propertyKey } : null,
      transfer: c.transfer ? { key: c.transfer.key, state: c.verify?.state || 'queued', url: c.verify?.url || null, verified: !!c.verify?.verified, checks: c.verify?.checks || null } : null,
      ...extra,
    }
  }

  // ---------- the stages ----------
  async function execute(run) {
    const trace = createTrace(now)
    // Timings from earlier attempts are kept; this attempt adds to them per stage.
    const prior = run.timings || {}
    return runContext.run(trace, async () => {
      try {
        const c = () => run.checkpoints || {}
        const inputs = () => c().inputs || {}
        const businessId = run.business_id

        // ----- load: independent reads together -----
        let ctx = c().load
        if (!ctx) {
          ctx = await trace.span('load', async () => {
            const [job, biz] = await Promise.all([
              unwrap(db.from('jobs').select('id,business_id,customer_id,status,quote_id,details,created_at,customer:customers!jobs_customer_id_fkey(id,name,email,phone,address,suburb,notes,source)').eq('business_id', businessId).eq('id', run.job_id).maybeSingle()),
              unwrap(db.from('businesses').select('pricing_config,home_lat,home_lng').eq('id', businessId).maybeSingle()),
            ])
            if (!job) throw Object.assign(new Error('Job not found'), { permanent: true })
            const lead = leadFromJob(job)
            const requested = inputs().services?.length ? inputs().services : lead.requested
            const key = propertyKey({ address: lead.address })
            const [history, settings] = await Promise.all([
              lead.customerId ? unwrap(db.from('jobs').select('id,status,created_at,details->total,details->services').eq('business_id', businessId).eq('customer_id', lead.customerId).neq('id', job.id).order('created_at', { ascending: false }).limit(10)) : [],
              d.settingsMap ? d.settingsMap(businessId).catch(() => ({})) : {},
            ])
            const d0 = job.details || {}
            const hint = d0.mapCenter?.lat != null ? { lat: d0.mapCenter.lat, lng: d0.mapCenter.lng } : d0.gps?.lat != null ? { lat: d0.gps.lat, lng: d0.gps.lng } : null
            return { lead, requested, propertyKey: key, hint, history: (history || []).map((h) => ({ id: h.id, status: h.status, createdAt: h.created_at, total: h.total ?? null })), gstRegistered: biz?.pricing_config?.costInputs?.gstRegistered !== false, settingsLoaded: !!settings, existingQuoteId: job.quote_id || null, alreadyQuotedByDuet: d0.source === 'duet_ai' && !!job.quote_id, jobStatus: job.status }
          })
          if (!ctx.requested.length) throw Object.assign(new Error('The lead names no service Duet can quote'), { permanent: true })
          await checkpoint(run, 'load', ctx, trace)
        }

        // ----- assess: reuse or measure -----
        const askForAddress = async (why) => {
          const first = String(ctx.lead.name || '').trim().split(/\s+/)[0] || 'there'
          const customerMessage = `Hi ${first}, Elliot from Nova Exterior here. Thanks for your enquiry! To price it properly I just need the full street address of the property (number, street and suburb). Reply here and I'll have the quote across to you shortly. Cheers, Elliot`
          await patch(run, { status: 'needs_input', stage: 'assess', checkpoints: run.checkpoints, timings: trace.snapshot(), needs: { items: [{ attribute: 'address', why, ask: 'customer', question: 'What is the full street address of the property?' }], customerMessage, resumeWith: { example: { address: '12 Example Street, Suburb, Auckland' } } } })
        }
        if (inputs().address) ctx.lead.address = String(inputs().address)
        if (!c().assess && !/\d/.test(String(ctx.lead.address || '')) && !parseStreetOnly(ctx.lead.address)) { await askForAddress(ctx.lead.address ? 'Address has no street number' : 'No address given'); return }

        let a = c().assess
        if (!a || needsRework(a, inputs())) {
          a = await trace.span('assess', async () => {
            const answers = { ...answersFrom(ctx.lead), ...inputs() }
            let partial = c().assess_partial
            // A resumed run with the missing answer applies it to the saved partial assessment: no second measurement pass.
            if (answers.address && String(answers.address) !== String(ctx.lead.address)) { ctx.lead.address = String(answers.address); ctx.propertyKey = propertyKey({ address: ctx.lead.address }); partial = null }
            if (partial && (answers.storeys != null || answers.perimeter_m != null || answers.footprint_m2 != null)) {
              const attributes = applyAnswers({ ...partial.attributes }, answers)
              const quantities = Object.fromEntries(ctx.requested.map((svc) => [svc, quantityFor(svc, attributes, answers)]))
              const unknowns = Object.values(quantities).filter((q) => q.status === 'unknown' && q.ask)
              if (unknowns.length) return { ...partial, attributes, quantities, unknowns: unknowns.map((q) => ({ attribute: q.attribute, why: q.why, ask: q.ask, question: q.question, service: q.service, views: partial.views })) }
              const traced = answers.measurement_source === 'google_earth_trace'
              const source = partial.evidence?.outlineSource || (traced ? 'google_earth_trace' : 'customer')
              const verified = answers.storeys_source === 'visual_check' || traced ? { at: iso(), by: answers.verified_by || null } : null
              const saved = await d.cache.save({ businessId, key: ctx.propertyKey, address: ctx.lead.address, assessment: { ...partial, attributes, quantities }, measurementSource: source, imageryDate: partial.evidence?.captureDate || null, evidenceHash: partial.evidence?.hash || 'none', confidence: confidenceOf(quantities), scope: ctx.requested, verified }).catch(() => null)
              return { ...partial, attributes, quantities, unknowns: [], reused: false, measurementSource: source, cacheId: saved?.id || null }
            }
            const reuse = await d.cache.findReusable({ businessId, key: ctx.propertyKey, requested: ctx.requested })
            if (reuse.hit && !inputs().remeasure) {
              const row = reuse.row
              return { reused: true, cacheId: row.id, propertyKey: ctx.propertyKey, measurementSource: row.measurement_source, imageryDate: row.imagery_date, verifiedAt: row.verified_at, attributes: row.attributes, quantities: row.quantities, lat: row.lat, lng: row.lng, unknowns: [], sources: row.sources, assessmentId: row.measurement_id }
            }
            const r = await d.assess.run({ businessId, customerId: ctx.lead.customerId, address: ctx.lead.address, requested: ctx.requested, customerAnswers: answers, photos: [], hint: ctx.hint })
            const out = { reused: false, reuseMiss: reuse.reason, propertyKey: ctx.propertyKey, measurementSource: r.evidence?.outlineSource || (r.attributes?.perimeter_m ? 'customer' : 'none'), imageryDate: r.evidence?.captureDate || null, attributes: r.attributes, quantities: r.quantities, lat: r.lat, lng: r.lng, unknowns: r.unknowns || [], sources: r.sources, propertyMatch: r.propertyMatch, assessmentId: r.assessmentId || null, evidence: r.evidence || null, providersTried: r.providersTried || [], views: (r.unknowns || []).find((u) => u.views)?.views || null }
            if (r.propertyMatch?.ambiguous) out.unknowns = [{ attribute: 'property', why: r.propertyMatch.reason, ask: 'question', question: 'Which property is this? ' + (r.propertyMatch.candidates || []).join(' / ') }]
            else if (!out.unknowns.some((u) => u.ask)) {
              const saved = await d.cache.save({ businessId, key: ctx.propertyKey, address: ctx.lead.address, assessment: r, measurementSource: out.measurementSource, imageryDate: out.imageryDate, evidenceHash: r.evidence?.hash || 'none', confidence: confidenceOf(r.quantities), scope: ctx.requested, verified: answers.storeys_source === 'visual_check' ? { at: iso(), by: answers.verified_by || null } : null }).catch(() => null)
              out.cacheId = saved?.id || null
            }
            return out
          })
          let blocking = (a.unknowns || []).filter((u) => u.ask)
          // Business rule (Elliot, 13 Dec 2026): a missing or unusable address is never guessed around.
          // Ask the customer for it and quote once they answer. Other unknowns also need
          // confirmation unless the caller explicitly requests a labelled rough estimate.
          const noAddress = blocking.find((u) => u.attribute === 'property')
          if (noAddress) { run.checkpoints = { ...run.checkpoints, assess_partial: a }; await askForAddress(noAddress.why || 'Address could not be found'); return }
          if (blocking.length && inputs().estimate === true) {
            // Business rule (13 Dec 2026): when unsure, make a labelled best guess and let the quote say so.
            const est = estimateUnknowns(a.attributes || {}, ctx.requested, { notes: ctx.lead.notes })
            const quantities = Object.fromEntries(ctx.requested.map((svc) => [svc, quantityFor(svc, est.attributes, { ...answersFrom(ctx.lead), ...inputs() })]))
            const still = Object.values(quantities).filter((q) => q.status === 'unknown' && q.ask).map((q) => q.attribute)
            if (!still.length) {
              const why = blocking.map((u) => u.why).filter(Boolean)
              a = { ...a, attributes: est.attributes, quantities, unknowns: [], estimated: true, assumptions: [...new Set([...est.assumptions, ...why])], cacheId: null }
              blocking = []
            }
          }
          if (blocking.length) {
            run.checkpoints = { ...run.checkpoints, assess_partial: a }
            await patch(run, { status: 'needs_input', stage: 'assess', checkpoints: run.checkpoints, timings: trace.snapshot(), needs: { items: blocking.map((u) => ({ attribute: u.attribute, why: u.why, ask: u.ask, question: u.question, service: u.service || null })), assessmentPass: a.views || blocking.find((u) => u.views)?.views || null, resumeWith: { example: { storeys: 2, storeys_source: 'visual_check' } } } })
            return
          }
          await checkpoint(run, 'assess', a, trace)
          a = run.checkpoints.assess
        }

        // ----- price: engines, current settings, never cached -----
        let q = c().price
        if (!q || q.assessmentAt !== a.at) {
          q = await trace.span('price', async () => {
            const lines = ctx.requested.map((s) => ({ service: s, quantity: a.quantities?.[s]?.quantity ?? null, unit: a.quantities?.[s]?.unit, sides:a.quantities?.[s]?.sides, status: a.quantities?.[s]?.status, uncertaintyPct: a.quantities?.[s]?.uncertaintyPct }))
            const built = await d.quote.build({ businessId, customerId: ctx.lead.customerId, lines, storeys: a.attributes?.storeys?.value ?? 1, access: a.attributes?.access?.value || 'standard', roofComplexity: a.attributes?.roof_complexity?.value, lat: a.lat, lng: a.lng })
            if (!built.ok) throw Object.assign(new Error(built.reason || 'Quote could not be produced'), { permanent: true })
            return { ...built, pricedAt: iso(), assessmentAt: a.at, pricingBasis: 'businesses.pricing_config at pricedAt via pricing-engine.js / cost-engine.js' }
          })
          await checkpoint(run, 'price', q, trace)
        }

        // ----- save: existing persistence, once -----
        let saved = c().save
        if (!saved) {
          saved = await trace.span('save', async () => {
            if (ctx.alreadyQuotedByDuet && !inputs().requote) {
              // Duplicate protection across runs: the job already carries a Duet quote.
              return { jobId: run.job_id, quoteId: ctx.existingQuoteId, reusedExisting: true, publicUrl: null }
            }
            const estimateNote = a.estimated ? `ROUGH ESTIMATE: ${a.assumptions.join('; ')}. Final price to be confirmed on the day before work starts.` : null
            const facts = { name: ctx.lead.name, property_address: ctx.lead.address, storeys: a.attributes?.storeys?.value, special_instructions: [estimateNote, ctx.lead.notes].filter(Boolean).join('\n') }
            if (estimateNote) q = { ...q, assumptions: [...new Set([...(q.assumptions || []), estimateNote])], estimated: true }
            const rec = await d.records.createQuote({ businessId, journeyId: null, customerId: ctx.lead.customerId, quote: q, facts, assessment: { id: a.assessmentId, attributes: a.attributes }, existingJobId: run.job_id })
            return rec
          })
          run.result = { ...run.result, quoteSaved: true }
          await checkpoint(run, 'save', saved, trace)
          await patch(run, { result: run.result })
        }

        // ----- transfer: TurnKey's ServiceM8 handoff queue -----
        let tr = c().transfer
        if (!tr) {
          tr = await trace.span('transfer', () => d.handoff.queue({ businessId, jobId: saved.jobId, mode: 'quote' }))
          if (!tr.queued) {
            if (tr.reason === 'servicem8_not_connected') {
              await checkpoint(run, 'transfer', { queued: false, reason: tr.reason }, trace)
              await patch(run, { status: 'succeeded', stage: 'done', result: { ...run.result, transferQueued: false, transferSkipped: tr.reason } })
              return
            }
            throw Object.assign(new Error(`ServiceM8 transfer not queued: ${tr.reason}`), { permanent: !tr.retry })
          }
          run.result = { ...run.result, transferQueued: true }
          await checkpoint(run, 'transfer', { queued: true, key: tr.key }, trace)
          await patch(run, { result: run.result })
        }

        // ----- verify: the worker's outcome, then the ServiceM8 job read back -----
        if (!c().verify?.verified) {
          const v = await trace.span('verify', async () => {
            const deadline = now() + pollMaxMs
            let s = await d.handoff.status({ businessId, key: tr.key })
            while (!s.done && !s.failed && now() < deadline) { await sleep(pollMs); s = await d.handoff.status({ businessId, key: tr.key }) }
            if (s.failed) throw Object.assign(new Error(`ServiceM8 transfer failed: ${s.message || 'see Connections'}`), { permanent: false })
            if (!s.done) return { state: s.state, verified: false, url: s.url, checks: null, note: `still ${s.state} after ${Math.round(pollMaxMs / 1000)}s; call status again later` }
            const checks = await readBack(businessId, s.url, q, ctx.requested.length)
            return { state: 'succeeded', verified: checks.ok, url: s.url, checks }
          })
          await checkpoint(run, 'verify', v, trace)
          if (!v.verified && v.state !== 'succeeded') { await patch(run, { status: 'running', stage: 'verify' }); scheduleRecheck(run); return }
          if (!v.verified) throw Object.assign(new Error(`ServiceM8 read-back mismatch: ${v.checks?.problems?.join('; ')}`), { permanent: false })
          run.result = { ...run.result, transferVerified: true }
        }
        await patch(run, { status: 'succeeded', stage: 'done', result: run.result, timings: mergeTimings(prior, trace.snapshot()) })
      } catch (e) {
        const stage = trace.current() || trace.last() || run.stage
        trace.end()
        await patch(run, { status: 'failed', stage, error: e.message, timings: mergeTimings(prior, trace.snapshot()) }).catch(() => {})
        throw e
      }
    })
  }

  // A transfer still running when the poll window closes is re-checked later in the background.
  function scheduleRecheck(run) {
    const t = setTimeout(() => { if (!live.has(run.id)) { const p = execute(run).catch(() => {}).finally(() => live.delete(run.id)); live.set(run.id, p) } }, Math.max(pollMs * 5, 10000))
    if (typeof t?.unref === 'function') t.unref()
  }

  /** Read the ServiceM8 job back and compare it with what was saved: identity, status, amount, lines. */
  async function readBack(businessId, url, q, lineCount) {
    const uuid = /OpenJob\/([0-9a-f-]{36})/i.exec(String(url || ''))?.[1] || null
    if (!uuid) return { ok: false, problems: ['no ServiceM8 job reference in the handoff result'] }
    if (!d.readList) return { ok: true, limited: true, problems: [], note: 'worker reported success; no read-back client available' }
    const [jobs, materials] = await Promise.all([
      d.readList(businessId, `/job.json?$filter=${encodeURIComponent(`uuid eq '${uuid}'`)}`),
      d.readList(businessId, `/jobmaterial.json?$filter=${encodeURIComponent(`job_uuid eq '${uuid}' and active eq 1`)}`),
    ])
    const job = (jobs || [])[0]
    const problems = []
    if (!job) problems.push('job not readable')
    else {
      if (String(job.status) !== 'Quote') problems.push(`status ${job.status}, expected Quote`)
      const total = Number(job.total_invoice_amount)
      if (Number.isFinite(total) && Math.abs(total - Number(q.customerTotalInclGst)) > 0.05) problems.push(`total ${total} != ${q.customerTotalInclGst}`)
    }
    if ((materials || []).length !== lineCount) problems.push(`${(materials || []).length} billing lines, expected ${lineCount}`)
    return { ok: !problems.length, problems, jobUuid: uuid, status: job?.status || null, total: job ? Number(job.total_invoice_amount) : null, lines: (materials || []).length }
  }

  return { start, resume, status, view, STAGES }
}

// ---------- helpers ----------
function answersFrom(lead) {
  const out = {}
  const n = String(lead.notes || '')
  const m = /\b(single|one|two|double|three|split)[ -]?(storey|story|level)/i.exec(n)
  if (m) out.storeys_hint = m[0]
  return out
}
function needsRework(a, inputs) { return !!inputs.remeasure && !a.remeasured }
function confidenceOf(quantities) {
  const pcts = Object.values(quantities || {}).map((q) => q.uncertaintyPct).filter((x) => Number.isFinite(x))
  if (!pcts.length) return null
  return Math.max(0, Math.min(1, 1 - Math.max(...pcts) / 100))
}
function mergeTimings(prior, cur) {
  const stages = { ...(prior.stages || {}) }
  for (const [k, v] of Object.entries(cur.stages || {})) stages[k] = { ms: (stages[k]?.ms || 0) + v.ms, runs: (stages[k]?.runs || 0) + v.runs, requests: (stages[k]?.requests || 0) + (v.requests || 0) }
  const requests = { ...(prior.requests || {}) }
  for (const [k, v] of Object.entries(cur.requests || {})) requests[k] = { count: (requests[k]?.count || 0) + v.count, ms: (requests[k]?.ms || 0) + v.ms }
  return { stages, requests, totalRequests: Object.values(requests).reduce((t, r) => t + r.count, 0) }
}
export { LABEL as SERVICE_LABEL }
