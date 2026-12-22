// Changes a customer asks for on a ServiceM8 quote ("add the spider treatment and reissue it"),
// and the free days Radar may offer. Nothing here runs without the owner's approval: the plan is
// shown on the approval item, and applyQuoteChange only runs when that item is approved.
//
// Pricing follows Nova's package offer: 10% off the whole job for two services, 15% for three or
// more. Existing lines already carry the current discount, so they are grossed up to full price and
// re-discounted for the new service count; added services come from the effort-priced add-ons.

const round2 = (n) => Math.round(n * 100) / 100
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null }
export const packageDiscount = (n) => (n >= 3 ? 0.15 : n === 2 ? 0.10 : 0)
const serviceOf = (classifyLine, text) => { const c = classifyLine(text); const k = typeof c === 'string' ? c : c?.service; return k && k !== 'other' ? k : null }

/**
 * @param {object} p
 * @param {Array} p.materials        active ServiceM8 jobmaterial rows on the quote
 * @param {string[]} p.add           service keys to add
 * @param {object} p.addOns          addOnPrices() result, keyed by service
 * @param {Function} p.classifyLine
 */
export function planQuoteChange({ materials, add = [], addOns = {}, classifyLine, gstRate = 0.15 }) {
  const lines = (materials || []).filter((m) => m && !['0', 0, false].includes(m.active)).map((m) => {
    const qty = num(m.quantity) ?? 1
    const ex = num(m.price)
    const shown = num(m.displayed_amount)
    const inclFlag = !['0', 0, 'false', false].includes(m.displayed_amount_is_tax_inclusive)
    const incl = ex != null ? round2(ex * qty * (1 + gstRate)) : shown != null ? round2(inclFlag ? shown : shown * (1 + gstRate)) : null
    return { uuid: m.uuid, name: String(m.name || '').trim(), qty, incl, service: serviceOf(classifyLine, m.name) }
  })
  if (lines.some((l) => l.incl == null)) return null
  const quoted = new Set(lines.map((l) => l.service).filter(Boolean))
  const adding = [...new Set(add)].filter((k) => !quoted.has(k) && addOns[k]?.price_incl_gst > 0)
  if (!adding.length) return null
  const d0 = packageDiscount(quoted.size), d1 = packageDiscount(quoted.size + adding.length)
  const updates = []
  for (const l of lines) {
    const next = round2((l.incl / (1 - d0)) * (1 - d1))
    if (Math.abs(next - l.incl) >= 0.01) updates.push({ uuid: l.uuid, name: l.name, from: l.incl, to: next, qty: l.qty })
  }
  const adds = adding.map((k) => ({ service: k, name: addOns[k].service, fullPrice: addOns[k].price_incl_gst, priceInclGst: round2(addOns[k].price_incl_gst * (1 - d1)), estimated: !!addOns[k].estimated }))
  const totalBefore = round2(lines.reduce((t, l) => t + l.incl, 0))
  const total = round2(lines.reduce((t, l) => t + (updates.find((u) => u.uuid === l.uuid)?.to ?? l.incl), 0) + adds.reduce((t, a) => t + a.priceInclGst, 0))
  const offer = d1 ? `${Math.round(d1 * 100)}% off the whole job for ${quoted.size + adding.length} services` : 'none'
  return {
    adds, updates, totalBefore, total, discountBefore: d0, discountAfter: d1, packageOffer: offer,
    summary: `${adds.map((a) => `+ ${a.name} $${a.priceInclGst.toFixed(2)}`).join(', ')}${updates.length ? `; ${updates.length} line${updates.length > 1 ? 's' : ''} re-priced for the ${Math.round(d1 * 100)}% offer` : ''}; new total $${total.toFixed(2)} incl. GST (was $${totalBefore.toFixed(2)})`,
  }
}

/**
 * Apply an approved plan to the ServiceM8 job: re-price the existing lines, add the new ones
 * (skipping any already there, so a retry does not duplicate), and note it on the diary.
 */
export async function applyQuoteChange({ request, jobUuid, plan, gstRate = 0.15, actor = 'Radar' }) {
  const enc = (q) => encodeURIComponent(q).replace(/%24/g, '$')
  const { data: current } = await request(`/jobmaterial.json?$filter=${enc(`job_uuid eq '${jobUuid}' and active eq 1`)}`)
  const rows = Array.isArray(current) ? current : []
  const taxRateUuid = rows.find((r) => r.tax_rate_uuid)?.tax_rate_uuid || null
  const done = { updated: 0, added: 0, skipped: 0 }
  for (const u of plan.updates || []) {
    if (!rows.some((r) => r.uuid === u.uuid)) { done.skipped++; continue }
    const ex = u.to / (1 + gstRate) / (u.qty || 1)
    await request(`/jobmaterial/${u.uuid}.json`, { method: 'POST', body: { price: ex.toFixed(6), displayed_amount: u.to.toFixed(2), displayed_amount_is_tax_inclusive: '1' } })
    done.updated++
  }
  for (const a of plan.adds || []) {
    if (rows.some((r) => String(r.name || '').trim().toLowerCase() === a.name.toLowerCase())) { done.skipped++; continue }
    await request('/jobmaterial.json', { method: 'POST', body: { job_uuid: jobUuid, name: a.name, quantity: '1', price: (a.priceInclGst / (1 + gstRate)).toFixed(6), displayed_amount: a.priceInclGst.toFixed(2), displayed_amount_is_tax_inclusive: '1', ...(taxRateUuid ? { tax_rate_uuid: taxRateUuid } : {}) } })
    done.added++
  }
  await request('/note.json', { method: 'POST', body: { related_object: 'job', related_object_uuid: jobUuid, note: `Quote updated after approval (${actor}): ${plan.summary}` } }).catch(() => null)
  return done
}

/**
 * Free days Radar may offer, from the ServiceM8 calendar, crew and forecast (slots.find).
 * afterDay starts the search at a later date (a customer asking for "late January"), so the calendar is read there.
 * Offers are not held: the customer picks one and the booking goes through the normal approval.
 */
export async function freeTimes({ slots, businessId, job, services, totalInclGst, beforeDay = null, afterDay = null, limit = 3 }) {
  if (!slots?.find) return []
  const lat = num(job?.lat), lng = num(job?.lng)
  const exGst = num(totalInclGst) != null ? totalInclGst / 1.15 : 500
  const elapsedMin = Math.min(480, Math.max(90, Math.round(exGst / 120 * 60 / 30) * 30))
  const r = await slots.find({ businessId, ...(afterDay ? { fromDate: afterDay } : {}), job: { lat: lat ?? undefined, lng: lng ?? undefined, elapsedMin, crew: 1, services: services?.length ? services : ['house_wash'], valueExGst: exGst } }).catch(() => ({ slots: [] }))
  const seen = new Set(), out = []
  for (const s of (r.slots || []).slice().sort((a, b) => Date.parse(a.startUtc) - Date.parse(b.startUtc))) {
    if (beforeDay && s.date >= beforeDay) continue
    if (seen.has(s.date)) continue
    seen.add(s.date); out.push({ date: s.date, label: s.label, weatherChecked: lat != null && lng != null })
    if (out.length >= limit) break
  }
  return out
}
