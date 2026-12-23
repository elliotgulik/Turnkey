// Gear the business owns a limited number of sets of. Two jobs that both need the same set cannot run
// at the same time, even on different crews (Elliot, 24 Dec 2026: one set of window cleaning equipment,
// so exterior windows cannot be on two jobs at once).
//
// The list lives in pricing_config.schedulingRules.sharedEquipment so it can change without a deploy:
//   [{ key, label, sets, services: [service keys], match: 'regex source for ServiceM8 line names' }]
// What another booked job needs is read from ServiceM8: its line items, or its description when it has none.

export const DEFAULT_SHARED_EQUIPMENT = Object.freeze([
  Object.freeze({ key: 'window_kit', label: 'window cleaning equipment', sets: 1, services: Object.freeze(['windows']), match: 'window' }),
])

const INSIDE_ONLY = /\b(interior|inside|internal)\b/i
const OUTSIDE = /\b(exterior|outside|external|out)\b/i

/** The configured list, or the default when none is saved. */
export function equipmentRules(rules) {
  const list = Array.isArray(rules?.sharedEquipment) ? rules.sharedEquipment : DEFAULT_SHARED_EQUIPMENT
  return list.filter((k) => k && k.key && Number(k.sets) >= 1)
}

/** Which kits a job needs, from its service keys and/or the wording of its lines. Inside-only window lines need none. */
export function kitsFor({ services = [], texts = [] } = {}, kits = DEFAULT_SHARED_EQUIPMENT) {
  const out = []
  for (const k of kits) {
    const byService = (services || []).some((s) => (k.services || []).includes(String(s)))
    let re = null
    try { re = k.match ? new RegExp(k.match, 'i') : null } catch { re = null }
    const byText = re ? (texts || []).some((t) => { const s = String(t || ''); return re.test(s) && !(INSIDE_ONLY.test(s) && !OUTSIDE.test(s)) }) : false
    if (byService || byText) out.push(k.key)
  }
  return out
}

const enc = encodeURIComponent
const live = (r) => String(r?.active ?? '1') !== '0'

/**
 * @param {{readList:(businessId:string, path:string)=>Promise<object[]>}} deps
 */
export function createEquipmentCheck({ readList }) {
  /** Kits one ServiceM8 job needs: from its line items, else its description. */
  async function needsOfJob(businessId, jobUuid, kits, cache = new Map()) {
    if (cache.has(jobUuid)) return cache.get(jobUuid)
    const [jobs, lines] = await Promise.all([
      readList(businessId, `/job.json?$filter=${enc(`uuid eq '${jobUuid}'`)}`),
      readList(businessId, `/jobmaterial.json?$filter=${enc(`job_uuid eq '${jobUuid}'`)}`),
    ])
    const job = (jobs || []).find(live) || null
    const names = (lines || []).filter(live).map((l) => l.name).filter(Boolean)
    const r = { needs: kitsFor({ texts: names.length ? names : [job?.job_description] }, kits), jobNumber: job?.generated_job_id || null }
    cache.set(jobUuid, r)
    return r
  }

  /**
   * Is a kit this job needs already out on another job in that window?
   * Times are ServiceM8 wall clock "YYYY-MM-DD HH:MM:SS". Throws if ServiceM8 cannot be read:
   * an unreadable calendar is not an empty one.
   * @returns {Promise<null|{key:string,label:string,jobNumbers:string[]}>}
   */
  async function clash(businessId, { jobUuid = null, needs, startWall, endWall, kits = DEFAULT_SHARED_EQUIPMENT, activities = null, cache = new Map() }) {
    if (!needs?.length) return null
    const day = String(startWall).slice(0, 10)
    const acts = activities || (await readList(businessId, `/jobactivity.json?$filter=${enc(`activity_was_scheduled eq 1 and start_date ge '${day} 00:00:00' and start_date le '${day} 23:59:59'`)}`)) || []
    const others = [...new Set(acts.filter((a) => live(a) && a.job_uuid && a.job_uuid !== jobUuid && String(a.start_date) < endWall && startWall < String(a.end_date)).map((a) => a.job_uuid))]
    if (!others.length) return null
    const theirs = await Promise.all(others.map((u) => needsOfJob(businessId, u, kits, cache)))
    for (const key of needs) {
      const kit = kits.find((k) => k.key === key)
      const using = theirs.filter((t) => t.needs.includes(key))
      if (kit && using.length >= Number(kit.sets)) return { key, label: kit.label || key, jobNumbers: using.map((t) => t.jobNumber).filter(Boolean) }
    }
    return null
  }

  return { needsOfJob, clash }
}
