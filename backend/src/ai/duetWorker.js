// Duet's background worker. Runs inside the backend process (no browser, no
// Claude session, no in-memory queue): it claims lead events from the
// ai_lead_events outbox with leases, converts leads to jobs, starts the journey
// engine, ticks due journeys with per-business leases, heartbeats, retries with
// backoff and jitter, and parks exhausted work in a visible failed state.
//
// Wake-up is event-driven (the DB trigger POSTs to /api/ai/leads/webhook, which
// calls worker.wake()) with a short recovery poll for anything missed.
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { createLimiter, createTrace } from './concurrency.js'
import { leadFromJob, isNewLeadJob } from './leadIntake.js'

const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }
export const MAX_ATTEMPTS = 10

/** Exponential backoff with full jitter: 15 s, 30 s, 60 s ... capped at 1 h. */
export function backoffMs(attempts, rand = Math.random) {
  const base = Math.min(3600000, 15000 * 2 ** Math.max(0, attempts - 1))
  return Math.round(base * (0.5 + rand() * 0.5))
}

/** Errors that mean "credentials", where retrying blindly only churns. */
export function isAuthFailure(e) {
  return !!e && (e.status === 401 || e.status === 403 || /EMAIL_NOT_CONNECTED|SM8_AUTH|AUTH_EXPIRED|invalid_grant|reconnect/i.test(String(e.code || '') + ' ' + String(e.message || '')))
}

export function structuredLog(level, event, fields = {}) {
  const line = { at: new Date().toISOString(), level, event, ...fields }
  const out = JSON.stringify(line)
  if (level === 'error') console.error(out); else if (level === 'warn') console.warn(out); else console.log(out)
}

/**
 * @param {object} d
 * @param {object} d.db                   service-role Supabase client
 * @param {object} d.engine               createJourneyEngine()
 * @param {object} d.converter            createLeadConverter()
 * @param {Function} d.globalControls, d.settingsMap, d.log   aiRoutes helpers
 * @param {Function} [d.sendNotification]
 * @param {number} [d.pollMs=15000]        recovery poll
 * @param {number} [d.heartbeatMs=30000]
 * @param {number} [d.concurrency=3]       lead events processed at once
 */
