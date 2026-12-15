// Duet's bridge to TurnKey's existing ServiceM8 transfer. It never talks to
// ServiceM8 itself: it asks the sales platform's business-scoped handoff
// service (the code behind POST /api/sales/servicem8/handoff) to queue the
// transfer, and reads the same status the staff "Send quote" button polls.
// Queueing is acceptance only; `status` says when every step has finished.

/**
 * @param {{ sm8?: { queueHandoff?: Function, handoffStatus?: Function, connection?: Function } }} deps
 */
export function createHandoffSync({ sm8 } = {}) {
  const available = !!(sm8 && typeof sm8.queueHandoff === 'function' && typeof sm8.handoffStatus === 'function')

  /**
   * Queue a transfer for a saved TurnKey job. Never throws: the journey keeps
   * going (the customer still gets their quote) and records why ServiceM8 was
   * skipped. `retry` says whether a later attempt could succeed.
   * @param {{ businessId: string, jobId: string, mode: 'quote'|'approved' }} p
   * @returns {Promise<{ queued: boolean, key?: string, reason?: string, status?: number, retry?: boolean }>}
   */
  async function queue({ businessId, jobId, mode }) {
    if (!available) return { queued: false, reason: 'servicem8_unavailable', retry: false }
    if (!businessId || !jobId || !['quote', 'approved'].includes(mode)) return { queued: false, reason: 'invalid_request', retry: false }
    if (typeof sm8.connection === 'function') {
      const c = await sm8.connection(businessId).catch(() => null)
      if (!c) return { queued: false, reason: 'servicem8_not_connected', retry: false }
    }
    try {
      const r = await sm8.queueHandoff(businessId, { jobId, mode })
      return { queued: true, key: r.handoffKey }
    } catch (e) {
      // 409s are state problems (connection health, snapshot out of date, quote
      // not yet versioned) that a later tick may clear; 400/404 never will.
      const status = Number(e?.status) || 500
      return { queued: false, reason: e?.publicMessage || e?.message || 'handoff_failed', status, retry: status >= 409 }
    }
  }

  /**
   * Read a queued transfer's state. `done` is true only when the worker has
   * finished every step (company, contacts, billing lines, PDF attachment).
   * @param {{ businessId: string, key: string }} p
   * @returns {Promise<{ state: string, done: boolean, failed: boolean, url: string|null, message: string|null }>}
   */
  async function status({ businessId, key }) {
    if (!available || !key) return { state: 'unknown', done: false, failed: false, url: null, message: null }
    try {
      const s = await sm8.handoffStatus(businessId, key)
      return { state: s.state, done: s.state === 'succeeded', failed: s.state === 'failed', url: s.url || null, message: s.message || null }
    } catch (e) {
      const st = Number(e?.status) || 500
      return { state: st === 404 ? 'missing' : 'unknown', done: false, failed: false, url: null, message: e?.publicMessage || e?.message || null }
    }
  }

  return { queue, status, available }
}

// A single customer record is all TurnKey stores. When the enquiry reads like
// someone acting for a different bill payer or site contact, flag the job for
// a human to add that contact in ServiceM8 rather than pretending it was done.
const OTHER_PARTY = /\b(property manager|landlord|tenant|on behalf of|body corporate|real estate|rental agent|letting agent|invoice (?:to|the|my)|bill(?:ing)? (?:to|contact|goes)|site contact|the owner is|owner's|for my (?:mother|father|mum|dad|parents|client|boss))\b/i

export function contactReviewReason(texts) {
  for (const t of (Array.isArray(texts) ? texts : [texts])) {
    const m = typeof t === 'string' ? t.match(OTHER_PARTY) : null
    if (m) return m[0].toLowerCase()
  }
  return null
}
