/* Radar AI: automation dashboard, approval inbox, activity log, ML and quote check.
   All data comes from /api/ai/*. Nothing on this page sends or books on its own:
   approving an email draft sends it through the existing /api/email/send route. */
(function (root) {
  'use strict'
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  const nzd = (n, d = 0) => (Number.isFinite(Number(n)) ? Number(n).toLocaleString('en-NZ', { style: 'currency', currency: 'NZD', minimumFractionDigits: d, maximumFractionDigits: d }) : '–')
  const when = (iso) => (iso ? new Date(iso).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : 'Never')
  const mins = (m) => (Number.isFinite(m) ? (m >= 60 ? `${Math.floor(m / 60)}h ${String(Math.round(m % 60)).padStart(2, '0')}m` : `${Math.round(m)}m`) : '–')
  const rawApi = (path, opts) => {
    if (!root.TK_SALES_PLATFORM?.request) return Promise.reject(Error('Sign in to use Radar AI.'))
    return root.TK_SALES_PLATFORM.request(path.startsWith('/api/') ? path : '/api/ai' + path, opts)
  }
  const scope = () => JSON.stringify([
    typeof currentUserId !== 'undefined' ? currentUserId : root.TK_CURRENT_SESSION?.user?.id,
    typeof currentBusinessId !== 'undefined' ? currentBusinessId : root.TK_READY_BUSINESS?.id,
    typeof businessSessionVersion !== 'undefined' ? businessSessionVersion : root.TK_READY_BUSINESS?.version,
  ])
  const reads = root.TK_RADAR_CACHE.create({ request: rawApi, scope })
  const api = (path, opts) => opts?.method ? rawApi(path, opts) : reads.read(path)
  const post = async (path, body, method = 'POST') => {
    const origin = panels.get(state.tab), owner = scope()
    const result = await rawApi(path, { method, body: JSON.stringify(body || {}) })
    if (scope() !== owner) throw Error('Your account changed. Reopen Radar AI.')
    invalidate(origin, path === '/api/ai/quote/recommend')
    return result
  }
  const notify = (m) => (typeof toast === 'function' ? toast(m) : console.info(m))

  const SERVICES = [['house_wash', 'House wash', 'm (perimeter)'], ['roof_treatment', 'Roof treatment', 'm²'], ['driveway', 'Driveway and paths', 'm²'], ['deck', 'Deck', 'm²'], ['fence', 'Fence', 'm'], ['gutter', 'Gutters', 'm'], ['windows', 'Exterior windows', 'panes'], ['commercial', 'Commercial', 'm²'], ['spider', 'Spider treatment', 'item'], ['other', 'Other', 'item']]
  const MODE_LABEL = { draft: 'Draft only', assisted: 'Assisted', autonomous: 'Autonomous' }
  // Work TurnKey or ServiceM8 already does: Radar reads it rather than duplicating it.
  const EXISTING = { quote_followups: 'ServiceM8 already sends quote follow-ups (4 emails over 14 days). Leave this off so customers don\'t get duplicates.', property_measurement: 'Measurements come from the TurnKey Google Earth extension and the measure page.', schedule_optimisation: 'Uses the Post Office weather planning forecast and thresholds.' }
  const KIND_LABEL = { email_draft: 'Email draft', booking_proposal: 'Proposed booking', quote: 'Generated quote', measurement: 'Measurement', pricing_anomaly: 'Unusual price', schedule_conflict: 'Scheduling conflict', complaint: 'Complaint', failed_automation: 'Failed automation', customer_reply: 'Customer reply to answer' }
  const state = { tab: 'chat', range: 30, loaded: false }
  const PRIMARY = ['chat', 'overview', 'approvals', 'activity', 'automations']
  const SECONDARY = ['journeys', 'quote', 'ml', 'jobtime', 'activation', 'operations']
  const panels = new Map()
  const TAB_INFO = {
    chat: ['Ask Radar', 'Ask Radar to reply, quote or check bookings. It works on the server, so you can close the app.'],
    overview: ['Overview', 'A quick look at what Radar is handling.'],
    journeys: ['Enquiries', 'Follow each enquiry from first contact to booking.'],
    approvals: ['Approvals', 'Review quotes, replies and bookings before they go out.'],
    quote: ['Quote check', 'Try your measurements without creating or sending a quote.'],
    activity: ['Activity', 'Every quote, email, text, follow-up and booking, from Radar, the team and customers.'],
    automations: ['Automations', 'Every automation in one place: Radar, Claude scheduled tasks and ServiceM8. Switch them on or off and edit them.'],
    ml: ['Learning', 'Improve estimates with your completed jobs and reviewed prices.'],
    activation: ['Settings', 'Manage your team, accuracy checks and live actions.'],
    operations: ['System health', 'Check background processing and manage message templates.'],
    jobtime: ['Time on jobs', 'How long jobs really take, from ServiceM8 check-ins and crew positions.'],
  }
  let panelScope, refreshTimer, warmTimer
  function el() { return document.getElementById('view-ai') }
  function invalidate(origin = panels.get(state.tab), preserveDraft = false) {
    reads.clear()
    for (const [tab, panel] of panels) {
      if (preserveDraft && panel === origin) continue
      panel.at = 0; panel.serial++; panel.flight = null
      if (panel === origin) panel.dirty = false
    }
  }
  function reset() {
    reads.clear(); panels.clear(); automationsCache = null; root.TK_RADAR_CHAT?.reset(); root.TK_RADAR_AUTOMATIONS?.reset()
    clearInterval(refreshTimer); clearTimeout(warmTimer)
    state.tab = 'chat'; state.approvalStatus = null; state.journeyFilter = null; state.activityFilter = null; state.activityType = null; state.activityDays = '7'; state.activityQ = ''
    if (el()) el().replaceChildren()
    panelScope = scope()
  }
  function ensureScope() { if (scope() !== panelScope) reset() }
  function skeleton() { return '<div class="ai-loading" role="status"><p>Getting your latest information…</p><span></span><span></span><span></span></div>' }
  const radarMark = '<svg class="ai-mark" viewBox="0 0 40 40" fill="none" aria-hidden="true"><circle cx="20" cy="20" r="15"/><path d="M20 5v15l10-10M20 11a9 9 0 1 0 9 9"/><circle class="ai-mark-dot" cx="14" cy="25" r="2"/></svg>'
  function shell() {
    const tabButton = k => `<button id="ai-tab-${k}" role="tab" data-ai-tab="${k}" aria-controls="ai-panel-${k}" aria-selected="${state.tab === k}">${TAB_INFO[k][0]}</button>`
    el().innerHTML = `
      <div class="ai-page">
        <header class="ai-head">
          <div class="ai-brand">${radarMark}<div><h1>TurnKey Radar <span>AI</span></h1><p class="ai-sub">A clearer path from enquiry to booking.</p></div></div>
          <div class="ai-head-actions"><button class="btn" id="ai-refresh" type="button">Refresh</button><div id="ai-stop-slot"></div></div>
        </header>
        <div class="ai-banner" id="ai-banner" hidden></div>
        <form class="ai-prompt" id="ai-prompt" autocomplete="off">
          <label class="ai-prompt-label" for="ai-prompt-text">Ask Radar</label>
          <div class="ai-prompt-row"><input id="ai-prompt-text" type="text" maxlength="300" placeholder="Ask about bookings, weather or follow-ups"><button class="btn btn-primary" type="submit">Go</button><button class="btn ghost" type="button" id="ai-prompt-help" aria-label="What can I ask?">?</button></div>
          <div class="ai-prompt-result" id="ai-prompt-result" hidden></div>
        </form>
        <div class="ai-navigation"><nav class="ai-tabs" role="tablist" aria-label="Radar workspace">${PRIMARY.map(tabButton).join('')}
          <details class="ai-more"><summary id="ai-more-label">More</summary><div class="ai-more-menu">${SECONDARY.map(tabButton).join('')}</div></details>
        </nav><span class="ai-freshness" id="ai-freshness" role="status"></span></div>
        <div class="ai-section-head"><h2 id="ai-section-title"></h2><p id="ai-section-help"></p></div>
        <section id="ai-body"></section>
      </div>`
    el().querySelectorAll('[data-ai-tab]').forEach(b => b.addEventListener('click', () => navigate(b.dataset.aiTab)))
    el().querySelector('#ai-refresh').addEventListener('click', () => refresh())
    wirePrompt(el().querySelector('#ai-prompt'))
    el().querySelector('.ai-tabs').addEventListener('keydown', e => {
      const buttons = [...el().querySelectorAll('[data-ai-tab]')].filter(b => b.offsetParent !== null)
      const index = buttons.indexOf(document.activeElement)
      if (index < 0 || !['ArrowRight','ArrowLeft','Home','End'].includes(e.key)) return
      e.preventDefault()
      const target = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length-1 : (index + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length
      buttons[target].focus(); navigate(buttons[target].dataset.aiTab)
    })
  }
  function navigate(tab) {
    if (el()) ensureScope() // a first open must not be undone by the account reset that follows
    state.tab = tab
    const more = el()?.querySelector('.ai-more'); if (more) more.open = false
    return render()
  }
  function variant() { return JSON.stringify(state.tab === 'overview' ? state.range : state.tab === 'approvals' ? state.approvalStatus : state.tab === 'journeys' ? state.journeyFilter : state.tab === 'activity' ? [state.activityFilter, state.activityType, state.activityDays, state.activityQ] : null) }
  function changeFilter(event, key, previous, value = event.target.value) {
    const panel = panels.get(state.tab)
    if (panel?.dirty) {
      if (!confirm('Change this filter and discard your unsaved changes?')) { event.target.value = previous; return }
      panel.dirty = false
    }
    state[key] = value
    return render()
  }
  function rememberDisclosures(previous, next) {
    const key = detail => detail.id || detail.className + ':' + (detail.querySelector('summary span')?.textContent || detail.querySelector('summary')?.textContent || '')
    const opened = new Map([...previous.querySelectorAll('details')].map(d => [key(d), d.open]))
    for (const detail of next.querySelectorAll('details')) if(opened.has(key(detail))) detail.open = opened.get(key(detail))
  }
  function freshness(text) { const host = el()?.querySelector('#ai-freshness'); if(host) host.textContent = text }
  async function refresh() {
    const panel = panels.get(state.tab)
    if (panel?.dirty && !confirm('Refresh this view and discard your unsaved changes?')) return
    invalidate()
    return render()
  }
  async function render() {
    if (!el()) return
    ensureScope()
    deepLink()
    if (!el().querySelector('.ai-page')) shell()
    const tab = state.tab, key = variant(), owner = scope()
    el().querySelectorAll('[data-ai-tab]').forEach(b => {
      b.setAttribute('aria-selected', String(b.dataset.aiTab === tab))
      b.tabIndex = b.dataset.aiTab === tab || SECONDARY.includes(b.dataset.aiTab) ? 0 : -1
    })
    const secondary = SECONDARY.includes(tab)
    el().querySelector('#ai-more-label').textContent = secondary ? TAB_INFO[tab][0] : 'More'
    el().querySelector('.ai-more').classList.toggle('ai-more-current', secondary)
    el().querySelector('#ai-section-title').textContent = TAB_INFO[tab][0]
    el().querySelector('#ai-section-help').textContent = TAB_INFO[tab][1]
    const body = el().querySelector('#ai-body')
    let panel = panels.get(tab)
    if (panel && panel.key !== key && !panel.dirty) { panel.serial++; panels.delete(tab); panel = null }
    if (!panel) {
      const node = document.createElement('div')
      node.id = 'ai-panel-' + tab; node.setAttribute('role','tabpanel'); node.setAttribute('aria-labelledby','ai-tab-' + tab)
      node.innerHTML = skeleton()
      panel = { node, at:0, key, serial:0, dirty:false, flight:null }
      panels.set(tab,panel)
    }
    if (body.firstElementChild !== panel.node) body.replaceChildren(panel.node)
    el().querySelector('#ai-prompt').hidden = tab === 'chat'
    el().querySelector('.ai-page').classList.toggle('ai-chat-mode', tab === 'chat')
    if (tab === 'chat') {
      // The chat keeps its own state and polling; the panel cache and 30-second redraws don't apply.
      if (root.TK_RADAR_CHAT) root.TK_RADAR_CHAT.mount(panel.node, { api: rawApi })
      else panel.node.innerHTML = '<p class="ai-muted">Radar chat did not load. Refresh the page.</p>'
      freshness('')
      renderStop().catch(() => {})
      return
    }
    if (tab === 'automations') {
      // Keeps its own state like the chat: a redraw every 30 seconds would close an open editor.
      if (root.TK_RADAR_AUTOMATIONS) root.TK_RADAR_AUTOMATIONS.mount(panel.node, { api: rawApi })
      else panel.node.innerHTML = '<p class="ai-muted">Automations did not load. Refresh the page.</p>'
      freshness('')
      renderStop().catch(() => {})
      return
    }
    renderStop().catch(() => {
      if(scope() === owner) freshness('Connection unavailable. You can retry with Refresh.')
    })
    const reading = panel.at && panel.node.querySelector('#ai-j-detail')?.hasChildNodes()
    const focusedField = panel.at && panel.node.contains(document.activeElement) && document.activeElement.matches('input,textarea,select')
    if (reading || focusedField) { freshness(reading ? 'Details kept open. Refresh to update.' : 'Your form is ready to edit'); return }
    if (panel.dirty || (panel.at && Date.now()-panel.at < 30000) || (tab === 'quote' && panel.at)) {
      freshness(panel.dirty ? 'Unsaved changes kept' : 'Updated ' + when(panel.at))
      return
    }
    if (panel.flight) return panel.flight
    freshness(panel.at ? 'Showing saved view, checking for updates…' : 'Loading…')
    const serial = ++panel.serial
    const draft = document.createElement('div')
    const renderer = {overview:renderOverview,journeys:renderJourneys,approvals:renderApprovals,activity:renderActivity,ml:renderMl,activation:renderActivation,operations:renderOperations,quote:renderQuote,jobtime:renderJobTime}[tab]
    panel.flight = (async () => {
      try {
        await renderer(draft)
        if (scope() !== owner || panel.serial !== serial || panels.get(tab) !== panel) return
        // The owner may start reading or editing while the refresh is in flight.
        const nowReading = panel.at && panel.node.querySelector('#ai-j-detail')?.hasChildNodes()
        const nowFocused = panel.at && panel.node.contains(document.activeElement) && document.activeElement.matches('input,textarea,select')
        if (panel.dirty || nowReading || nowFocused) return
        // Preserve the detached panel's listeners and field values on tab changes.
        draft.id = panel.node.id; draft.setAttribute('role','tabpanel'); draft.setAttribute('aria-labelledby','ai-tab-' + tab)
        draft.addEventListener('input', event => {
          if (!['ai-range','ai-ap-status','ai-j-filter','ai-act-filter','ai-act-days','ai-act-q'].includes(event.target.id)) {
            panel.dirty = true
            if(state.tab === tab) freshness('Unsaved changes kept')
          }
        })
        const previous = panel.node
        rememberDisclosures(previous, draft)
        panel.node = draft; panel.at = Date.now()
        if (state.tab === tab) {
          if (previous.parentNode === body) body.replaceChildren(draft)
          freshness('Updated ' + when(panel.at))
        }
      } catch (error) {
        if (scope() !== owner || panel.serial !== serial) return
        if (!panel.at) {
          panel.node.innerHTML = `<div class="ai-empty"><h3>We couldn’t load this view.</h3><p class="ai-muted">${esc(error.message)}</p><button class="btn" data-ai-retry>Try again</button></div>`
          panel.node.querySelector('[data-ai-retry]').addEventListener('click', () => refresh())
        }
        if(state.tab === tab) freshness(panel.at ? 'Couldn’t update. Your saved view is still here.' : 'Connection unavailable')
      } finally { if(panel.serial === serial) panel.flight = null }
    })()
    return panel.flight
  }
  function warm() {
    clearTimeout(warmTimer)
    const owner = scope()
    warmTimer = setTimeout(() => {
      if (scope() !== owner || document.hidden || !root.TK_SALES_PLATFORM?.request) return
      // Warm only the two everyday lists, never writes or expensive diagnostics.
      Promise.allSettled([api('/api/ai/journeys?state=open'),api('/api/ai/approvals?status=pending')])
    },1200)
  }

  // ---------- emergency stop ----------
  let automationsCache = null
  async function renderStop() {
    const owner = scope()
    const result = await api('/api/ai/automations')
    if (scope() !== owner || !el()?.querySelector('#ai-stop-slot')) return
    automationsCache = result
    const g = automationsCache.global
    const slot = el().querySelector('#ai-stop-slot')
    slot.innerHTML = g.emergency_stop
      ? '<button class="btn" id="ai-resume">Lift emergency stop</button>'
      : '<button class="btn ai-danger" id="ai-stop">Emergency stop</button>'
    const banner = el().querySelector('#ai-banner')
    banner.hidden = !g.emergency_stop && !g.shadow_mode
    banner.innerHTML = g.emergency_stop
      ? `<strong>All AI automations are stopped.</strong> ${esc(g.emergency_stop_reason || '')} Stopped ${esc(when(g.emergency_stop_at))}.`
      : '<strong>Preview mode.</strong> Radar records what it would do. Live actions are off.'
    slot.querySelector('#ai-stop')?.addEventListener('click', async () => {
      if (!confirm('Stop every AI automation now? Nothing will be sent, drafted or booked until you lift the stop.')) return
      await post('/api/ai/emergency-stop', { stop: true, reason: 'Stopped from the Radar AI dashboard' })
      notify('All AI automations stopped'); render()
    })
    slot.querySelector('#ai-resume')?.addEventListener('click', async () => {
      await post('/api/ai/emergency-stop', { stop: false }); notify('Emergency stop lifted'); render()
    })
  }

  // ---------- overview ----------
  function metric(label, value, change, note) {
    const c = change === false ? '' : Number.isFinite(change) ? `<span class="ai-change">${change > 0 ? '+' : ''}${change}% vs previous</span>` : '<span class="ai-change ai-muted">No previous data</span>'
    return `<div class="ai-metric"><div class="ai-metric-label">${esc(label)}</div><div class="ai-metric-value">${value}</div>${c}${note ? `<div class="ai-note">${esc(note)}</div>` : ''}</div>`
  }
  async function renderOverview(body) {
    const to = new Date(Math.floor(Date.now()/60000)*60000), from = new Date(to.getTime() - state.range * 86400000)
    const [o, settings] = await Promise.all([api(`/api/ai/overview?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`), api('/api/ai/automations')])
    const c = o.current, ch = o.change
    const sample = (n, v) => (n ? v : '–')
    const pending = o.attention.pendingApprovals
    body.innerHTML = `
      <div class="ai-review-summary">
        <div><h3>${pending ? `${pending} ${pending === 1 ? 'item is' : 'items are'} ready for your review` : 'Your review inbox is clear'}</h3>
          <p>${pending ? 'Check the details, make any changes and approve when you’re happy.' : 'Quotes, replies and booking requests that need you will appear here.'}</p>
          ${o.attention.failures ? `<p class="ai-alert">${o.attention.failures} failed ${o.attention.failures === 1 ? 'action needs' : 'actions need'} your review.</p>` : ''}</div>
        <button class="btn btn-primary" data-ai-go="approvals">${pending ? 'Review approvals' : 'Open approvals'}</button>
      </div>
      <div class="ai-toolbar ai-period"><label>Show <select id="ai-range">${[7,30,90,365].map(d => `<option value="${d}" ${d === state.range ? 'selected' : ''}>Last ${d} days</option>`).join('')}</select></label></div>
      <div class="ai-metrics ai-key-metrics">
        ${metric('Quotes prepared',c.quotesGenerated,ch.quotesGenerated)}
        ${metric('Quotes accepted',c.quotesAccepted,ch.quotesAccepted)}
        ${metric('Jobs booked',c.jobsBooked,ch.jobsBooked)}
        ${metric('Revenue booked',nzd(c.revenueBookedExGst),ch.revenueBookedExGst,'Excluding GST')}
      </div>
      <details class="ai-disclosure"><summary><span>More results</span><span class="ai-note">Response times, accuracy and time saved</span></summary>
        <div class="ai-metrics ai-secondary-metrics">
          ${metric('Emails answered',c.emailsAnswered,ch.emailsAnswered)}
          ${metric('Average response time',mins(c.avgResponseMinutes),ch.avgResponseMinutes)}
          ${metric('Quote conversion',c.quoteConversionPct == null ? '–' : c.quoteConversionPct+'%',ch.quoteConversionPct)}
          ${metric('Admin hours saved',c.adminHoursSavedEstimate,ch.adminHoursSavedEstimate,'Estimate')}
          ${metric('Job time estimate error',sample(c.durationSample,c.durationMapePct+'%'),ch.durationMapePct,c.durationSample ? `${c.durationSample} completed jobs` : 'No completed predictions yet')}
          ${metric('Quote estimate error',sample(c.quotingSample,c.quotingErrorPct+'%'),ch.quotingErrorPct,c.quotingSample ? `${c.quotingSample} quotes` : 'No measured outcomes yet')}
          ${metric('Predicted / actual margin',c.actualMarginPct == null ? '–' : `${c.predictedMarginPct}% / ${c.actualMarginPct}%`,false,'Needs recorded job costs')}
          ${metric('Needs attention',pending+o.attention.failures,false)}
        </div>
      </details>
      <details class="ai-disclosure" open><summary><span>What Radar handles</span><span class="ai-note">${settings.automations.filter(a => a.enabled).length} automations on</span></summary>
        <div class="ai-list" id="ai-automations"></div>
      </details>`
    body.querySelector('#ai-range').addEventListener('change',e => changeFilter(e,'range',state.range,Number(e.target.value)))
    body.querySelector('[data-ai-go]').addEventListener('click', () => navigate('approvals'))
    renderAutomations(body.querySelector('#ai-automations'),settings)
  }

  function renderAutomations(host, settings = automationsCache) {
    const { automations, global: g } = settings
    host.innerHTML = automations.map((a) => `
      <div class="ai-row" data-key="${esc(a.key)}">
        <div class="ai-row-main">
          <div class="ai-row-title">${esc(a.label)}</div>
          ${EXISTING[a.key] ? `<div class="ai-note">${esc(EXISTING[a.key])}</div>` : ''}
          <div class="ai-muted">${a.enabled ? 'On' : 'Off'}, ${esc(MODE_LABEL[a.mode] || a.mode)}. Last run ${esc(when(a.lastExecution))}.</div>
          <div class="ai-muted">${a.executions30d} runs in 30 days${a.successRate == null ? '' : `, ${a.successRate}% successful`}${a.errors30d ? `, <span class="ai-alert">${a.errors30d} ${a.errors30d === 1 ? 'error' : 'errors'}</span>` : ''}</div>
        </div>
        <div class="ai-row-controls">
          <label class="ai-switch"><input type="checkbox" data-act="toggle" ${a.enabled ? 'checked' : ''} ${g.emergency_stop ? 'disabled' : ''}><span>${a.enabled ? 'On' : 'Off'}</span></label>
          <select data-act="mode" aria-label="Mode for ${esc(a.label)}">${['draft', 'assisted', 'autonomous'].map((m) => `<option value="${m}" ${a.mode === m ? 'selected' : ''} ${m === 'autonomous' && !a.autonomous_unlocked ? 'disabled' : ''}>${MODE_LABEL[m]}${m === 'autonomous' && !a.autonomous_unlocked ? ' (locked)' : ''}</option>`).join('')}</select>
          <button class="btn" data-act="config">Configure</button>
          <button class="btn" data-act="history">Activity</button>
        </div>
      </div>`).join('')
    host.querySelectorAll('.ai-row').forEach((row) => {
      const key = row.dataset.key, a = automations.find((x) => x.key === key)
      row.querySelector('[data-act=toggle]').addEventListener('change', async (e) => { await save(key, { enabled: e.target.checked }) })
      row.querySelector('[data-act=mode]').addEventListener('change', async (e) => { await save(key, { mode: e.target.value }) })
      row.querySelector('[data-act=history]').addEventListener('click', () => { state.tab = 'activity'; state.activityFilter = key; render() })
      row.querySelector('[data-act=config]').addEventListener('click', () => configure(a))
    })
  }
  async function save(key, patch) {
    try { await post(`/api/ai/automations/${encodeURIComponent(key)}`, patch, 'PUT'); notify('Saved') } catch (e) { notify(e.message) }
    render()
  }
  function configure(a) {
    const r = a.rules
    const dlg = document.createElement('dialog')
    dlg.className = 'ai-dialog'
    dlg.innerHTML = `<form method="dialog">
      <h2>${esc(a.label)}</h2>
      <p class="ai-muted">Complaints, refunds, damage, discounts, uncertain prices, complex commercial work and low-confidence decisions always come to the approval inbox, in every mode.</p>
      <label>Assisted mode: minimum confidence <input name="assistedMinConfidence" type="number" min="0.5" max="1" step="0.01" value="${esc(r.assistedMinConfidence)}"></label>
      <label>Autonomous mode: minimum confidence <input name="autonomousMinConfidence" type="number" min="0.5" max="1" step="0.01" value="${esc(r.autonomousMinConfidence)}"></label>
      <label>Largest quote sent without approval (incl GST) <input name="maxAutoQuoteInclGst" type="number" min="0" step="50" value="${esc(r.maxAutoQuoteInclGst)}"></label>
      <label>Largest booking made without approval (incl GST) <input name="maxAutoBookingValueInclGst" type="number" min="0" step="50" value="${esc(r.maxAutoBookingValueInclGst)}"></label>
      <label class="ai-check"><input name="unlock" type="checkbox" ${a.autonomous_unlocked ? 'checked' : ''}> Allow autonomous mode for this automation (owners only)</label>
      <div class="ai-dialog-actions"><button value="cancel" class="btn">Cancel</button><button value="save" class="btn btn-primary">Save</button></div>
    </form>`
    document.body.appendChild(dlg)
    dlg.addEventListener('close', async () => {
      if (dlg.returnValue === 'save') {
        const f = new FormData(dlg.querySelector('form'))
        const rules = Object.fromEntries(['assistedMinConfidence', 'autonomousMinConfidence', 'maxAutoQuoteInclGst', 'maxAutoBookingValueInclGst'].map((k) => [k, Number(f.get(k))]))
        await save(a.key, { rules, autonomous_unlocked: f.get('unlock') === 'on' })
      }
      dlg.remove()
    })
    dlg.showModal()
  }

  // ---------- approvals ----------
  async function renderApprovals(body) {
    const status = state.approvalStatus || 'pending'
    const { items } = await api(`/api/ai/approvals?status=${status}`)
    body.innerHTML = `
      ${state.openInServicem8 ? `<div class="ai-reason">${esc(state.openInServicem8.title)} is saved in ServiceM8. <a href="${esc(state.openInServicem8.url)}" target="_blank" rel="noopener">Open the job</a> and press Send Quote to email the customer.</div>` : ''}
      <div class="ai-toolbar"><label>Show <select id="ai-ap-status">${[['pending', 'Waiting for approval'], ['executed', 'Sent or applied'], ['rejected', 'Rejected'], ['failed', 'Failed']].map(([k, l]) => `<option value="${k}" ${k === status ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div>
      ${items.length ? `<div class="ai-list">${items.map(approvalRow).join('')}</div>` : `<div class="ai-empty"><p>Nothing ${status === 'pending' ? 'waiting for approval' : 'here yet'}.</p><p class="ai-muted">Draft replies, quotes, bookings and anything the AI is unsure about will appear here.</p></div>`}`
    body.querySelector('#ai-ap-status').addEventListener('change', e => changeFilter(e,'approvalStatus',status))
    body.querySelectorAll('[data-ap]').forEach((row) => wireApproval(row, items.find((i) => i.id === row.dataset.ap)))
  }
  function approvalRow(i) {
    const p = i.edited_payload || i.payload || {}
    const isEmail = i.kind === 'email_draft' || (i.kind === 'complaint' && p.bodyText != null)
    const tri = p.triage
    return `<article class="ai-row ai-approval" data-ap="${esc(i.id)}">
      <div class="ai-row-main">
        <div class="ai-row-title">${esc(i.title)}</div>
        <div class="ai-muted">${esc(KIND_LABEL[i.kind] || i.kind)}${i.priority === 'high' || i.priority === 'urgent' ? ', <span class="ai-alert">high priority</span>' : ''}${i.confidence != null ? `, ${Math.round(i.confidence * 100)}% confidence` : ''}. ${esc(when(i.created_at))}</div>
        ${i.reason ? `<div class="ai-reason">Why it needs you: ${esc(i.reason)}</div>` : ''}
        ${tri ? `<div class="ai-muted">${esc(tri.summary || '')}${tri.missing?.length ? ` Missing: ${esc(tri.missing.join(', '))}.` : ''}</div>` : ''}
        ${p.unsupportedClaims?.length ? `<div class="ai-alert">Draft mentions ${esc(p.unsupportedClaims.join(', '))}, which Radar could not verify.</div>` : ''}
        ${isEmail ? quoteChangeNote(p) : ''}
        ${isEmail ? `<label class="ai-field">To <input data-f="to" value="${esc(p.to)}" ${i.status !== 'pending' ? 'disabled' : ''}></label>
          <label class="ai-field">Subject <input data-f="subject" value="${esc(p.subject)}" ${i.status !== 'pending' ? 'disabled' : ''}></label>
          <label class="ai-field">Message <textarea data-f="bodyText" rows="8" ${i.status !== 'pending' ? 'disabled' : ''}>${esc(p.bodyText)}</textarea></label>`
          : approvalPreview(p, i.kind === 'quote' && i.status === 'pending')}
      </div>
      ${i.status === 'pending' ? `<div class="ai-row-controls">
        <button class="btn btn-primary" data-d="approve">${isEmail ? 'Approve and send' : i.kind === 'quote' ? (p.delivery === 'email' ? 'Send quote' : 'Send via ServiceM8') : i.kind === 'customer_reply' ? (p.servicem8?.kind === 'hot_lead' ? "Done, I've called them" : "Done, I've replied") : 'Approve'}</button>
        <button class="btn" data-d="reject">Reject</button>
        ${i.email_id ? '<button class="btn" data-d="regenerate">Regenerate</button>' : ''}
      </div>` : ''}
    </article>`
  }
  // A generated quote: itemised lines with what each was measured from, every assumption
  // Radar made, and (while pending) editable prices. Staff read it, fix anything, press Send.
  // What else approving an email does: the quote change it carries and the days it offers.
  function quoteChangeNote(p) {
    return `${p.quoteChange ? `<div class="ai-reason"><strong>Approving also updates ServiceM8 quote #${esc(p.servicem8?.jobNumber || '')}:</strong> ${esc((p.quoteChange.adds || []).map((a) => `add ${a.name} $${Number(a.priceInclGst).toFixed(2)}${a.estimated ? ' (estimated)' : ''}`).join(', '))}${(p.quoteChange.updates || []).length ? `; ${esc(p.quoteChange.updates.map((u) => `${u.name} $${Number(u.from).toFixed(2)} → $${Number(u.to).toFixed(2)}`).join(', '))}` : ''}. New total ${nzd(p.quoteChange.total, 2)} incl. GST (was ${nzd(p.quoteChange.totalBefore, 2)}, ${esc(p.quoteChange.packageOffer || '')}). The updated quote PDF is attached to the email.</div>` : ''}
${p.freeTimes?.length ? `<p class="ai-muted">Days offered (free in ServiceM8 now, not held): ${esc(p.freeTimes.map((t) => t.label).join(' · '))}</p>` : ''}`
  }

  function approvalPreview(p, editable = false) {
    if (p?.servicem8?.jobNumber && p.approvalKind === 'customer_reply') return `<p class="ai-approval-address">ServiceM8 job #${esc(p.servicem8.jobNumber)} · from ${esc(p.from || '')}</p><pre class="ai-prompt-pre">${esc(p.text || '')}</pre><p class="ai-muted">${p.servicem8.kind === 'hot_lead' ? 'Call them rather than emailing.' : 'Answer this one yourself from the ServiceM8 job (Radar never guesses at prices or scope).'} Mark it done once you have.</p>`
    const q = p.quote || {}, lines = q.lines || []
    const total = q.totalInclGst ?? q.customerTotalInclGst
    const storeys = p.storeys ? `${p.storeys.value} storey${p.storeys.value === 1 ? '' : 's'}${p.storeys.status === 'estimated' || p.storeys.status === 'inferred' ? ' (assumed)' : p.storeys.status === 'customer_reported' ? ' (customer said)' : ''}` : ''
    const basis = (l) => l.quantity != null && l.unit ? `${l.quantity} ${l.unit}${l.status === 'estimated' ? ', estimated' : l.status === 'measured' ? ', measured' : ''}` : ''
    return `<div class="ai-approval-preview">
      ${p.property?.address ? `<p class="ai-approval-address"><strong>${esc(p.property.address)}</strong>${storeys ? ` · ${esc(storeys)}` : ''}${p.property.lat != null ? ` · <a href="https://basemaps.linz.govt.nz/@${esc(p.property.lat)},${esc(p.property.lng)},z19" target="_blank" rel="noopener">aerial</a> · <a href="https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${esc(p.property.lat)},${esc(p.property.lng)}" target="_blank" rel="noopener">street view</a>` : ''}</p>` : ''}
      ${p.to ? `<p class="ai-muted">To ${esc(p.to)}</p>` : ''}
      ${total != null ? `<div class="ai-approval-total" data-total>${nzd(total,2)} <span>including GST${p.packageDiscountRate ? `, ${Math.round(p.packageDiscountRate * 100)}% package discount applied` : ''}</span></div>` : ''}
      ${lines.length ? `<dl class="ai-preview-lines">${lines.map(l => `<dt>${esc(l.label || SERVICES.find(s => s[0] === l.service)?.[1] || l.service)}${basis(l) ? `<span class="ai-muted"> · ${esc(basis(l))}</span>` : ''}</dt><dd>${editable ? `<input class="ai-price" type="number" min="1" step="1" data-line="${esc(l.service)}" value="${esc(l.priceInclGst ?? '')}">` : l.priceInclGst != null ? nzd(l.priceInclGst,2) : '–'}</dd>`).join('')}</dl>` : ''}
      ${p.assumptions?.length ? `<div class="ai-reason">Assumed, not measured: ${esc(p.assumptions.join('; '))}. Check these before sending.</div>` : ''}
      ${p.uncertaintyPct != null ? `<p class="ai-muted">About ±${esc(p.uncertaintyPct)}% from measurement uncertainty.</p>` : ''}
      ${editable && p.delivery !== 'email' ? `<p class="ai-muted">Send via ServiceM8 saves the client, contacts and these lines to ServiceM8, then emails the quote from the job (quote PDF, Service Guide, T&amp;Cs). If ServiceM8 is connected without permission to send, it opens the job instead: press <strong>Send Quote</strong> there.</p>` : ''}
      ${p.slot?.label ? `<p><strong>Proposed time</strong> ${esc(p.slot.label)}</p>` : ''}
      ${p.subject ? `<p><strong>${esc(p.subject)}</strong></p>` : ''}
      ${quoteChangeNote(p)}
      ${p.bodyText ? `<div class="ai-message-preview">${esc(p.bodyText)}</div>` : ''}
      <details class="ai-technical"><summary>Full details</summary><pre class="ai-payload">${esc(JSON.stringify(p,null,2))}</pre></details>
    </div>`
  }
  function wireApproval(row, item) {
    const p = item.payload || {}
    const busy = (on) => row.querySelectorAll('button').forEach((b) => { b.disabled = on })
    // Live total while prices are being changed on a quote card.
    const priceInputs = [...row.querySelectorAll('[data-line]')]
    const lineEdits = () => priceInputs.map((inp) => ({ service: inp.dataset.line, priceInclGst: Number(inp.value) })).filter((l) => Number.isFinite(l.priceInclGst) && l.priceInclGst > 0)
    const linesChanged = () => lineEdits().some((l) => l.priceInclGst !== Number((p.quote?.lines || []).find((x) => x.service === l.service)?.priceInclGst))
    priceInputs.forEach((inp) => inp.addEventListener('input', () => { const t = row.querySelector('[data-total]'); if (t) t.firstChild.textContent = nzd(lineEdits().reduce((s, l) => s + l.priceInclGst, 0), 2) + ' ' }))
    row.querySelector('[data-d=approve]')?.addEventListener('click', async () => {
      busy(true)
      try {
        const fields = Object.fromEntries([...row.querySelectorAll('[data-f]')].map((f) => [f.dataset.f, f.value]))
        const edited = Object.keys(fields).some((k) => fields[k] !== (p[k] ?? '')) || linesChanged()
        const editedPayload = edited ? { ...p, ...fields, ...(linesChanged() ? { quote: { ...(p.quote || {}), lines: (p.quote?.lines || []).map((l) => ({ ...l, priceInclGst: lineEdits().find((e) => e.service === l.service)?.priceInclGst ?? l.priceInclGst })) } } : {}) } : null
        const note = edited ? (prompt('What did you change and why? Radar remembers this for the next draft. (optional)') ?? null) : null
        const res = await post(`/api/ai/approvals/${item.id}/decision`, { decision: edited ? 'edited' : 'approved', editedPayload, note: note || undefined })
        const final = editedPayload || p
        if (res?.item?.journeyHandled) {
          const r = res.item.result || {}
          if (item.kind === 'quote' && r.delivery === 'servicem8') {
            if (r.servicem8Url && !r.sentThroughServicem8 && r.servicem8SendState !== 'pending') { state.openInServicem8 = { url: r.servicem8Url, title: item.title }; window.open(r.servicem8Url, '_blank', 'noopener') }
            if (r.sentThroughServicem8) notify('Quote emailed to the customer through ServiceM8')
            else if (r.servicem8SendState === 'pending') notify('Saved to ServiceM8; the quote is emailed from the job as soon as the transfer finishes.')
            else notify(r.servicem8Url ? 'Saved to ServiceM8. Press Send Quote on the job to email the customer.' : 'Queued for ServiceM8; the job link will appear on the enquiry shortly.')
          } else notify(item.kind === 'quote' ? 'Quote sent: saved to ServiceM8 and emailed to the customer' : 'Approved: Radar has carried it out and the enquiry moves on')
        }
        else if (item.kind === 'email_draft' || (item.kind === 'complaint' && final.bodyText)) {
          if (!final.to || !final.bodyText.trim()) throw Error('Add a recipient and a message first')
          // The server sends it: through ServiceM8 on the job when the connection may send, else Gmail with a copy on the job.
          const sent = await post(`/api/ai/approvals/${item.id}/send`, {})
          if (sent?.quoteApplied) notify(`ServiceM8 quote updated (${sent.quoteApplied.added} added, ${sent.quoteApplied.updated} re-priced)${sent.quotePdf === 'attached' ? ', new PDF attached' : sent.quotePdf ? `; the PDF could not be made (${sent.quotePdf}), so the email states the new total` : ''}.`)
          notify(sent?.via === 'servicem8' ? 'Sent through ServiceM8 (on the job diary)' : sent?.via === 'servicem8_relay' ? 'Sent as a reply in the customer\'s ServiceM8 thread (it lands on the job diary)' : sent?.diaryCopy ? 'Sent from Gmail, with a copy on the ServiceM8 job. Reconnect ServiceM8 to send from it.' : 'Email sent from Gmail')
        } else notify(item.kind === 'customer_reply' ? 'Marked as answered' : 'Approved')
      } catch (e) { notify(e.message); busy(false) }
      render()
    })
    row.querySelector('[data-d=reject]')?.addEventListener('click', async () => {
      const note = prompt('Why are you rejecting this? (optional, helps improve future drafts)') ?? null
      busy(true)
      try { await post(`/api/ai/approvals/${item.id}/decision`, { decision: 'rejected', note }); notify('Rejected') } catch (e) { notify(e.message); busy(false) }
      render()
    })
    row.querySelector('[data-d=regenerate]')?.addEventListener('click', async () => {
      busy(true)
      try { await post(`/api/ai/approvals/${item.id}/decision`, { decision: 'regenerating' }); notify('Regenerating; the new draft will appear here shortly') } catch (e) { notify(e.message); busy(false) }
      render()
    })
  }

  // ---------- enquiries (journeys) ----------
  const STATE_LABEL = { new: 'New', identified: 'Identified', awaiting_info: 'Waiting on customer', assessing: 'Assessing property', quoting: 'Quoting', quote_sent: 'Quote sent', accepted: 'Accepted', slots_offered: 'Times offered', booking: 'Booking', confirmed: 'Booked', closed: 'Closed', escalated: 'Needs your review', failed: 'Retrying', declined: 'Declined' }
  async function renderJourneys(body) {
    const filter = state.journeyFilter || 'open'
    const { items } = await api(`/api/ai/journeys?state=${encodeURIComponent(filter)}`)
    body.innerHTML = `
      <div class="ai-toolbar"><label>Show <select id="ai-j-filter">${[['open', 'Open enquiries'], ['escalated', 'Needs your review'], ['confirmed', 'Booked'], ['closed', 'Closed'], ['declined', 'Declined']].map(([k, l]) => `<option value="${k}" ${k === filter ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <span class="ai-muted">${items.length} enquir${items.length === 1 ? 'y' : 'ies'}</span></div>
      ${items.length ? `<div class="ai-list">${items.map(journeyRow).join('')}</div>` : '<div class="ai-empty"><p>No enquiries here.</p><p class="ai-muted">New customer emails start a journey automatically when the email assistant is switched on. You can also start one from a received email in Conversations.</p></div>'}
      <div id="ai-j-detail"></div>`
    body.querySelector('#ai-j-filter').addEventListener('change', e => changeFilter(e,'journeyFilter',filter))
    body.querySelectorAll('[data-j-open]').forEach((b) => b.addEventListener('click', () => openJourney(b.dataset.jOpen, body.querySelector('#ai-j-detail'))))
    body.querySelectorAll('[data-j-act]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true
      try { await post(`/api/ai/journeys/${b.dataset.jId}/${b.dataset.jAct}`, {}); notify(b.dataset.jAct === 'takeover' ? 'Taken over: Radar will not act on this enquiry until you resume it' : 'Done') } catch (e) { notify(e.message) }
      render()
    }))
  }
  function journeyRow(j) {
    const who = j.name || j.email || 'Unknown sender'
    const unc = j.uncertaintyPct != null ? ` (±${j.uncertaintyPct}%)` : ''
    const waiting = j.waitingOn === 'customer' ? 'waiting on the customer' : j.waitingOn === 'approval' ? (j.pendingAction ? `waiting for approval: ${j.pendingAction.title}` : 'waiting for a person') : j.waitingOn === 'system' ? `paused: ${j.blockedReason || 'retrying'}` : j.nextActionAt ? `next step ${when(j.nextActionAt)}` : ''
    return `<article class="ai-row">
      <div class="ai-row-main">
        <div class="ai-row-title">${esc(who)} <span class="ai-muted">${esc(j.address || '')}</span></div>
        <div class="ai-journey-status">${esc(STATE_LABEL[j.state] || j.state)}</div>
        <dl class="ai-job-facts">
          <div><dt>Services</dt><dd>${esc((j.requested || []).map((s) => SERVICES.find((x) => x[0] === s)?.[1] || s).join(', ') || 'Not confirmed yet')}</dd></div>
          <div><dt>Quote including GST</dt><dd>${j.quoteTotalInclGst != null ? `${nzd(j.quoteTotalInclGst)}${unc}` : 'Not prepared yet'}</dd></div>
          ${j.booking ? `<div><dt>Booking</dt><dd>${esc(j.booking)}</dd></div>` : ''}
        </dl>
        ${waiting ? `<div class="ai-muted">${esc(waiting)}</div>` : ''}
        ${j.state === 'escalated' && j.blockedReason ? `<div class="ai-reason">Why it needs you: ${esc(j.blockedReason)}</div>` : ''}
        <div class="ai-muted">Started ${when(j.createdAt)}, updated ${when(j.updatedAt)}</div>
      </div>
      <div class="ai-row-controls">
        <button class="btn" data-j-open="${esc(j.id)}">Details</button>
        ${['escalated', 'failed'].includes(j.state) ? `<button class="btn btn-primary" data-j-act="resume" data-j-id="${esc(j.id)}">Resume enquiry</button>` : ['closed', 'declined', 'confirmed'].includes(j.state) ? '' : `<button class="btn" data-j-act="takeover" data-j-id="${esc(j.id)}">Take over</button>`}
        ${['closed', 'declined'].includes(j.state) ? '' : `<button class="btn" data-j-act="close" data-j-id="${esc(j.id)}">Close</button>`}
      </div>
    </article>`
  }
  async function openJourney(id, host) {
    host.innerHTML = '<p class="ai-muted">Loading…</p>'
    const { journey: j, activity, approvals, bookings } = await api(`/api/ai/journeys/${id}`)
    const d = j.data || {}
    const attrs = Object.entries(d.assessment?.attributes || {}).filter(([, a]) => a && a.status !== 'unknown')
    host.innerHTML = `<div class="ai-callout">
      <h2 class="ai-h2" style="margin-top:0">${esc(d.facts?.name || j.email_address || 'Enquiry')}: ${esc(STATE_LABEL[j.state] || j.state)}</h2>
      <dl class="ai-dl">
        <dt>Property</dt><dd>${esc(d.facts?.property_address || 'Not given yet')}${d.assessment?.propertyMatch?.full ? ` <span class="ai-muted">(LINZ: ${esc(d.assessment.propertyMatch.full)})</span>` : ''}</dd>
        <dt>Services</dt><dd>${esc((d.requested || []).map((s) => SERVICES.find((x) => x[0] === s)?.[1] || s).join(', ') || '–')}</dd>
        ${d.quote ? `<dt>Quote</dt><dd>${nzd(d.quote.customerTotalInclGst)} incl. GST, ±${esc(d.quote.uncertaintyPct)}% from measurement uncertainty${d.quote.operatingMargin != null ? `, margin ${Math.round(d.quote.operatingMargin * 100)}% (internal)` : ''}${d.quote.belowMinimum ? ', <span class="ai-alert">below minimum margin</span>' : ''}</dd>` : ''}
        ${d.slots?.offered ? `<dt>Times offered</dt><dd>${esc(d.slots.offered.map((s) => `${s.option}. ${s.label}`).join('; '))}</dd>` : ''}
        ${d.booking ? `<dt>Booked</dt><dd>${esc(d.booking.slot?.label || '')}, ServiceM8 job ${esc(d.booking.jobUuid || '')}</dd>` : ''}
        ${d.questions?.asked?.length ? `<dt>Asked the customer</dt><dd>${esc(d.questions.asked.map((q) => q.question || q.key.replace(/_/g, ' ')).join('; '))}</dd>` : ''}
        ${j.blocked_reason ? `<dt>Blocked</dt><dd>${esc(j.blocked_reason)}</dd>` : ''}
      </dl>
      ${attrs.length ? `<h3 class="ai-h2">Property assessment</h3>${table(['Attribute', 'Value', 'Status', 'Source', 'Uncertainty', 'Reliable for'], attrs.map(([k, a]) => [k.replace(/_/g, ' '), `${esc(typeof a.value === 'object' ? JSON.stringify(a.value) : a.value)} ${esc(a.unit && a.unit !== 'class' && a.unit !== 'flag' && a.unit !== 'note' ? a.unit : '')}`, a.status, a.source || '', a.uncertainty?.pct != null ? `±${a.uncertainty.pct}%` : a.uncertainty?.low != null ? `${a.uncertainty.low}–${a.uncertainty.high}` : (a.uncertainty?.reason || a.notReliableReason || ''), (a.reliableFor || []).join(', ')]))}` : ''}
      ${d.assessment?.unknowns?.length ? `<p class="ai-muted">Unknown: ${esc(d.assessment.unknowns.map((u) => u.attribute.replace(/_/g, ' ')).join(', '))}. Hidden sides of the house stay unknown unless a photo or answer establishes them.</p>` : ''}
      ${bookings.length ? `<h3 class="ai-h2">ServiceM8 bookings</h3>${table(['Crew', 'Start', 'Status', 'Activity'], bookings.map((b) => [b.staff_key, when(b.start_utc), b.status, b.servicem8_activity_uuid || b.last_error || '']))}` : ''}
      ${approvals.length ? `<h3 class="ai-h2">Approvals</h3>${table(['When', 'What', 'Status', 'Why'], approvals.map((a) => [when(a.created_at), a.title, a.status, a.reason || '']))}` : ''}
      <h3 class="ai-h2">Timeline</h3>
      <div class="ai-list">${activity.map((a) => `<div class="ai-row"><div class="ai-row-main"><div>${esc(a.summary)}</div><div class="ai-muted">${esc(a.stage.replace(/_/g, ' '))}, ${esc(a.outcome)}, ${when(a.created_at)}</div></div></div>`).join('') || '<div class="ai-row ai-muted">Nothing recorded yet</div>'}</div>
    </div>`
    host.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  // ---------- go live: readiness, crew, validation, activation ----------
  async function renderActivation(body) {
    const [r, staff, val, spend] = await Promise.all([api('/api/ai/readiness'), api('/api/ai/staff'), api('/api/ai/validation/latest'), api('/api/ai/spend')])
    const s = r.snapshot
    const run = val.runs.find((x) => x.split === 'evaluation') || null
    const services = run?.report?.services || {}
    body.innerHTML = `
      <div class="ai-callout">
        <h2 class="ai-h2" style="margin-top:0">${r.live ? 'Automatic sending is on' : 'Review before sending'}</h2>
        <p class="ai-muted">${r.live ? `Activated ${when(r.activatedAt)}. Radar sends quotes, answers, appointment offers and confirmations, and writes bookings to ServiceM8, for eligible jobs without waiting for approval. Everything else still comes to the inbox.` : 'Until an owner activates live actions, every outward step is parked in the approval inbox, whatever mode the automations are in.'}</p>
        <h3 class="ai-h2">Checklist</h3>
        <div class="ai-list">${r.items.map((i) => `<div class="ai-row"><div class="ai-row-main"><div>${i.ok ? '✓' : i.blocking ? '<span class="ai-alert">✗</span>' : '○'} ${esc(i.label)}</div>${i.ok ? '' : `<div class="ai-muted">${esc(i.fix)}${i.blocking ? '' : ' (recommended, not required)'}</div>`}</div></div>`).join('')}</div>
        <h3 class="ai-h2">What can run automatically</h3>
        <dl class="ai-dl">
          <dt>Services with demonstrated measurement accuracy</dt><dd>${esc(s.eligible.services.map((x) => SERVICES.find((y) => y[0] === x)?.[1] || x).join(', ') || 'none yet')}</dd>
          <dt>Job types</dt><dd>${esc(s.eligible.jobTypes)}</dd>
          <dt>Price caps</dt><dd>Quotes up to ${nzd(s.eligible.maxAutoQuoteInclGst)}, bookings up to ${nzd(s.eligible.maxAutoBookingValueInclGst)} incl. GST</dd>
          <dt>Confidence and uncertainty</dt><dd>Classification confidence at least ${Math.round(s.eligible.minConfidence * 100)}%; price uncertainty at most ±${esc(s.eligible.maxUncertaintyPct)}%</dd>
          <dt>Always needs your review</dt><dd>${esc(s.alwaysEscalated.map((x) => x.replace(/_/g, ' ')).join(', '))}</dd>
          <dt>Target margin</dt><dd>${Math.round((s.global.target_margin || 0) * 100)}%</dd>
          <dt>AI spend this month</dt><dd>${nzd(spend.monthNzd, 2)} of a ${nzd(spend.limitNzd)} limit</dd>
        </dl>
        <div class="ai-row-controls" style="justify-content:flex-start">
          ${r.live ? '<button class="btn ai-danger" id="ai-deactivate">Switch live actions off</button>' : `<button class="btn btn-primary" id="ai-activate" ${r.ready ? '' : 'disabled'}>Activate live actions</button>${r.ready ? '' : `<span class="ai-muted">${r.blockers.length} item${r.blockers.length === 1 ? '' : 's'} to fix first</span>`}`}
        </div>
      </div>
      <h2 class="ai-h2">Crew</h2>
      <p class="ai-muted">Choose who Radar can book and which jobs they can handle. Roof work always needs two people.</p>
      <div class="ai-toolbar"><button class="btn" id="ai-staff-import">Import staff from ServiceM8</button></div>
      ${staff.items.length ? `<div class="ai-list">${staff.items.map((p) => `<div class="ai-row" data-staff="${esc(p.staff_key)}"><div class="ai-row-main"><div class="ai-row-title">${esc(p.display_name || p.staff_key)}</div>
          <div class="ai-muted">${esc((p.skills || []).map((x) => SERVICES.find((y) => y[0] === x)?.[1] || x).join(', '))}</div></div>
          <div class="ai-row-controls"><label class="ai-switch"><input type="checkbox" data-sf="independent" ${p.independent ? 'checked' : ''}> Can lead alone</label><label class="ai-switch"><input type="checkbox" data-sf="roof_certified" ${p.roof_certified ? 'checked' : ''}> Roof</label><label class="ai-switch"><input type="checkbox" data-sf="active" ${p.active ? 'checked' : ''}> Bookable</label></div></div>`).join('')}</div>` : '<div class="ai-empty"><p>No crew profiles yet.</p><p class="ai-muted">Import staff from ServiceM8, then mark who can lead a job alone.</p></div>'}
      <h2 class="ai-h2">Measurement accuracy</h2>
      <p class="ai-muted">Add Nova properties whose measurements were checked on site. Properties are split 60/40 into development and evaluation by address; only the evaluation set counts as evidence. Tolerances: ${esc(Object.entries(val.tolerances).map(([k, v]) => `${SERVICES.find((y) => y[0] === k)?.[1] || k} ±${v}%`).join(', '))}.</p>
      ${run ? `<div class="ai-callout"><div><strong>Latest evaluation run</strong> ${when(run.finished_at)}, ${run.sample_size} properties, pipeline ${esc(run.pipeline_version)}</div>
        ${table(['Service', 'Verdict', 'Attributes'], Object.entries(services).map(([k, v]) => [SERVICES.find((y) => y[0] === k)?.[1] || k, v.verdict.replace(/_/g, ' '), v.attributes.join(', ')]))}
        ${table(['Attribute', 'n', 'Median error', 'p90 error', 'Bias', 'Within stated band', 'Verdict'], Object.entries(run.report.attributes || {}).map(([k, a]) => [k.replace(/_/g, ' '), a.n, a.medianApe == null ? '–' : a.medianApe + '%', a.p90Ape == null ? '–' : a.p90Ape + '%', a.bias == null ? '–' : a.bias, a.bandCoverage == null ? '–' : a.bandCoverage + '%', a.verdict.replace(/_/g, ' ')]))}
        ${run.report.impact ? `<p class="ai-muted">Effect on quotes (p90 absolute error): price ${esc(run.report.impact.priceP90AbsErrPct)}%, duration ${esc(run.report.impact.durationP90AbsErrPct)}%, over ${run.report.impact.n} properties.</p>` : ''}
        ${run.report.failures?.length ? `<p class="ai-alert">${run.report.failures.length} propert${run.report.failures.length === 1 ? 'y' : 'ies'} could not be assessed.</p>` : ''}
        </div>` : '<div class="ai-empty"><p>No evaluation run yet.</p><p class="ai-muted">Accuracy is unsupported until a run on the evaluation set exists. Nothing on this page claims accuracy it has not measured.</p></div>'}
      <form class="ai-qform" id="ai-val-form">
        <div class="ai-qrow"><label>Address <input name="address" required placeholder="12 Example Street, Takapuna"></label><label>Property type <select name="propertyType">${['single_storey', 'two_storey', 'split_level', 'unit', 'multi_building', 'difficult_access', 'obstructed'].map((t) => `<option value="${t}">${t.replace(/_/g, ' ')}</option>`).join('')}</select></label><label>How verified <select name="source"><option value="site_tape">Tape or wheel on site</option><option value="extension_trace_checked">Google Earth extension trace, checked on site</option><option value="council_plan">Council plans</option></select></label></div>
        <div class="ai-qrow">${[['perimeter_m', 'Perimeter (m)'], ['footprint_m2', 'Footprint (m²)'], ['storeys', 'Storeys'], ['driveway_m2', 'Driveway (m²)'], ['deck_m2', 'Deck (m²)'], ['fence_m', 'Fence (m)'], ['windows_count', 'Windows']].map(([k, l]) => `<label>${l} <input name="${k}" type="number" step="0.1" min="0"></label>`).join('')}</div>
        <div class="ai-qrow"><button class="btn btn-primary" type="submit">Add verified property</button><button class="btn" type="button" id="ai-val-run">Run evaluation</button><button class="btn" type="button" id="ai-val-dev">Run development set</button></div>
      </form>`
    body.querySelector('#ai-activate')?.addEventListener('click', async () => {
      const typed = prompt(`You are about to let Radar send quotes, answer customers, offer times and book jobs in ServiceM8 without approval, for: ${s.eligible.services.join(', ') || 'no services'}; quotes up to $${s.eligible.maxAutoQuoteInclGst}; ${s.eligible.jobTypes}.\n\nThis is recorded with your name and today's settings. Type ACTIVATE to confirm.`)
      if (typed !== 'ACTIVATE') return
      try { await post('/api/ai/activate', { enabled: true, confirm: 'ACTIVATE' }); notify('Live actions are on') } catch (e) { notify(e.message) }
      render()
    })
    body.querySelector('#ai-deactivate')?.addEventListener('click', async () => { try { await post('/api/ai/activate', { enabled: false }); notify('Live actions are off; everything goes to the inbox again') } catch (e) { notify(e.message) } render() })
    body.querySelector('#ai-staff-import').addEventListener('click', async () => { try { const r2 = await post('/api/ai/staff/import', {}); notify(`${r2.imported} staff imported`) } catch (e) { notify(e.message) } render() })
    body.querySelectorAll('[data-staff]').forEach((row) => row.querySelectorAll('[data-sf]').forEach((cb) => cb.addEventListener('change', async () => { try { await post(`/api/ai/staff/${encodeURIComponent(row.dataset.staff)}`, { [cb.dataset.sf]: cb.checked }, 'PUT') } catch (e) { notify(e.message); cb.checked = !cb.checked } })))
    const form = body.querySelector('#ai-val-form')
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const fd = new FormData(form)
      const truth = {}
      for (const k of ['perimeter_m', 'footprint_m2', 'storeys', 'driveway_m2', 'deck_m2', 'fence_m', 'windows_count']) if (fd.get(k)) truth[k] = { value: Number(fd.get(k)), source: fd.get('source') }
      try { await post('/api/ai/validation/properties', { address: fd.get('address'), propertyType: fd.get('propertyType'), truth }); notify('Property added'); render() } catch (err) { notify(err.message) }
    })
    const runSplit = (split) => async () => { notify('Running… this assesses every property in the set'); try { const r2 = await post('/api/ai/validation/run', { split }); notify(`${split} run complete: ${r2.report.sampleSize} properties`); render() } catch (e) { notify(e.message) } }
    body.querySelector('#ai-val-run').addEventListener('click', runSplit('evaluation'))
    body.querySelector('#ai-val-dev').addEventListener('click', runSplit('development'))
  }

  // ---------- activity ----------
  // ---------- operations: the background worker, its queue and measured latency ----------
  const ms = (v) => (v == null ? '—' : v < 1000 ? `${v} ms` : v < 60000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v / 60000)} min`)
  async function renderOperations(body) {
    const [st, ev, usage, tpl, objections] = await Promise.all([api('/worker/status'), api('/worker/events'), api('/ai-usage').catch(() => null), api('/templates').catch(() => null), api('/objections').catch(() => null)])
    const q = st.queue, l = st.latency
    body.innerHTML = `
      ${st.alerts.length ? `<div class="ops-alerts">${st.alerts.map((a) => `<p class="ops-alert ops-alert-${esc(a.level)}"><strong>${esc(a.code.replace(/_/g, ' '))}</strong> ${esc(a.message)}</p>`).join('')}</div>` : '<p class="ops-ok">No alerts. The worker is reporting and nothing is waiting.</p>'}
      <div class="ops-grid">
        <section class="ops-card"><h3>Background service</h3>${st.workers.length ? st.workers.map((w) => `<p><strong>${esc(w.host)}</strong> <span class="ai-muted">${esc(w.version)} · started ${esc(when(w.startedAt))} · last beat ${esc(when(w.lastBeatAt))}</span><br><span class="ai-muted">claimed ${w.stats?.claimed ?? 0} · done ${w.stats?.succeeded ?? 0} · failed ${w.stats?.failed ?? 0} · skipped ${w.stats?.skipped ?? 0}</span></p>`).join('') : '<p class="ai-muted">No worker has reported in the last hour.</p>'}</section>
        <section class="ops-card"><h3>Queue</h3><table class="ops-kv"><tr><td>Waiting</td><td>${q.pending}</td></tr><tr><td>Running</td><td>${q.running}</td></tr><tr><td>Oldest waiting</td><td>${q.oldestPendingAgeSec == null ? '—' : esc(ms(q.oldestPendingAgeSec * 1000))}</td></tr><tr><td>Needs attention</td><td>${q.dead}</td></tr><tr><td>Done (7 days)</td><td>${q.succeeded7d}</td></tr><tr><td>Skipped (7 days)</td><td>${q.skipped7d}</td></tr></table></section>
        <section class="ops-card"><h3>Processing speed</h3><table class="ops-kv"><tr><td>Lead saved → processing started (p50 / p95)</td><td>${esc(ms(l.leadSavedToProcessingStartMs.p50))} / ${esc(ms(l.leadSavedToProcessingStartMs.p95))}</td></tr><tr><td>Started within 5 s</td><td>${l.leadSavedToProcessingStartMs.within5sPct == null ? '—' : esc(l.leadSavedToProcessingStartMs.within5sPct + '%')} <span class="ai-muted">(n=${l.leadSavedToProcessingStartMs.n})</span></td></tr><tr><td>Lead saved → quote ready (p50 / p95)</td><td>${esc(ms(l.leadSavedToQuoteReadyMs.p50))} / ${esc(ms(l.leadSavedToQuoteReadyMs.p95))}</td></tr><tr><td>Quote ready within 60 s</td><td>${l.leadSavedToQuoteReadyMs.within60sPct == null ? '—' : esc(l.leadSavedToQuoteReadyMs.within60sPct + '%')} <span class="ai-muted">(n=${l.leadSavedToQuoteReadyMs.n})</span></td></tr>${Object.entries(l.stages || {}).map(([k, v]) => `<tr><td>Stage: ${esc(k)}</td><td>${esc(ms(v.avgMs))} <span class="ai-muted">avg, n=${v.n}</span></td></tr>`).join('')}</table><p class="ai-muted">${esc(l.note)}</p></section>
      </div>
      ${usage ? `<section class="ops-card"><h3>Paid AI</h3><table class="ops-kv"><tr><td>Mode</td><td>${esc(usage.provider.mode === 'none' ? 'Off: deterministic code and templates only' : 'Anthropic for unusual emails and imagery')}</td></tr><tr><td>Customer messages</td><td>${esc(usage.provider.compose === 'llm' ? 'Model-written' : 'Templates')}</td></tr><tr><td>Paid calls today</td><td>${usage.provider.paidCallsToday ?? 0}${usage.provider.maxCallsPerDay ? ` / ${usage.provider.maxCallsPerDay}` : ''}</td></tr><tr><td>Logged this month</td><td>${usage.thisMonth.calls} calls, ~$${usage.thisMonth.estNzd} NZD</td></tr></table><p class="ai-muted">${esc(usage.provider.reason || '')}</p></section>` : ''}
      ${tpl ? `<section class="ops-card"><h3>Message templates</h3><p class="ai-muted">Filled only from the saved quote, assessment and booking. Placeholders in braces must stay; an edit that leaves one out is refused.</p>
        ${tpl.items.map((t) => `<details class="ops-tpl"><summary>${esc(t.kind.replace(/_/g, ' '))}${t.override ? ' <span class="ai-muted">(edited)</span>' : ''}</summary>
          <label>Subject <input data-tpl-subject="${esc(t.kind)}" value="${esc((t.override || t.default).subject)}"></label>
          <label>Body <textarea data-tpl-body="${esc(t.kind)}" rows="10">${esc((t.override || t.default).body)}</textarea></label>
          <p class="ai-muted">Allowed: ${t.placeholders.map(esc).join(' ')}</p>
          <button class="btn ghost" data-tpl-save="${esc(t.kind)}">Save</button> <span class="ai-muted" data-tpl-status="${esc(t.kind)}"></span></details>`).join('')}</section>` : ''}
      ${objections ? `<section class="ops-card"><h3>Nova's replies to quote pushback</h3><p class="ai-muted">${esc(objections.note)} <button class="btn ghost" data-obj-sm8>Load into ServiceM8 email templates</button> <span class="ai-muted" data-obj-status></span></p>
        ${objections.items.map((o) => `<details class="ops-tpl"><summary>${esc(o.label)}${o.hot ? ' <span class="ai-alert">hot lead: call, no email</span>' : ''}</summary>${o.reply ? `<p class="ai-muted">${esc(o.reply.subject)}</p><pre class="ai-prompt-pre">${esc(o.reply.body)}</pre>` : '<p class="ai-muted">No email. You get a call prompt in Approvals.</p>'}</details>`).join('')}</section>` : ''}
      <section class="ops-card"><h3>Recent lead events</h3>
        <p><button class="btn ghost" data-ops-sweep>Check for missed leads</button></p>
        <div class="ai-table"><table><thead><tr><th>When</th><th>Source</th><th>Origin</th><th>State</th><th>Attempts</th><th>Detail</th><th></th></tr></thead><tbody>
        ${ev.items.map((e) => `<tr><td>${esc(when(e.created_at))}</td><td>${esc(e.source || '')}</td><td>${esc(e.origin)}</td><td><span class="ops-pill ops-pill-${esc(e.state)}">${esc(e.state)}${e.state === 'failed' && e.attempts >= st.maxAttempts ? ' (stopped)' : ''}</span></td><td>${e.attempts}</td><td class="ai-muted">${esc(e.last_error || e.skip_reason || (e.journey_id ? 'journey ' + e.journey_id.slice(0, 8) : ''))}</td><td>${['failed', 'skipped'].includes(e.state) ? `<button class="btn ghost" data-ops-retry="${esc(e.id)}">Retry</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="ai-muted">No lead events yet.</td></tr>'}
        </tbody></table></div></section>`
    body.querySelector('[data-ops-sweep]').addEventListener('click', async () => { await post('/worker/sweep'); render() })
    body.querySelectorAll('[data-tpl-save]').forEach((b) => b.addEventListener('click', async () => {
      const kind = b.dataset.tplSave, status = body.querySelector(`[data-tpl-status="${kind}"]`)
      status.textContent = 'Saving…'
      try { await post(`/templates/${encodeURIComponent(kind)}`, { subject: body.querySelector(`[data-tpl-subject="${kind}"]`).value, body: body.querySelector(`[data-tpl-body="${kind}"]`).value }, 'PUT'); status.textContent = 'Saved' } catch (e) { status.textContent = e.message }
    }))
    body.querySelectorAll('[data-ops-retry]').forEach((b) => b.addEventListener('click', async () => { await post(`/worker/events/${encodeURIComponent(b.dataset.opsRetry)}/retry`); render() }))
    body.querySelector('[data-obj-sm8]')?.addEventListener('click', async (e) => {
      const st = body.querySelector('[data-obj-status]'); e.target.disabled = true; st.textContent = 'Loading into ServiceM8…'
      try { const { results } = await post('/objections/servicem8'); const ok = results.filter((r) => r.ok).length; st.textContent = `${ok} of ${results.length} templates saved in ServiceM8 (Settings → Email Templates, named "Nova reply: …").${ok < results.length ? ' Failed: ' + results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.error}`).join('; ') : ''}` } catch (err) { st.textContent = err.message }
      e.target.disabled = false
    })
  }

  // ---------- the prompt box: fixed-rule reading of a request; messages only ever become approval items ----------
  function wirePrompt(form) {
    const input = form.querySelector('#ai-prompt-text'), out = form.querySelector('#ai-prompt-result')
    const show = (html) => { out.hidden = false; out.innerHTML = html }
    const renderResult = (r) => {
      const findings = r.findings?.length ? `<ul class="ai-prompt-findings">${r.findings.map((f) => `<li class="${f.ok ? 'ok' : 'no'}"><strong>${esc(f.booking)}</strong> <span class="ai-muted">${esc(f.detail || '')}</span></li>`).join('')}</ul>` : ''
      const warnings = r.warnings?.length ? `<ul class="ai-prompt-warnings">${r.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''
      const help = r.help ? `<ul class="ai-prompt-help">${r.help.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>` : ''
      const proposals = r.proposals?.length ? `<div class="ai-prompt-proposals"><h4>${r.proposals.length} message${r.proposals.length === 1 ? '' : 's'} drafted in Nova's voice. Nothing is sent until you approve it.</h4>
        ${r.proposals.map((p, i) => `<details class="ai-prompt-draft"><summary><label><input type="checkbox" data-pick="${i}" checked> ${esc(p.title)}</label> <span class="ai-muted">to ${esc(p.to)}</span></summary><p class="ai-muted">${esc(p.subject)}</p><pre>${esc(p.bodyText)}</pre>${p.move ? `<p class="ai-muted">Approving sends the ask only. <button class="btn ghost" type="button" data-move="${i}">Move it in ServiceM8 now</button></p>` : ''}</details>`).join('')}
        <p><button class="btn btn-primary" type="button" data-propose>Add the ticked messages to Approvals</button> <span class="ai-muted" data-propose-status></span></p></div>` : ''
      show(`<p class="ai-prompt-summary">${esc(r.summary)}</p>${findings}${warnings}${help}${proposals}`)
      out.querySelector('[data-propose]')?.addEventListener('click', async (e) => {
        const picked = [...out.querySelectorAll('[data-pick]:checked')].map((c) => r.proposals[Number(c.dataset.pick)])
        const st = out.querySelector('[data-propose-status]')
        if (!picked.length) { st.textContent = 'Tick at least one message.'; return }
        e.target.disabled = true; st.textContent = 'Adding…'
        try { const res = await post('/api/ai/command/propose', { proposals: picked }); st.textContent = `${res.items.filter((x) => !x.duplicate).length} added to Approvals${res.items.some((x) => x.duplicate) ? ' (some were already there)' : ''}.`; invalidate(); if (state.tab === 'approvals') render() } catch (err) { st.textContent = err.message; e.target.disabled = false }
      })
      out.querySelectorAll('[data-move]').forEach((b) => b.addEventListener('click', async () => {
        const p = r.proposals[Number(b.dataset.move)]
        if (!confirm(`Move this booking in ServiceM8 to ${p.move.startUtc ? new Date(p.move.startUtc).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland', weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' }) : 'the new time'}? The customer has not agreed yet unless they replied.`)) return
        b.disabled = true
        try { const res = await post('/api/ai/command/move', p.move); b.textContent = `Moved to ${res.label}`; notify('Booking moved in ServiceM8') } catch (err) { b.disabled = false; notify(err.message) }
      }))
    }
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const text = input.value.trim(); if (!text) return
      show('<p class="ai-muted">Checking…</p>')
      try { renderResult(await post('/api/ai/command', { text })) } catch (err) { show(`<p class="ai-alert">${esc(err.message)}</p>`) }
    })
    form.querySelector('#ai-prompt-help').addEventListener('click', async () => { try { const { help } = await api('/api/ai/command/help'); renderResult({ summary: 'Here is what the prompt box understands. It reads your request with fixed rules, checks the schedule, forecast and ServiceM8, and drafts messages for approval.', help }) } catch (err) { show(`<p class="ai-alert">${esc(err.message)}</p>`) } })
  }

  // ---------- time on jobs ----------
  async function renderJobTime(body) {
    const r = await api('/api/ai/job-time')
    const t = r.totals, hm = (m) => (m == null ? '—' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`)
    body.innerHTML = `
      <div class="ai-callout"><strong>Where this comes from.</strong> ServiceM8 tells us when a crew member checks in and out of a job on site (${r.events.checkins} arrivals, ${r.events.checkouts} departures in this period). When tracking is on, Radar also saves each crew member's last-known position every five minutes and counts time within 150 m of the job address${r.events.lastLocationAt ? ` (last position ${esc(when(r.events.lastLocationAt))})` : ''}. Scheduled time is the ServiceM8 booking; nothing here is an estimate.</div>
      <div class="ai-toolbar"><label class="ai-switch"><input type="checkbox" id="ai-track" ${r.tracking ? 'checked' : ''} ${r.servicem8 ? '' : 'disabled'}> Save crew positions from ServiceM8 (every 5 min)</label><span class="ai-muted">${r.servicem8 ? 'Positions come from the ServiceM8 app on each phone. Staff see this in ServiceM8 already; TurnKey keeps only the last-known point per poll.' : 'ServiceM8 is not connected.'}</span></div>
      <div class="ai-metrics">
        ${metric('Jobs in the last 14 days', t.jobs, false)}
        ${metric('With measured time', t.measured, false, `${t.fromCheckins} from check-ins, ${t.fromLocations} from positions`)}
        ${metric('Actual vs booked', t.avgVariancePct == null ? '—' : (t.avgVariancePct > 0 ? '+' : '') + t.avgVariancePct + '%', false, 'Average over measured jobs')}
      </div>
      ${r.crew?.length ? `<h2 class="ai-h2">Crew now</h2><div class="ai-list">${r.crew.map((c) => `<div class="ai-row"><div class="ai-row-main"><div class="ai-row-title">${esc(c.name)}</div><div class="ai-muted">${c.lat ? `Last position ${esc(when(c.at))}${c.navigatingTo ? ', heading to a job' : ''} · <a href="https://www.google.com/maps/@?api=1&map_action=map&center=${c.lat},${c.lng}&zoom=15" target="_blank" rel="noopener">map</a>` : 'No position reported'}</div></div></div>`).join('')}</div>` : ''}
      <h2 class="ai-h2">Jobs</h2>
      ${r.jobs.length ? `<div class="ai-table"><table><thead><tr><th>Job</th><th>Day</th><th>Booked</th><th>Actual</th><th>Labour</th><th>Crew</th><th>Source</th></tr></thead><tbody>
        ${r.jobs.map((j) => `<tr><td><strong>${esc(j.title)}</strong><br><span class="ai-muted">${esc(j.address)}</span></td><td>${esc(when(j.dayStartUtc))}</td><td>${hm(j.scheduledMin)}</td><td>${hm(j.actual.elapsedMin)}${j.variancePct != null ? ` <span class="${j.variancePct > 15 ? 'ai-alert' : 'ai-muted'}">(${j.variancePct > 0 ? '+' : ''}${j.variancePct}%)</span>` : ''}${j.actual.open ? ' <span class="ai-muted">(still on site)</span>' : ''}</td><td>${hm(j.actual.labourMin)}</td><td>${j.actual.crew || j.staff.length || '—'}</td><td class="ai-muted">${j.actual.source === 'checkin' ? 'Check-ins' : j.actual.source === 'location' ? 'Positions' : j.actual.source === 'mixed' ? 'Both' : 'Not measured'}</td></tr>`).join('')}
      </tbody></table></div>` : '<div class="ai-empty"><p>No ServiceM8 bookings in the last 14 days.</p></div>'}
      <p class="ai-muted">Measured times feed the job-time learning once enough jobs have them (see Learning).</p>`
    body.querySelector('#ai-track')?.addEventListener('change', async (e) => { try { await post('/api/ai/job-time/settings', { trackCrewLocation: e.target.checked }, 'PUT'); notify(e.target.checked ? 'Crew positions will be saved every 5 minutes' : 'Position tracking off') } catch (err) { e.target.checked = !e.target.checked; notify(err.message) } })
  }

  const FEED_LABELS = { quote: 'Quotes', email: 'Emails', text: 'Texts', followup: 'Follow-ups', booking: 'Bookings', radar: 'Radar' }
  const FEED_ONE = { quote: 'Quote', email: 'Email', text: 'Text', followup: 'Follow-up', booking: 'Booking', radar: 'Radar' }
  async function renderActivity(body) {
    const params = new URLSearchParams({ days: state.activityDays || '7', limit: '400' })
    if (state.activityType) params.set('type', state.activityType)
    if (state.activityFilter) params.set('automation', state.activityFilter)
    if (state.activityQ) params.set('q', state.activityQ)
    const { items, counts, total, sources } = await api(`/api/ai/activity/feed?${params}`)
    const names = Object.fromEntries((automationsCache?.automations || []).map((a) => [a.key, a.label]))
    const chip = (k, label, n) => `<button type="button" class="ai-feed-chip" data-type="${esc(k)}" aria-pressed="${(state.activityType || '') === k}">${esc(label)}${n != null ? ` <span>${esc(n)}</span>` : ''}</button>`
    const day = (iso) => new Date(iso).toLocaleDateString('en-NZ', { timeZone: 'Pacific/Auckland', weekday: 'long', day: 'numeric', month: 'long' })
    const time = (iso) => new Date(iso).toLocaleTimeString('en-NZ', { timeZone: 'Pacific/Auckland', hour: 'numeric', minute: '2-digit' })
    const groups = []
    for (const it of items) { const d = day(it.at); if (!groups.length || groups[groups.length - 1][0] !== d) groups.push([d, []]); groups[groups.length - 1][1].push(it) }
    const who = (it) => esc(it.direction === 'inbound' ? `From ${it.actor || 'Customer'}` : it.actor || 'Team')
    const row = (it) => `<article class="ai-row ai-feed-row" data-kind="${esc(it.type)}">
        <time class="ai-feed-time" datetime="${esc(it.at)}">${esc(time(it.at))}</time>
        <div class="ai-row-main">
          <div class="ai-feed-meta"><span class="ai-feed-kind">${esc(FEED_ONE[it.type] || it.type)}</span>${it.direction ? `<span class="ai-muted">${it.direction === 'inbound' ? 'Received' : 'Sent'}</span>` : ''}${it.outcome === 'failed' ? '<span class="ai-alert">Failed</span>' : it.outcome === 'escalated' ? '<span class="ai-alert">Needs review</span>' : ''}</div>
          <h4 class="ai-row-title">${esc(it.title)}</h4>
          ${it.job?.customer || it.job?.number ? `<p class="ai-feed-customer">${esc(it.job.customer || 'Customer')}${it.job.number ? ` <span class="ai-muted">Job #${esc(it.job.number)}</span>` : ''}</p>` : ''}
          ${it.job?.address ? `<p class="ai-feed-address">${esc(it.job.address)}</p>` : ''}
          ${it.text ? (it.text.length > 160 ? `<details class="ai-feed-message"><summary>Read message</summary><p class="ai-feed-text">${esc(it.text)}</p></details>` : `<p class="ai-feed-text">${esc(it.text)}</p>`) : ''}
          <p class="ai-feed-by">${who(it)}${it.to ? ` to ${esc(it.to)}` : ''}${it.source === 'servicem8' || it.actor !== 'Radar' ? `<span>${it.source === 'servicem8' ? 'ServiceM8' : 'Radar'}</span>` : ''}</p>
        </div>
        ${it.job?.uuid ? `<div class="ai-row-controls"><a class="btn" target="_blank" rel="noopener" href="https://go.servicem8.com/OpenJob/${encodeURIComponent(it.job.uuid)}" aria-label="Open ServiceM8 job${it.job.number ? ` ${esc(it.job.number)}` : ''}">Open job</a></div>` : ''}
      </article>`
    const notes = []
    if (sources?.text && sources.text !== 'ok') notes.push(`Texts: ${sources.text}. Texts sent from the ServiceM8 app still show on each job's diary.`)
    if (sources?.email && sources.email !== 'ok') notes.push(`ServiceM8 emails: ${sources.email}.`)
    body.innerHTML = `
      <div class="ai-toolbar ai-feed-toolbar">
        <div class="ai-feed-chips" role="group" aria-label="Show">${chip('', 'All', total)}${Object.keys(FEED_LABELS).map((k) => chip(k, FEED_LABELS[k], counts?.[k] ?? 0)).join('')}</div>
        <label>Period <select id="ai-act-days">${[['1', 'Today and yesterday'], ['7', 'Last 7 days'], ['14', 'Last 14 days'], ['30', 'Last 30 days'], ['60', 'Last 60 days']].map(([v, l]) => `<option value="${v}" ${v === (state.activityDays || '7') ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <form id="ai-act-search" class="ai-feed-search" role="search"><input type="search" id="ai-act-q" placeholder="Search name, address, job # or text" value="${esc(state.activityQ || '')}" aria-label="Search activity"><button class="btn" type="submit">Search</button></form>
        ${state.activityFilter ? `<button type="button" class="btn" id="ai-act-clear">${esc(names[state.activityFilter] || state.activityFilter)} only · show everything</button>` : ''}
      </div>
      <div class="ai-feed-caption"><p role="status">${items.length} activity record${items.length === 1 ? '' : 's'} shown${state.activityQ ? ` for “${esc(state.activityQ)}”` : ''}</p><p>Times shown in New Zealand time. Activity counts are events, not unique jobs or sales.</p></div>
      ${notes.length ? `<details class="ai-feed-coverage"><summary>Some activity is unavailable</summary>${notes.map((n) => `<p class="ai-muted ai-feed-note">${esc(n)}</p>`).join('')}</details>` : ''}
      ${items.length ? groups.map(([d, list]) => `<h3 class="ai-h2 ai-feed-day">${esc(d)}</h3><div class="ai-list">${list.map(row).join('')}</div>`).join('')
        : '<div class="ai-empty"><p>No activity matches these filters.</p><p class="ai-muted">Quotes, emails, texts, follow-ups and bookings show up here as they happen, from Radar, the team and customers.</p></div>'}`
    body.querySelectorAll('.ai-feed-chip').forEach((b) => b.addEventListener('click', (e) => changeFilter(e, 'activityType', state.activityType || '', b.dataset.type || null)))
    body.querySelector('#ai-act-days').addEventListener('change', (e) => changeFilter(e, 'activityDays', state.activityDays || '7', e.target.value))
    body.querySelector('#ai-act-search').addEventListener('submit', (e) => { e.preventDefault(); changeFilter(e, 'activityQ', state.activityQ || '', body.querySelector('#ai-act-q').value.trim()) })
    body.querySelector('#ai-act-clear')?.addEventListener('click', (e) => changeFilter(e, 'activityFilter', state.activityFilter || '', null))
  }

  // ---------- machine learning ----------
  async function renderMl(body) {
    const s = await api('/api/ai/ml/summary')
    const c = s.counts
    const durModels = s.models.filter((m) => m.model_kind === 'duration')
    body.innerHTML = `
      <div class="ai-toolbar"><button class="btn btn-primary" id="ai-import">Import ServiceM8 history</button><button class="btn" id="ai-train">Improve time estimates</button><button class="btn" id="ai-train-p">Save pricing snapshot</button></div>
      <div class="ai-metrics">
        ${metric('Price lines for training', c.pricingLines, false, `${c.pricingNeedsReview} need review`)}
        ${metric('Completed jobs imported', c.durationJobs, false)}
        ${metric('Jobs with verified times', c.verifiedDuration, false, c.verifiedDuration < 12 ? 'Needs 12+ to train' : 'Used for training')}
        ${metric('Jobs with scheduled times only', c.scheduledOnly, false, 'Not used: bookings are not actual times')}
      </div>
      ${c.verifiedDuration < 12 ? '<div class="ai-callout"><strong>Duration predictions are planning estimates for now.</strong> ServiceM8 holds bookings and invoice times, not actual start and finish times. Log start and finish in the Staff work log (or ServiceM8 check-in) on each job and Radar will start learning real durations.</div>' : ''}
      <h2 class="ai-h2">Predicted vs actual job duration</h2>${chartScatter(s.predictedVsActual)}
      <h2 class="ai-h2">Prediction error over time</h2>${chartLine(s.predictedVsActual.map((p) => ({ x: p.at, y: Number(p.errorPct) })), '% error')}
      <h2 class="ai-h2">Quoting error over time</h2>${chartLine(s.quotingErrors.map((p) => ({ x: p.at, y: Number(p.errorPct) })), '% error')}
      <h2 class="ai-h2">Historical pricing by service</h2>${chartBars(s.pricingByService.map((p) => ({ label: p.label, value: p.monthly.at(-1)?.median, n: p.n })), (v) => nzd(v), 'Latest monthly median, ex GST')}
      <h2 class="ai-h2">Quote acceptance by price band</h2>${s.acceptanceByPrice.available ? chartBars(s.acceptanceByPrice.bands.map((b) => ({ label: b.label, value: b.rate == null ? null : b.rate * 100, n: b.n })), (v) => Math.round(v) + '%', s.acceptanceByPrice.caveat) : empty(`Needs ${s.acceptanceByPrice.required} decided quotes with reliable prices (have ${s.acceptanceByPrice.decided}).`)}
      <h2 class="ai-h2">Average revenue per labour hour</h2>${empty('Needs verified job times joined to invoice values.')}
      <h2 class="ai-h2">Estimate versions</h2>
      ${s.models.length ? `<div class="ai-list">${s.models.map((m) => `<div class="ai-row"><div class="ai-row-main"><div class="ai-row-title">${esc(m.model_kind)} v${m.version}, ${esc(m.algorithm)}</div><div class="ai-muted">${esc(m.status)}, trained on ${m.train_count}, tested on ${m.holdout_count} unseen. ${m.metrics?.holdout?.labour ? `Average error ${m.metrics.holdout.labour.mae} min (${m.metrics.holdout.labour.mape}%).` : ''} ${esc(when(m.created_at))}</div>${m.notes ? `<div class="ai-muted">${esc(m.notes)}</div>` : ''}</div>${m.status !== 'active' && m.model_kind === 'duration' && m.status !== 'rejected' ? `<div class="ai-row-controls"><button class="btn" data-promote="${esc(m.id)}">${m.status === 'retired' ? 'Roll back to this' : 'Activate'}</button></div>` : ''}</div>`).join('')}</div>` : empty('No models trained yet. The planning estimate from Pricing & costs is in use.')}
      ${durModels.length > 1 ? `<h2 class="ai-h2">Model accuracy by version</h2>${chartBars(durModels.slice().reverse().filter((m) => m.metrics?.holdout?.labour).map((m) => ({ label: 'v' + m.version, value: m.metrics.holdout.labour.mae, n: m.holdout_count })), (v) => Math.round(v) + ' min', 'Average error on unseen jobs (lower is better)')}` : ''}`
    body.querySelector('#ai-import').addEventListener('click', async (e) => { e.target.disabled = true; try { await post('/api/ai/ml/import'); notify('Import started. Progress appears in Activity.') } catch (err) { notify(err.message) } e.target.disabled = false })
    body.querySelector('#ai-train').addEventListener('click', async () => { try { const r = await post('/api/ai/ml/train', { kind: 'duration' }); notify(r.message || 'Trained') } catch (err) { notify(err.message) } render() })
    body.querySelector('#ai-train-p').addEventListener('click', async () => { try { await post('/api/ai/ml/train', { kind: 'pricing' }); notify('Pricing snapshot saved') } catch (err) { notify(err.message) } render() })
    body.querySelectorAll('[data-promote]').forEach((b) => b.addEventListener('click', async () => { try { await post(`/api/ai/ml/models/${b.dataset.promote}/promote`); notify('Model activated') } catch (err) { notify(err.message) } render() }))
    wireTooltips(body)
  }
  const empty = (msg) => `<div class="ai-empty ai-empty-chart"><p class="ai-muted">${esc(msg)}</p></div>`

  // ---------- charts: single series, brand teal, hover tooltips, table view ----------
  const W = 640, H = 220, P = { l: 48, r: 16, t: 12, b: 32 }
  function axisTicks(min, max, n = 4) { const step = (max - min) / n || 1; return Array.from({ length: n + 1 }, (_, i) => min + i * step) }
  function table(headers, rows) { return `<details class="ai-table"><summary>Show as table</summary><table><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></details>` }
  function chartScatter(points) {
    const pts = points.filter((p) => Number.isFinite(p.predicted) && Number.isFinite(p.actual))
    if (pts.length < 3) return empty('Appears once at least 3 completed jobs have both a prediction and a recorded actual time.')
    const max = Math.max(...pts.flatMap((p) => [p.predicted, p.actual])) * 1.1
    const x = (v) => P.l + (v / max) * (W - P.l - P.r), y = (v) => H - P.b - (v / max) * (H - P.t - P.b)
    const ticks = axisTicks(0, max)
    return `<figure class="ai-chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Predicted versus actual duration for ${pts.length} jobs">
      ${ticks.map((t) => `<line x1="${P.l}" x2="${W - P.r}" y1="${y(t)}" y2="${y(t)}" class="ai-grid"/><text x="${P.l - 6}" y="${y(t) + 4}" class="ai-axis" text-anchor="end">${Math.round(t)}</text>`).join('')}
      <line x1="${x(0)}" y1="${y(0)}" x2="${x(max)}" y2="${y(max)}" class="ai-ref"/><text x="${x(max) - 4}" y="${y(max) + 14}" class="ai-axis" text-anchor="end">Perfect prediction</text>
      ${pts.map((p) => `<circle cx="${x(p.predicted)}" cy="${y(p.actual)}" r="5" class="ai-dot" data-tip="Predicted ${mins(p.predicted)}, actual ${mins(p.actual)}"/>`).join('')}
      <text x="${(W + P.l) / 2}" y="${H - 4}" class="ai-axis" text-anchor="middle">Predicted minutes</text></svg>
      <figcaption class="ai-muted">Actual minutes (up) against predicted minutes (across).</figcaption>
      ${table(['Predicted', 'Actual', 'Error'], pts.map((p) => [mins(p.predicted), mins(p.actual), (p.errorPct ?? '–') + '%']))}</figure>`
  }
  function chartLine(points, unit) {
    const pts = points.filter((p) => Number.isFinite(p.y) && p.x).sort((a, b) => Date.parse(a.x) - Date.parse(b.x))
    if (pts.length < 3) return empty('Appears once at least 3 outcomes have been recorded.')
    const t0 = Date.parse(pts[0].x), t1 = Date.parse(pts.at(-1).x) || t0 + 1
    const lo = Math.min(0, ...pts.map((p) => p.y)), hi = Math.max(0, ...pts.map((p) => p.y)) || 1
    const x = (t) => P.l + ((t - t0) / (t1 - t0 || 1)) * (W - P.l - P.r), y = (v) => H - P.b - ((v - lo) / (hi - lo || 1)) * (H - P.t - P.b)
    const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(Date.parse(p.x)).toFixed(1)},${y(p.y).toFixed(1)}`).join('')
    return `<figure class="ai-chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(unit)} over time, ${pts.length} points">
      ${axisTicks(lo, hi).map((t) => `<line x1="${P.l}" x2="${W - P.r}" y1="${y(t)}" y2="${y(t)}" class="ai-grid"/><text x="${P.l - 6}" y="${y(t) + 4}" class="ai-axis" text-anchor="end">${Math.round(t)}</text>`).join('')}
      <line x1="${P.l}" x2="${W - P.r}" y1="${y(0)}" y2="${y(0)}" class="ai-ref"/>
      <path d="${path}" class="ai-line"/>
      ${pts.map((p) => `<circle cx="${x(Date.parse(p.x))}" cy="${y(p.y)}" r="8" class="ai-hit" data-tip="${esc(when(p.x))}: ${p.y > 0 ? '+' : ''}${Math.round(p.y)}${esc(unit.startsWith('%') ? '%' : '')}"/>`).join('')}
    </svg>${table(['When', unit], pts.map((p) => [when(p.x), Math.round(p.y)]))}</figure>`
  }
  function chartBars(rows, fmt, caption) {
    const data = rows.filter((r) => Number.isFinite(r.value))
    if (!data.length) return empty('No data yet. Import ServiceM8 history first.')
    const rowH = 32, h = data.length * rowH + 8, max = Math.max(...data.map((d) => d.value)) || 1, lw = 170
    const x = (v) => (v / max) * (W - lw - 90)
    return `<figure class="ai-chart"><svg viewBox="0 0 ${W} ${h}" role="img" aria-label="${esc(caption)}">
      ${data.map((d, i) => `<text x="${lw - 8}" y="${i * rowH + 21}" class="ai-axis" text-anchor="end">${esc(d.label)}</text>
        <path d="M${lw},${i * rowH + 6}h${Math.max(0, x(d.value) - 4)}a4,4 0 0 1 4,4v12a4,4 0 0 1 -4,4h-${Math.max(0, x(d.value) - 4)}z" class="ai-bar" data-tip="${esc(d.label)}: ${esc(fmt(d.value))} (${d.n} records)"/>
        <text x="${lw + x(d.value) + 6}" y="${i * rowH + 21}" class="ai-axis">${esc(fmt(d.value))}</text>`).join('')}
    </svg><figcaption class="ai-muted">${esc(caption)}</figcaption>${table(['', 'Value', 'Records'], data.map((d) => [d.label, fmt(d.value), d.n]))}</figure>`
  }
  function wireTooltips(host) {
    let tip = document.getElementById('ai-tip')
    if (!tip) { tip = document.createElement('div'); tip.id = 'ai-tip'; tip.className = 'ai-tip'; tip.hidden = true; document.body.appendChild(tip) }
    host.querySelectorAll('[data-tip]').forEach((m) => {
      m.addEventListener('mouseenter', () => { tip.textContent = m.dataset.tip; tip.hidden = false })
      m.addEventListener('mousemove', (e) => { tip.style.left = e.clientX + 12 + 'px'; tip.style.top = e.clientY + 12 + 'px' })
      m.addEventListener('mouseleave', () => { tip.hidden = true })
    })
  }

  // ---------- quote check ----------
  function renderQuote(body) {
    body.innerHTML = `
      <p class="ai-muted">Enter measured quantities to see the AI recommendation next to your configured pricing. This doesn't create or send a quote.</p>
      <form id="ai-q" class="ai-qform">
        <div id="ai-q-lines"></div>
        <button type="button" class="btn" id="ai-q-add">Add service</button>
        <div class="ai-qrow">
          <label>Storeys <select name="storeys">${[1, 2, 3].map((n) => `<option>${n}</option>`).join('')}</select></label>
          <label>Access <select name="access"><option value="standard">Standard</option><option value="easy">Easy</option><option value="hard">Difficult</option></select></label>
          <label>Crew <select name="crew"><option>1</option><option selected>2</option><option>3</option></select></label>
          <label>Owners on the job <select name="ownerCrew"><option>0</option><option selected>1</option><option>2</option></select></label>
          <label>Round trip km <input name="travelKm" type="number" min="0" step="1" placeholder="Default"></label>
        </div>
        <button class="btn btn-primary">Get recommendation</button>
      </form>
      <div id="ai-q-out"></div>`
    const lines = body.querySelector('#ai-q-lines')
    const addLine = (svc = 'house_wash') => {
      const d = document.createElement('div'); d.className = 'ai-qrow ai-qline'
      d.innerHTML = `<label>Service <select name="service">${SERVICES.map(([k, l]) => `<option value="${k}" ${k === svc ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        <label>Quantity <input name="quantity" type="number" min="0" step="0.1" required></label><span class="ai-muted" data-unit></span>
        <button type="button" class="btn" data-remove aria-label="Remove service">Remove</button>`
      const unit = () => { d.querySelector('[data-unit]').textContent = SERVICES.find((s) => s[0] === d.querySelector('select').value)[2] }
      d.querySelector('select').addEventListener('change', unit); unit()
      d.querySelector('[data-remove]').addEventListener('click', () => d.remove())
      lines.appendChild(d)
    }
    addLine()
    body.querySelector('#ai-q-add').addEventListener('click', () => addLine('driveway'))
    body.querySelector('#ai-q').addEventListener('submit', async (e) => {
      e.preventDefault()
      const f = new FormData(e.target)
      const req = {
        lines: [...lines.querySelectorAll('.ai-qline')].map((r) => ({ service: r.querySelector('select').value, quantity: Number(r.querySelector('input').value) })),
        storeys: Number(f.get('storeys')), access: f.get('access'), crew: Number(f.get('crew')), ownerCrew: Number(f.get('ownerCrew')),
        travelKm: f.get('travelKm') ? Number(f.get('travelKm')) : undefined,
      }
      const out = body.querySelector('#ai-q-out')
      out.innerHTML = '<p class="ai-muted">Calculating…</p>'
      try { out.innerHTML = quoteResult(await post('/api/ai/quote/recommend', req)) } catch (err) { out.innerHTML = `<p class="ai-alert">${esc(err.message)}</p>` }
    })
  }
  function quoteResult(r) {
    const q = r.quote, d = r.duration
    return `<div class="ai-quote">
      <div class="ai-quote-panel">
        <h2 class="ai-h2">Recommendation</h2>
        <table class="ai-qtable"><tbody>
          ${q.lines.map((l, i) => `<tr><td>${esc(l.label)}${l.quantity ? `, ${esc(l.quantity)}` : ''}</td><td>${l.historicalExGst == null ? '–' : nzd(l.historicalExGst, 2)}</td><td class="ai-muted">${esc(r.historical.estimates[i].basis)}</td></tr>`).join('')}
          <tr><td>Subtotal</td><td>${nzd(q.subtotalExGst, 2)}</td><td></td></tr>
          ${q.packageDiscountExGst ? `<tr><td>Package discount</td><td>-${nzd(q.packageDiscountExGst, 2)}</td><td></td></tr>` : ''}
          <tr class="ai-strong"><td>Recommended, excl GST</td><td>${nzd(q.recommendedExGst, 2)}</td><td></td></tr>
          <tr><td>GST</td><td>${nzd(q.gst, 2)}</td><td></td></tr>
          <tr class="ai-strong"><td>Customer total</td><td>${nzd(q.customerTotalInclGst, 2)}</td><td></td></tr>
        </tbody></table>
        <dl class="ai-dl">
          <dt>Minimum at ${Math.round(q.targetMargin * 100)}% margin</dt><dd>${nzd(q.minimumExGst, 2)} excl GST</dd>
          <dt>Suggested range</dt><dd>${nzd(q.suggestedRangeExGst[0])} to ${nzd(q.suggestedRangeExGst[1])} excl GST</dd>
          <dt>Estimated job cost</dt><dd>${nzd(q.estimatedCost, 2)}</dd>
          <dt>Estimated profit</dt><dd>${nzd(q.estimatedProfit, 2)}, ${Math.round(q.operatingMargin * 1000) / 10}% operating margin, ${Math.round(q.contributionMargin * 1000) / 10}% contribution margin</dd>
          <dt>Pricing confidence</dt><dd>${esc(r.pricingConfidence)}</dd>
          <dt>Acceptance likelihood</dt><dd>${r.acceptance.available === false ? esc(r.acceptance.reason) : `${Math.round(r.acceptance.rate * 100)}% historically in this band (${r.acceptance.n} quotes). ${esc(r.acceptance.caveat)}`}</dd>
          <dt>Your Quote Builder today</dt><dd>${nzd(r.configured.recommendedInclGst)} incl GST recommended, ${nzd(r.configured.rateCardInclGst)} on the rate card</dd>
        </dl>
        ${q.reasons.length ? `<ul class="ai-reasons">${q.reasons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
        ${q.costAssumptions.length ? `<p class="ai-muted">Cost assumptions: ${esc(q.costAssumptions.join('; '))}.</p>` : ''}
      </div>
      <div class="ai-quote-panel">
        <h2 class="ai-h2">Duration</h2>
        <dl class="ai-dl">
          <dt>Estimated time on site</dt><dd>${mins(d.elapsedMin)} (${mins(d.range.elapsedLow)} to ${mins(d.range.elapsedHigh)}, ${esc(d.range.coverage)} range)</dd>
          <dt>Recommended booking</dt><dd>${mins(d.recommendedBookingMin)}</dd>
          <dt>Crew</dt><dd>${d.crew}, ${mins(d.labourMin)} labour</dd>
          ${d.perService ? d.perService.map((p) => `<dt>${esc(SERVICES.find((s) => s[0] === p.service)?.[1] || p.service)}</dt><dd>${mins(p.elapsedMin)}</dd>`).join('') : ''}
          ${d.setupElapsedMin != null ? `<dt>Setup and pack-down</dt><dd>${mins(d.setupElapsedMin)}</dd>` : ''}
          ${d.combinedSavingMin ? `<dt>Combined service saving</dt><dd>-${mins(d.combinedSavingMin)}</dd>` : ''}
          <dt>Confidence</dt><dd>${esc(d.confidence)}${d.isPlanningEstimate ? ', planning estimate from Pricing & costs (not yet learned from real job times)' : ''}</dd>
        </dl>
        ${d.factors.length ? `<ul class="ai-reasons">${d.factors.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      </div>
      ${r.comparables.length ? `<div class="ai-quote-panel ai-wide"><h2 class="ai-h2">Comparable past jobs</h2>${table(['Date', 'Service', 'Size', 'Price excl GST', 'Accepted'], r.comparables.map((c) => [c.date, c.service, c.quantity ?? 'not measured', nzd(c.priceExGst, 2), c.accepted == null ? '–' : c.accepted ? 'Yes' : 'No']))}</div>` : ''}
    </div>`
  }

  /** Notification links: ?tab=chat&c=<conversation> (the app strips ?open=ai already). */
  function deepLink() {
    try {
      const url = new URL(location.href), tab = url.searchParams.get('tab'), c = url.searchParams.get('c')
      if (!tab && !c) return
      if (tab && TAB_INFO[tab]) state.tab = tab
      if (c && root.TK_RADAR_CHAT) { state.tab = 'chat'; root.TK_RADAR_CHAT.openConversation(c) }
      url.searchParams.delete('tab'); url.searchParams.delete('c')
      history.replaceState(null, '', url.pathname + url.search + url.hash)
    } catch { /* keep the current tab */ }
  }

  root.TK_AI_DASHBOARD = { render, reset, refresh, open: (tab = 'chat') => navigate(TAB_INFO[tab] ? tab : 'chat') }
  root.addEventListener('turnkey:business-ready', () => {
    ensureScope(); warm()
    clearInterval(refreshTimer)
    refreshTimer = setInterval(() => { if(!document.hidden && el()?.classList.contains('active')) render() },30000)
    if (el()?.classList.contains('active')) render()
  })
})(window)
