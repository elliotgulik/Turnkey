/* Radar automations: every automation in one place.
   - Radar's own (run on the server): switched and edited here, effective at once.
   - Claude scheduled tasks: Radar cannot switch these itself. A change here is saved as a
     request and marked "Waiting for Claude" until a Claude session applies it and syncs.
   - ServiceM8's own automations: listed for reference, changed in ServiceM8.
   Task names and instructions are shown as text only. */
(function (root) {
  'use strict'
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  const when = (iso) => (iso ? new Date(iso).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '')
  const MODE_LABEL = { draft: 'Draft only', assisted: 'Assisted', autonomous: 'Autonomous' }
  const RADAR_NOTE = {
    email_assistant: 'Reads incoming customer emails and replies, or drafts a reply for you.',
    auto_booking: 'Offers available days and books once the customer has said a day works.',
    property_measurement: 'Measures the property from maps and imagery for quoting.',
    duration_prediction: 'Estimates how long each job will take.',
    quote_generation: 'Measures, prices and prepares a quote for every new lead.',
    quote_followups: 'Emails a quoted customer on days 1, 3, 7 and 14 until they reply. Sends without approval.',
    schedule_optimisation: 'Suggests better job order and days.',
    ml_training: 'Learns from completed jobs and your corrections.',
  }
  const SOURCE_TITLE = { claude_cloud: 'Claude scheduled tasks', claude_local: 'Claude tasks on the Mac', servicem8: 'ServiceM8', other: 'Other' }
  const SOURCE_NOTE = {
    claude_cloud: 'Run in the cloud on your Claude account. Changes made here wait for Claude to apply them.',
    claude_local: 'Run only while the Claude app is open on the Mac. Changes made here wait for Claude to apply them.',
    servicem8: 'ServiceM8 runs these itself. Change them in ServiceM8.',
    other: '',
  }
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const clock = (h, m) => `${((h + 11) % 12) + 1}${m ? ':' + String(m).padStart(2, '0') : ''}${h < 12 ? 'am' : 'pm'}`

  /** A five-field cron in plain words; the cron itself when it is not a common shape. */
  function scheduleText(cron) {
    const c = String(cron || '').replace(/^CRON_TZ=\S+\s+/, '').trim()
    if (!c) return 'One-off'
    const p = c.split(/\s+/)
    if (p.length !== 5) return c
    const [m, h, dom, mon, dow] = p
    if (!/^\d+$/.test(m) || mon !== '*') return c
    const min = Number(m)
    let days = ''
    if (dom === '*' && dow === '*') days = 'every day'
    else if (dom === '*' && dow === '1-5') days = 'weekdays'
    else if (dom === '*' && /^\d$/.test(dow)) days = `every ${DAYS[Number(dow) % 7]}`
    else if (dow === '*' && /^\d+$/.test(dom)) days = `on day ${dom} of the month`
    else return c
    if (/^\d+$/.test(h)) return `${clock(Number(h), min)}, ${days}`
    if (h === '*') return `Hourly at :${String(min).padStart(2, '0')}, ${days}`
    let r = h.match(/^(\d+)-(\d+)$/)
    if (r) return `Hourly ${clock(Number(r[1]), min)} to ${clock(Number(r[2]), min)}, ${days}`
    r = h.match(/^\*\/(\d+)$/)
    if (r) return `Every ${r[1]} hours, ${days}`
    return c
  }

  const s = { host: null, api: null, radar: null, followUps: null, external: null, error: '', serial: 0 }
  const send = (path, body, method = 'PUT') => s.api(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
  const say = (text) => { const n = s.host?.querySelector('[data-ra-status]'); if (n) n.textContent = text }

  async function load() {
    const serial = ++s.serial
    const [radar, followUps, external] = await Promise.all([
      s.api('/automations').catch((e) => ({ error: e.message })),
      s.api('/quote-followups/settings').catch(() => null),
      s.api('/automations/external').catch(() => ({ tables: false, items: [] })),
    ])
    if (serial !== s.serial) return
    Object.assign(s, { radar: radar.error ? null : radar, followUps, external, error: radar.error || '' })
    draw()
  }

  function radarRow(a, stopped) {
    return `<div class="ai-row" data-ra-radar="${esc(a.key)}">
      <div class="ai-row-main">
        <div class="ai-row-title">${esc(a.label)}</div>
        ${RADAR_NOTE[a.key] ? `<div class="ai-note">${esc(RADAR_NOTE[a.key])}</div>` : ''}
        <div class="ai-muted">${a.lastExecution ? `Last ran ${esc(when(a.lastExecution))}. ` : 'Has not run yet. '}${esc(a.executions30d)} runs in 30 days${a.errors30d ? `, <span class="ai-alert">${esc(a.errors30d)} failed</span>` : ''}</div>
      </div>
      <div class="ai-row-controls">
        <label class="ai-switch"><input type="checkbox" data-ra-act="toggle" ${a.enabled ? 'checked' : ''} ${stopped ? 'disabled' : ''}><span>${a.enabled ? 'On' : 'Off'}</span></label>
        <select data-ra-act="mode" aria-label="Mode for ${esc(a.label)}">${['draft', 'assisted', 'autonomous'].map((m) => `<option value="${m}" ${a.mode === m ? 'selected' : ''} ${m === 'autonomous' && !a.autonomous_unlocked ? 'disabled' : ''}>${esc(MODE_LABEL[m])}${m === 'autonomous' && !a.autonomous_unlocked ? ' (locked)' : ''}</option>`).join('')}</select>
        ${a.key === 'quote_followups' && s.followUps ? '<button type="button" class="btn" data-ra-act="messages">Edit messages</button>' : ''}
      </div>
    </div>`
  }

  function externalRow(t) {
    const d = t.desired || {}
    const on = 'enabled' in d ? d.enabled : t.enabled
    const finished = /finished/i.test(t.status || '')
    const waiting = Object.keys(d).map((k) => ({ enabled: d.enabled ? 'switch on' : 'switch off', prompt: 'new instructions', schedule: 'new schedule', name: 'new name' }[k])).filter(Boolean)
    const result = t.last_result && !/no result/i.test(t.last_result) ? `: ${t.last_result}` : ''
    return `<div class="ai-row" data-ra-ext="${esc(t.source)}|${esc(t.id)}">
      <div class="ai-row-main">
        <div class="ai-row-title">${esc(d.name || t.name)}</div>
        ${t.description ? `<div class="ai-note">${esc(t.description)}</div>` : ''}
        ${t.editable || t.schedule || t.schedule_text ? `<div class="ai-muted">${esc(t.schedule_text || scheduleText(d.schedule || t.schedule))}${finished ? ' · Finished' : ''}</div>` : ''}
        <div class="ai-muted" ${t.editable || t.last_run_at ? '' : 'hidden'}>${t.last_run_at ? `Last ran ${esc(when(t.last_run_at))}${/fail/i.test(result) ? `<span class="ai-alert">${esc(result)}</span>` : esc(result)}` : 'Has not run yet'}${t.next_run_at && t.enabled ? `. Next ${esc(when(t.next_run_at))}` : ''}</div>
        ${waiting.length ? `<div class="ra-waiting">Waiting for Claude: ${esc(waiting.join(', '))}. <button type="button" class="ra-link" data-ra-act="undo">Undo</button></div>` : ''}
      </div>
      <div class="ai-row-controls">
        ${t.editable ? `<label class="ai-switch"><input type="checkbox" data-ra-act="toggle" ${on ? 'checked' : ''} ${finished ? 'disabled' : ''}><span>${on ? 'On' : 'Off'}</span></label>
        <button type="button" class="btn" data-ra-act="edit">Edit</button>` : `<span class="ai-muted">${t.enabled ? 'On' : 'Off'}</span>`}
        ${t.url ? `<a class="btn" href="${esc(t.url)}" target="_blank" rel="noopener">Open</a>` : ''}
      </div>
    </div>`
  }

  function draw() {
    if (!s.host) return
    const radar = s.radar?.automations || [], stopped = !!s.radar?.global?.emergency_stop
    const ext = s.external?.items || []
    const pending = ext.filter((t) => t.pending).length
    const on = radar.filter((a) => a.enabled).length + ext.filter((t) => t.enabled && !/finished/i.test(t.status || '')).length
    const total = radar.length + ext.length
    const groups = ['claude_cloud', 'claude_local', 'servicem8', 'other'].map((k) => [k, ext.filter((t) => t.source === k)]).filter(([, rows]) => rows.length)
    const latest = ext.reduce((m, t) => (t.synced_at > m ? t.synced_at : m), '')
    s.host.innerHTML = `<div class="ra">
      <p class="ra-summary"><strong>${esc(on)} of ${esc(total)} on</strong>${pending ? `. ${esc(pending)} ${pending === 1 ? 'change is' : 'changes are'} waiting for Claude` : ''}. <span data-ra-status role="status"></span></p>
      ${s.error ? `<p class="ai-alert">${esc(s.error)}</p>` : ''}
      ${stopped ? '<p class="ai-alert">The emergency stop is on, so Radar\'s automations are paused. Claude tasks keep running unless you switch them off.</p>' : ''}
      <section class="ra-group"><h3>Radar</h3><p class="ai-muted">Run on the server, day and night. Changes take effect straight away.</p>
        <div class="ra-list">${radar.map((a) => radarRow(a, stopped)).join('') || '<p class="ai-muted ra-empty">Could not load Radar\'s automations.</p>'}</div></section>
      ${s.external?.tables === false ? '<section class="ra-group"><h3>Claude scheduled tasks</h3><p class="ai-muted">These appear once the database update for this screen has been run.</p></section>' : ''}
      ${s.external?.tables !== false && !groups.length ? '<section class="ra-group"><h3>Claude scheduled tasks</h3><p class="ai-muted">None listed yet. Ask Claude to sync automations.</p></section>' : ''}
      ${groups.map(([k, rows]) => `<section class="ra-group"><h3>${esc(SOURCE_TITLE[k])}</h3><p class="ai-muted">${esc(SOURCE_NOTE[k])}</p><div class="ra-list">${rows.map(externalRow).join('')}</div></section>`).join('')}
      ${latest ? `<p class="ai-muted ra-foot">Claude last synced ${esc(when(latest))}. To apply waiting changes now, ask Claude to "sync automations".</p>` : ''}
    </div>`
    s.host.querySelectorAll('[data-ra-radar]').forEach((row) => {
      const key = row.dataset.raRadar
      const save = async (patch) => { try { await send(`/automations/${encodeURIComponent(key)}`, patch); await load(); say('Saved') } catch (e) { await load(); say(e.message) } }
      row.querySelector('[data-ra-act=toggle]').addEventListener('change', (e) => save({ enabled: e.target.checked }))
      row.querySelector('[data-ra-act=mode]').addEventListener('change', (e) => save({ mode: e.target.value }))
      row.querySelector('[data-ra-act=messages]')?.addEventListener('click', editFollowUps)
    })
    s.host.querySelectorAll('[data-ra-ext]').forEach((row) => {
      const [source, id] = row.dataset.raExt.split('|')
      const t = ext.find((x) => x.source === source && x.id === id)
      const ask = async (patch, done) => { try { const r = await send(`/automations/external/${encodeURIComponent(source)}/${encodeURIComponent(id)}`, patch); await load(); say(r.pending ? done : 'Change withdrawn') } catch (e) { await load(); say(e.message) } }
      row.querySelector('[data-ra-act=toggle]')?.addEventListener('change', (e) => ask({ enabled: e.target.checked }, `Saved. Claude will switch it ${e.target.checked ? 'on' : 'off'} at its next sync.`))
      row.querySelector('[data-ra-act=undo]')?.addEventListener('click', () => ask({ cancel: true }, ''))
      row.querySelector('[data-ra-act=edit]')?.addEventListener('click', () => editTask(t, ask))
    })
  }

  function dialog(html, onSave) {
    const dlg = document.createElement('dialog')
    dlg.className = 'ai-dialog ra-dialog'
    dlg.innerHTML = `<form method="dialog">${html}<div class="ai-dialog-actions"><button value="cancel" class="btn">Cancel</button><button value="save" class="btn btn-primary">Save</button></div></form>`
    document.body.appendChild(dlg)
    dlg.addEventListener('close', async () => { if (dlg.returnValue === 'save') await onSave(new FormData(dlg.querySelector('form'))); dlg.remove() })
    dlg.showModal()
  }

  function editTask(t, ask) {
    const d = t.desired || {}
    const cron = String(d.schedule || t.schedule || '').replace(/^CRON_TZ=\S+\s+/, '')
    dialog(`<h2>${esc(d.name || t.name)}</h2>
      <p class="ai-muted">Claude applies these changes at its next sync. Until then the task runs as it does now.</p>
      <label>Name <input name="name" type="text" maxlength="200" value="${esc(d.name || t.name)}"></label>
      <label>Schedule <input name="schedule" type="text" value="${esc(cron)}" placeholder="0 8 * * 1-5" ${cron ? '' : 'disabled'}></label>
      <p class="ai-muted">${cron ? `Now: ${esc(scheduleText(cron))}. Five fields: minute, hour, day of month, month, day of week (Auckland time).` : 'A one-off task has no repeating schedule.'}</p>
      ${d.prompt || t.prompt ? `<label>Instructions <textarea name="prompt" rows="14" spellcheck="false">${esc(d.prompt || t.prompt)}</textarea></label>` : '<p class="ai-muted">This task\'s instructions are not loaded into Radar yet, so they cannot be edited here. Ask Claude to change them.</p>'}`, async (f) => {
      const patch = {}
      const name = String(f.get('name') || '').trim(), schedule = String(f.get('schedule') || '').trim(), prompt = String(f.get('prompt') || '')
      if (name && name !== t.name) patch.name = name
      if (schedule && schedule !== String(t.schedule || '').replace(/^CRON_TZ=\S+\s+/, '')) patch.schedule = schedule
      if (prompt.trim() && prompt !== (t.prompt || '')) patch.prompt = prompt
      if (Object.keys(patch).length) await ask(patch, 'Saved. Claude will apply it at its next sync.')
    })
  }

  function editFollowUps() {
    const steps = s.followUps?.steps || []
    dialog(`<h2>Quote follow-up messages</h2>
      <p class="ai-muted">Sent through ServiceM8 between 8am and 7pm, without approval, until the customer replies. {{first_name}}, {{sender}} and {{job_number}} are filled in.</p>
      ${steps.map((st) => `<fieldset class="ra-step"><legend>Follow-up ${esc(st.step)}</legend>
        <label class="ai-check"><input type="checkbox" name="on${esc(st.step)}" ${st.enabled ? 'checked' : ''}> Send this one</label>
        <label>Days after the quote <input type="number" name="days${esc(st.step)}" min="1" max="60" value="${esc(st.days)}"></label>
        <label>Subject <input type="text" name="subject${esc(st.step)}" maxlength="200" value="${esc(st.subject)}"></label>
        <label>Message <textarea name="body${esc(st.step)}" rows="6">${esc(st.body)}</textarea></label></fieldset>`).join('')}`, async (f) => {
      const next = steps.map((st) => ({ step: st.step, enabled: f.get('on' + st.step) === 'on', days: Number(f.get('days' + st.step)), subject: String(f.get('subject' + st.step) || ''), body: String(f.get('body' + st.step) || '') }))
      try { await send('/quote-followups/settings', { steps: next }); await load(); say('Follow-up messages saved') } catch (e) { say(e.message) }
    })
  }

  function mount(host, { api }) {
    s.host = host; s.api = api
    if (s.radar || s.external) draw(); else host.innerHTML = '<div class="ai-loading" role="status"><p>Getting your automations…</p><span></span><span></span><span></span></div>'
    load().catch((e) => { s.error = e.message; draw() })
  }
  function reset() { s.serial++; Object.assign(s, { host: null, radar: null, followUps: null, external: null, error: '' }) }

  root.TK_RADAR_AUTOMATIONS = { mount, reset, _scheduleText: scheduleText }
})(typeof window !== 'undefined' ? window : globalThis)
