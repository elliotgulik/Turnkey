// What the owner changed in Radar's drafts and why. Every edited or rejected
// approval item with a note becomes a lesson the next draft sees, so a
// correction is made once.
const unwrap = async (q) => { const { data, error } = await q; if (error) throw error; return data }

/** Short before/after of the body text around the first difference. */
export function excerptChange(before = '', after = '') {
  const a = String(before || ''), b = String(after || '')
  if (a === b) return null
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++
  let j = 0; while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++
  const was = a.slice(Math.max(0, i - 40), a.length - j + 40).replace(/\s+/g, ' ').trim().slice(0, 220)
  const now = b.slice(Math.max(0, i - 40), b.length - j + 40).replace(/\s+/g, ' ').trim().slice(0, 220)
  return { was, now }
}

export function createCorrections({ db, limit = 12 }) {
  /** Lessons for prompts: the owner's notes on edited and rejected drafts, newest first. */
  async function lessons(businessId) {
    if (!db) return []
    const rows = await unwrap(db.from('ai_approval_items').select('id,kind,title,status,payload,edited_payload,decision_note,decided_at,created_at').eq('business_id', businessId).in('status', ['edited', 'rejected']).not('decision_note', 'is', null).order('created_at', { ascending: false }).limit(limit)).catch(() => [])
    // Lessons Radar has learned (ai_lessons): every correction with its reason, the owner's or inferred.
    const learned = await unwrap(db.from('ai_lessons').select('title,before_text,after_text,why,why_source,rule,created_at,source_ref').eq('business_id', businessId).eq('active', true).order('created_at', { ascending: false }).limit(limit * 2)).catch(() => [])
    const seen = new Set(learned.map((l) => l.source_ref))
    const fromLearned = learned.map((l) => ({ when: String(l.created_at).slice(0, 10), draft: l.title, what: 'corrected', ...(l.rule ? { rule: l.rule } : {}), ...(l.why ? { note: l.why, why_from: l.why_source === 'owner' ? 'owner' : 'inferred by Radar' } : {}), was: String(l.before_text || '').slice(0, 220), now: String(l.after_text || '').slice(0, 220) }))
    return [...fromLearned, ...rows.filter((r) => String(r.decision_note || '').trim() && !seen.has(r.id)).map((r) => {
      const change = r.status === 'edited' ? excerptChange(r.payload?.bodyText, r.edited_payload?.bodyText) : null
      return { when: (r.decided_at || r.created_at || '').slice(0, 10), draft: r.title, what: r.status === 'edited' ? 'edited' : 'rejected', note: String(r.decision_note).slice(0, 300), ...(change ? { was: change.was, now: change.now } : {}) }
    })].slice(0, limit * 2)
  }
  return { lessons }
}
