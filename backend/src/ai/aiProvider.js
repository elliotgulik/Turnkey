// The one place paid inference is allowed to happen. Everything routine in
// Duet (validation, measurement, pricing, duration, availability, templates,
// ServiceM8 transfer, booking) is deterministic code and never comes here.
//
// Mode is explicit configuration, read once at startup:
//   DUET_AI_PROVIDER=none       (default) no paid calls, ever; every capability
//                               answers AI_DISABLED, which callers treat as a
//                               permanent "use the deterministic path" signal
//   DUET_AI_PROVIDER=anthropic  Claude for unusual emails and imagery reads;
//                               needs ANTHROPIC_API_KEY, else falls back to none
// Even in anthropic mode, customer messages come from templates unless
// DUET_AI_COMPOSE=llm is also set. Paid calls are counted, capped per day
// (DUET_AI_MAX_CALLS_PER_DAY, default 200) and reported by usage().

export const CAPABILITIES = Object.freeze(['triage', 'compose', 'imagery'])

export function resolveAiMode(env = process.env) {
  const asked = String(env.DUET_AI_PROVIDER || 'none').trim().toLowerCase()
  if (asked === 'anthropic') {
    if (env.ANTHROPIC_API_KEY) return { mode: 'anthropic', reason: 'DUET_AI_PROVIDER=anthropic with ANTHROPIC_API_KEY', compose: env.DUET_AI_COMPOSE === 'llm' ? 'llm' : 'templates' }
    return { mode: 'none', reason: 'DUET_AI_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set; running without paid AI', compose: 'templates' }
  }
  if (!['none', 'off', ''].includes(asked)) return { mode: 'none', reason: `Unknown DUET_AI_PROVIDER "${asked}"; running without paid AI`, compose: 'templates' }
  return { mode: 'none', reason: env.ANTHROPIC_API_KEY ? 'DUET_AI_PROVIDER is not set to anthropic; the key is present but unused' : 'DUET_AI_PROVIDER=none', compose: 'templates' }
}

export function aiDisabled(capability, why = 'paid AI is off') {
  return Object.assign(new Error(`${capability}: ${why}`), { code: 'AI_DISABLED', permanent: true, status: 501 })
}

/**
 * @param {object} o
 * @param {{mode:string, compose:string}} [o.resolved]   from resolveAiMode
 * @param {object|null} o.assistant   createEmailAssistant() or null
 * @param {number} [o.maxCallsPerDay]
 * @param {Function} [o.now]
 * @param {Function} [o.onCall]   async ({capability, model, usage}) => void, for spend logging
 */
export function createAiProvider({ resolved = resolveAiMode(), assistant = null, maxCallsPerDay = Number(process.env.DUET_AI_MAX_CALLS_PER_DAY) || 200, now = () => Date.now(), onCall = null } = {}) {
  const mode = assistant ? resolved.mode : 'none'
  const counters = { day: null, calls: 0, byCapability: {}, refused: 0, lastCallAt: null, lastError: null }
  const dayOf = () => new Date(now()).toISOString().slice(0, 10)
  const roll = () => { const d = dayOf(); if (counters.day !== d) { counters.day = d; counters.calls = 0; counters.byCapability = {}; counters.refused = 0 } }
  const configured = (capability) => mode === 'anthropic' && (capability !== 'compose' || resolved.compose === 'llm')
  // At the daily limit the paid AI counts as off, so every caller takes its fixed-wording / fixed-rule path
  // (the same one used with no paid AI) instead of failing and stranding a quote or a reply (24 Dec 2026).
  const enabled = (capability) => { if (!configured(capability)) return false; roll(); return counters.calls < maxCallsPerDay }

  async function call(capability, fn) {
    roll()
    if (!configured(capability)) throw aiDisabled(capability, mode === 'none' ? resolved.reason : 'templates are used for customer messages (DUET_AI_COMPOSE is not llm)')
    if (counters.calls >= maxCallsPerDay) { counters.refused++; throw Object.assign(new Error(`Daily paid-AI call limit of ${maxCallsPerDay} reached`), { code: 'AI_LIMIT', permanent: false, retryInMs: 3600000 }) }
    counters.calls++; counters.byCapability[capability] = (counters.byCapability[capability] || 0) + 1; counters.lastCallAt = new Date(now()).toISOString()
    try {
      const r = await fn()
      if (onCall) await onCall({ capability, model: r?.model || null, usage: r?.usage || null }).catch(() => {})
      return r
    } catch (e) { counters.lastError = `${e.code || ''} ${e.message}`.trim().slice(0, 200); throw e }
  }

  return {
    mode, resolved, enabled,
    isConfigured: () => mode === 'anthropic',
    triage: (p) => call('triage', () => assistant.triage(p)),
    compose: (p) => call('compose', () => assistant.compose(p)),
    adapt: (p) => call('compose', () => assistant.adapt(p)),
    readCommand: (p) => call('triage', () => assistant.readCommand(p)),
    readQuoteChange: (p) => call('triage', () => assistant.readQuoteChange(p)),
    explainCorrection: (p) => call('triage', () => assistant.explainCorrection(p)),
    summariseExchange: (p) => call('triage', () => assistant.summariseExchange(p)),
    describeProperty: (p) => call('imagery', () => assistant.describeProperty(p)),
    describeElevation: (p) => call('imagery', () => assistant.describeElevation(p)),
    usage: () => { roll(); return { mode, compose: resolved.compose, reason: resolved.reason, maxCallsPerDay, today: counters.day, paidCallsToday: counters.calls, byCapability: { ...counters.byCapability }, refusedToday: counters.refused, lastCallAt: counters.lastCallAt, lastError: counters.lastError } },
  }
}
