// Bounded concurrency, per-provider rate limits and request accounting for
// the property lookups. Pure utilities; nothing here knows about providers.

/** Run at most `n` tasks at once. `limit(fn)` returns a promise of fn(). */
export function createLimiter(n = 4) {
  let active = 0
  const queue = []
  const next = () => { if (active >= n || !queue.length) return; active++; const { fn, resolve, reject } = queue.shift(); Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next() }) }
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next() })
}

/**
 * Per-provider pacing: at most `perSecond` request starts a second, and at most
 * `concurrent` in flight. Providers such as Nominatim (1/s) and Overpass are
 * shared public services, so the limits are conservative.
 */
export function createRateLimiter({ perSecond = 2, concurrent = 2, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const limit = createLimiter(concurrent)
  const minGap = 1000 / perSecond
  let last = -Infinity
  return (fn) => limit(async () => {
    const wait = last + minGap - now()
    if (wait > 0) await sleep(wait)
    last = Math.max(now(), last + minGap)
    return fn()
  })
}

/**
 * Wraps a fetch so every external request is counted by host and timed. The
 * workflow reports these counts; tests assert on them.
 */
export function createTracedFetch(fetchImpl, trace, { limiters = {} } = {}) {
  // `trace` may be a trace object or a getter (e.g. AsyncLocalStorage.getStore) so one
  // wrapped fetch can attribute requests to whichever workflow run is executing.
  const current = () => (typeof trace === 'function' ? trace() : trace)
  return async (url, opts) => {
    const host = (() => { try { return new URL(String(url)).host } catch { return 'unknown' } })()
    const run = async () => {
      const t0 = Date.now()
      try { return await fetchImpl(url, opts) } finally { current()?.request(host, Date.now() - t0) }
    }
    const limiter = limiters[host] || null
    return limiter ? limiter(run) : run()
  }
}

/** Collects stage timings and request counts for one workflow run. */
export function createTrace(now = () => Date.now()) {
  const stages = {}
  const requests = {}
  let open = null, last = null
  return {
    start(stage) { if (open) this.end(); last = stage; open = { stage, t0: now() } },
    end(extra = {}) { if (!open) return; const s = stages[open.stage] || (stages[open.stage] = { ms: 0, runs: 0 }); s.ms += now() - open.t0; s.runs++; Object.assign(s, extra); open = null },
    async span(stage, fn) { this.start(stage); try { return await fn() } finally { this.end() } },
    current() { return open?.stage || null },
    last() { return last },
    request(host, ms) { const r = requests[host] || (requests[host] = { count: 0, ms: 0 }); r.count++; r.ms += ms; if (open) { const s = stages[open.stage] || (stages[open.stage] = { ms: 0, runs: 0 }); s.requests = (s.requests || 0) + 1 } },
    snapshot() { return { stages: structuredClone(stages), requests: structuredClone(requests), totalRequests: Object.values(requests).reduce((t, r) => t + r.count, 0) } },
  }
}