export function createDuetWorker(d) {
  const { db, engine, converter, globalControls, settingsMap, log } = d
  const now = d.now || (() => Date.now())
  const iso = (t = now()) => new Date(t).toISOString()
  const rand = d.random || Math.random
  const pid = globalThis.process?.pid ?? 0
  const workerId = d.workerId || `${os.hostname()}:${pid}:${randomUUID().slice(0, 8)}`
  const limit = createLimiter(d.concurrency || 3)
  const stats = { claimed: 0, succeeded: 0, failed: 0, skipped: 0, journeysTicked: 0, lastClaimAt: null, lastErrorAt: null, startedAt: iso() }
  let timer = null, beatTimer = null, cycling = false, wakeRequested = false, stopped = false

  // ---------- one lead event ----------
  async function process(ev) {
    const trace = createTrace(now)
    const t0 = now()
    const fields = { event_id: ev.id, business_id: ev.business_id, origin: ev.origin, source: ev.source, attempt: ev.attempts }
    const finish = (patch) => unwrap(db.from('ai_lead_events').update({ ...patch, lease_until: null }).eq('id', ev.id).eq('lease_token', ev.lease_token).eq('state', 'running').select('id'))
    try {
      if (ev.origin !== 'live') { await finish({ state: 'skipped', skip_reason: ev.origin === 'import' ? 'historical_import' : ev.origin, completed_at: iso() }); stats.skipped++; structuredLog('info', 'lead_event.skipped', { ...fields, reason: ev.origin }); return }
      const g = await globalControls(ev.business_id)
      if (g.emergency_stop) { await finish({ state: 'skipped', skip_reason: 'emergency_stop', completed_at: iso() }); stats.skipped++; return }
      const settings = await settingsMap(ev.business_id)
      if (!settings.quote_generation?.enabled) { await finish({ state: 'skipped', skip_reason: 'quote_generation_disabled', completed_at: iso() }); stats.skipped++; return }

      // 1. the jobs row (convert a leads row; a manual CRM lead already is one)
      let jobId = ev.job_id
      if (!jobId && ev.source_table === 'leads') {
        const leadRow = await unwrap(db.from('leads').select('id,business_id,payload,created_at,acked_at,claimed_at').eq('id', ev.lead_id).maybeSingle())
        if (!leadRow) { await finish({ state: 'skipped', skip_reason: 'lead_row_missing', completed_at: iso() }); stats.skipped++; return }
        const r = await trace.span('convert', () => converter.convert({ businessId: ev.business_id, leadRow }))
        if (!r.jobId) { await finish({ state: 'skipped', skip_reason: 'lead_acked_without_job', completed_at: iso() }); stats.skipped++; return }
        jobId = r.jobId
        await unwrap(db.from('ai_lead_events').update({ job_id: jobId }).eq('id', ev.id))
      }
      const job = await unwrap(db.from('jobs').select('id,business_id,customer_id,status,details,created_at,customer:customers!jobs_customer_id_fkey(id,name,email,phone,address,suburb,notes,source)').eq('id', jobId).eq('business_id', ev.business_id).maybeSingle())
      if (!job) { await finish({ state: 'skipped', skip_reason: 'job_missing', completed_at: iso() }); stats.skipped++; return }
      if (!isNewLeadJob(job)) { await finish({ state: 'skipped', skip_reason: `job_status_${job.status}`, completed_at: iso() }); stats.skipped++; return }

      // 2. the journey: identify -> (ask for missing details) -> assess -> quote -> handoff -> send
      const lead = leadFromJob(job)
      const startedAt = now()
      const r = await trace.span('journey', () => engine.onInboundLead(ev.business_id, { ...lead, leadEventId: ev.id, leadSavedAt: ev.source_created_at, processingStartedAt: iso(startedAt) }))
      const j = r.journey
      const timings = trace.snapshot()
      await finish({ state: 'succeeded', journey_id: j?.id || null, completed_at: iso(), last_error: null })
      stats.succeeded++
      structuredLog('info', 'lead_event.succeeded', { ...fields, workflow_id: j?.id, job_id: jobId, state: j?.state, waiting_on: j?.waiting_on, ms: now() - t0, lead_saved_to_start_ms: startedAt - Date.parse(ev.source_created_at), stages: timings.stages })
    } catch (e) {
      stats.failed++; stats.lastErrorAt = iso()
      const auth = isAuthFailure(e)
      const exhausted = ev.attempts >= MAX_ATTEMPTS || e.permanent || auth
      const delay = e.retryInMs || backoffMs(ev.attempts, rand)
      const message = String(e.code ? `${e.code}: ${e.message}` : e.message).slice(0, 500)
      await finish({ state: 'failed', last_error: message, next_attempt_at: iso(now() + delay), ...(exhausted ? { attempts: MAX_ATTEMPTS } : {}) })
      structuredLog(exhausted ? 'error' : 'warn', 'lead_event.failed', { ...fields, error: message, retry_in_ms: exhausted ? null : delay, exhausted, auth_failure: auth })
      // A retry is not a failure: only giving up is logged as one.
      await log(ev.business_id, { automation: 'quote_generation', stage: exhausted ? 'lead_event_dead' : 'lead_event_retry', outcome: exhausted ? 'failed' : 'info', job_id: ev.job_id || null, summary: (exhausted ? 'Lead automation stopped: ' : 'Lead automation will retry: ') + message, detail: { eventId: ev.id, attempts: ev.attempts, authFailure: auth } }).catch(() => {})
      if ((exhausted || auth) && d.sendNotification) await d.sendNotification(db, { business_id: ev.business_id, type: 'general', title: auth ? 'Duet needs a reconnected account' : 'A lead could not be processed automatically', message, url: '/index.html?open=ai' }).catch(() => {})
    }
  }

  // ---------- due journeys (replies, nudges, acceptance polls) ----------
  async function tickJourneys() {
    const enabled = await unwrap(db.from('ai_automation_settings').select('business_id').in('automation', ['quote_generation', 'email_assistant']).eq('enabled', true).limit(500))
    for (const businessId of new Set(enabled.map((r) => r.business_id))) {
      const g = await globalControls(businessId)
      if (g.emergency_stop) continue
      const { data: due, error } = await db.rpc('claim_due_journeys', { p_business: businessId, p_limit: 20 })
      if (error) { if (!['PGRST202', '42883'].includes(error.code)) structuredLog('warn', 'journeys.claim_failed', { business_id: businessId, error: error.code || error.message }); continue }
      await Promise.all((due || []).map((j) => limit(async () => {
        try { await engine.tickOne(j); stats.journeysTicked++ } catch (e) { structuredLog('warn', 'journey.tick_failed', { workflow_id: j.id, business_id: businessId, error: e.code || e.message }) } finally {
          await db.from('ai_journeys').update({ lease_until: null, lease_token: null }).eq('id', j.id).eq('lease_token', j.lease_token)
        }
      })))
    }
  }

  // ---------- cycle ----------
  async function cycle() {
    if (cycling) { wakeRequested = true; return }
    cycling = true
    try {
      for (let rounds = 0; rounds < 20; rounds++) {
        const { data: events, error } = await db.rpc('claim_ai_lead_events', { p_limit: d.concurrency || 3 })
        if (error) { if (!['PGRST202', '42883', '42P01'].includes(error.code)) structuredLog('warn', 'lead_events.claim_failed', { error: error.code || error.message }); break }
        if (!events?.length) break
        stats.claimed += events.length; stats.lastClaimAt = iso()
        await Promise.all(events.map((ev) => limit(() => process(ev))))
      }
      await tickJourneys()
    } catch (e) { structuredLog('error', 'worker.cycle_failed', { error: e.code || e.message }) } finally {
      cycling = false
      if (wakeRequested && !stopped) { wakeRequested = false; setImmediate(() => void cycle()) }
    }
  }

  async function heartbeat() {
    try {
      await db.from('ai_worker_heartbeats').upsert({ worker_id: workerId, host: os.hostname(), pid, version: d.version || globalThis.process?.env?.RENDER_GIT_COMMIT?.slice(0, 7) || 'dev', last_beat_at: iso(), stats }, { onConflict: 'worker_id' })
    } catch (e) { structuredLog('warn', 'worker.heartbeat_failed', { error: e.code || e.message }) }
  }

  /** Event-driven entry: the webhook calls this; the next cycle starts at once. */
  function wake() { if (stopped) return false; setImmediate(() => void cycle()); return true }

  function start() {
    if (timer) return
    stopped = false
    void heartbeat(); void cycle() // recovery sweep on boot: whatever was pending or leased by a dead worker
    timer = setInterval(() => void cycle(), d.pollMs || 15000); timer.unref?.()
    beatTimer = setInterval(() => void heartbeat(), d.heartbeatMs || 30000); beatTimer.unref?.()
    structuredLog('info', 'worker.started', { worker_id: workerId, poll_ms: d.pollMs || 15000 })
  }
  function stop() { stopped = true; clearInterval(timer); clearInterval(beatTimer); timer = beatTimer = null }

  return { start, stop, wake, cycle, process, tickJourneys, heartbeat, workerId, stats }
}
