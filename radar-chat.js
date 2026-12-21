/* Radar chat: talk to Radar like Claude. Messages and tasks live on the backend
   (/api/ai/chat/*), so a conversation continues on any device and a task keeps going
   when the phone locks. This module only shows them and posts what you type. */
(function (root) {
  'use strict'
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  const when = (iso) => (iso ? new Date(iso).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '')
  const uid = () => (root.crypto?.randomUUID ? root.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const STATUS = { queued: ['Working', 'working'], working: ['Working', 'working'], needs_input: ['Needs your input', 'input'], completed: ['Completed', 'done'], failed: ['Failed', 'failed'] }
  const SHORTCUTS = [
    ['Reply to an email', 'Reply to '],
    ['Prepare a quote', 'Prepare a quote for '],
    ['Check bookings', "Check tomorrow's bookings"],
    ['Quote the new leads', 'Quote all the new leads in the Leads inbox'],
    ["What's waiting", "What's waiting for my approval?"],
    ['Text a customer', 'Text job #'],
    ['Find free days', 'Which days next week have room for a job?'],
  ]
  const KIND_LABEL = { email: 'Email', customer: 'Customer', job: 'Job', quote: 'Quote', booking: 'Booking' }
  const MAX_FILES = 4, MAX_BYTES = 5 * 1024 * 1024

  const s = { host: null, api: null, conversations: [], current: null, messages: [], tasks: [], context: null, files: [], pendingId: null, sending: false, timer: null, status: null, listOpen: false, serial: 0, recognition: null }

  /** Assistant text: escaped, with line breaks and **bold** kept. */
  function format(text) {
    return esc(text).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/\n/g, '<br>')
  }
  function businessId() {
    return (typeof currentBusinessId !== 'undefined' && currentBusinessId) || root.TK_READY_BUSINESS?.id || null
  }

  function mount(host, { api }) {
    s.api = api
    if (s.host !== host || !host.querySelector('.rc')) {
      s.host = host
      host.innerHTML = `
        <div class="rc">
          <aside class="rc-list" id="rc-list" aria-label="Conversations">
            <div class="rc-list-head"><strong>Conversations</strong><button class="btn btn-primary rc-new" type="button" data-rc-new>New</button></div>
            <div id="rc-conv-items" class="rc-conv-items"></div>
          </aside>
          <section class="rc-main" aria-label="Chat with Radar">
            <div class="rc-top"><button class="btn ghost rc-history" type="button" data-rc-toggle aria-controls="rc-list" aria-expanded="false">History</button><span class="rc-title" id="rc-title">New conversation</span><button class="btn ghost rc-history" type="button" data-rc-new>New</button></div>
            <div class="rc-banner" id="rc-banner" hidden></div>
            <div class="rc-thread" id="rc-thread" aria-live="polite"></div>
            <form class="rc-compose" id="rc-compose" autocomplete="off">
              <div class="rc-context" id="rc-context" hidden></div>
              <div class="rc-picker" id="rc-picker" hidden>
                <input id="rc-search" type="search" placeholder="Search customers, emails or job number" aria-label="Search records">
                <div id="rc-results" class="rc-results"></div>
              </div>
              <div class="rc-files" id="rc-files" hidden></div>
              <div class="rc-row">
                <button class="rc-icon" type="button" data-rc-pick title="Choose an email or customer" aria-label="Choose an email or customer">@</button>
                <label class="rc-icon" title="Attach photos or documents" aria-label="Attach photos or documents">+<input id="rc-file" type="file" accept="image/*,application/pdf,text/plain" multiple hidden></label>
                <textarea id="rc-input" rows="1" maxlength="4000" placeholder="Ask Radar to reply, quote or check bookings" aria-label="Message Radar" enterkeyhint="send"></textarea>
                <button class="rc-icon" type="button" data-rc-mic hidden title="Speak" aria-label="Speak your message">🎙</button>
                <button class="btn btn-primary rc-send" type="submit" id="rc-send">Send</button>
              </div>
            </form>
          </section>
        </div>`
      wire()
    }
    if (root.TK_RADAR_CHAT_OPEN) { const o = root.TK_RADAR_CHAT_OPEN; root.TK_RADAR_CHAT_OPEN = null; if (o.conversationId) openConversation(o.conversationId); else newConversation(); if (o.context) setContext(o.context) }
    loadList(); loadStatus()
    requestAnimationFrame(fit)
    if (s.current) loadConversation()
    else paint()
    schedule()
  }

  function $(sel) { return s.host?.querySelector(sel) }

  /** Size the chat to the space actually left on screen: below the page header, above the phone's bottom bar or keyboard. */
  function fit() {
    const rc = $('.rc'); if (!rc) return
    const vv = root.visualViewport, height = vv ? vv.height : root.innerHeight
    let bottom = height
    for (const e of document.elementsFromPoint(root.innerWidth / 2, Math.max(0, Math.min(root.innerHeight, height) - 4))) {
      if (s.host.contains(e) || e.contains(s.host)) continue
      for (let n = e; n && n !== document.body; n = n.parentElement) if (getComputedStyle(n).position === 'fixed') { bottom = Math.min(bottom, n.getBoundingClientRect().top); break }
      break
    }
    rc.style.height = Math.max(300, bottom - rc.getBoundingClientRect().top - 10) + 'px'
  }

  function wire() {
    const input = $('#rc-input')
    $('#rc-compose').addEventListener('submit', (e) => { e.preventDefault(); send() })
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(hover: hover)').matches) { e.preventDefault(); send() } })
    input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = Math.min(160, input.scrollHeight) + 'px' })
    s.host.querySelectorAll('[data-rc-new]').forEach((b) => b.addEventListener('click', () => { newConversation(); toggleList(false) }))
    $('[data-rc-toggle]').addEventListener('click', () => toggleList(!s.listOpen))
    $('[data-rc-pick]').addEventListener('click', () => { const p = $('#rc-picker'); p.hidden = !p.hidden; if (!p.hidden) $('#rc-search').focus() })
    let searchTimer
    $('#rc-search').addEventListener('input', (e) => { clearTimeout(searchTimer); searchTimer = setTimeout(() => search(e.target.value), 300) })
    $('#rc-file').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = '' })
    const SR = root.SpeechRecognition || root.webkitSpeechRecognition
    if (SR) {
      const mic = $('[data-rc-mic]'); mic.hidden = false
      mic.addEventListener('click', () => {
        if (s.recognition) { s.recognition.stop(); return }
        const r = new SR(); r.lang = 'en-NZ'; r.interimResults = false
        r.onresult = (ev) => { const t = [...ev.results].map((x) => x[0].transcript).join(' '); input.value = (input.value ? input.value + ' ' : '') + t; input.dispatchEvent(new Event('input')) }
        r.onend = () => { s.recognition = null; mic.classList.remove('rc-live') }
        r.onerror = () => { s.recognition = null; mic.classList.remove('rc-live') }
        s.recognition = r; mic.classList.add('rc-live'); r.start()
      })
    }
    root.visualViewport?.addEventListener('resize', fit, { passive: true }); root.addEventListener('resize', fit, { passive: true })
    input.addEventListener('focus', () => setTimeout(fit, 300))
    document.addEventListener('visibilitychange', () => { if (!document.hidden && s.host?.isConnected) { loadList(); if (s.current) loadConversation() } })
  }

  function toggleList(open) {
    s.listOpen = open
    $('#rc-list').classList.toggle('rc-open', open)
    $('[data-rc-toggle]').setAttribute('aria-expanded', String(open))
  }

  async function loadStatus() {
    try {
      const st = await s.api('/api/ai/chat/status')
      s.status = st
      const b = $('#rc-banner')
      if (st.tables === false) { b.hidden = false; b.textContent = 'Radar chat is not switched on yet: its database tables are missing (migration 20261224090000_radar_chat.sql).' }
      else if (!st.model) { b.hidden = false; b.textContent = 'Radar chat needs the Claude connection on the server (ANTHROPIC_API_KEY). Messages are saved but not answered until it is set.' }
      else if (!st.sendsNow) { b.hidden = false; b.textContent = `Replies you ask Radar to send are held in Approvals for one tap, because ${st.held}.` }
      else b.hidden = true
    } catch { /* the thread shows its own errors */ }
  }

  async function loadList() {
    try {
      const r = await s.api('/api/ai/chat/conversations')
      s.conversations = r.conversations || []
      paintList()
    } catch (e) { $('#rc-conv-items').innerHTML = `<p class="rc-muted">${esc(e.message || 'Could not load conversations')}</p>` }
  }
  function paintList() {
    const box = $('#rc-conv-items'); if (!box) return
    box.innerHTML = s.conversations.length ? s.conversations.map((c) => `<button type="button" class="rc-conv${c.id === s.current ? ' rc-active' : ''}" data-rc-conv="${esc(c.id)}"><span>${esc(c.title)}</span><small>${esc(when(c.updated_at))}</small></button>`).join('') : '<p class="rc-muted">No conversations yet.</p>'
    box.querySelectorAll('[data-rc-conv]').forEach((b) => b.addEventListener('click', () => { openConversation(b.dataset.rcConv); toggleList(false) }))
  }

  function newConversation() {
    s.current = null; s.messages = []; s.tasks = []; s.serial++
    $('#rc-title').textContent = 'New conversation'
    paint(); paintList(); $('#rc-input')?.focus()
  }
  function openConversation(id) { s.current = id; s.messages = []; s.tasks = []; s.serial++; paint(); paintList(); loadConversation() }

  async function loadConversation() {
    const id = s.current, serial = s.serial
    try {
      const r = await s.api(`/api/ai/chat/conversations/${encodeURIComponent(id)}`)
      if (serial !== s.serial || id !== s.current) return
      s.messages = r.messages || []; s.tasks = r.tasks || []
      $('#rc-title').textContent = r.conversation?.title || 'Conversation'
      paint()
    } catch (e) {
      if (serial !== s.serial) return
      $('#rc-thread').insertAdjacentHTML('beforeend', `<p class="rc-error">Couldn't refresh: ${esc(e.message || 'connection problem')}. Your conversation is saved; it will update when the connection is back.</p>`)
    }
    schedule()
  }

  function busy() { return s.tasks.some((t) => t.status === 'queued' || t.status === 'working') }
  function schedule() {
    clearTimeout(s.timer)
    if (!s.host?.isConnected) return
    const delay = busy() ? 2000 : 15000
    s.timer = setTimeout(() => { if (s.host?.isConnected && !document.hidden && s.current) loadConversation(); else schedule() }, delay)
  }

  function paint() {
    const thread = $('#rc-thread'); if (!thread) return
    const taskFor = new Map(s.tasks.map((t) => [t.message_id, t]))
    if (!s.messages.length) {
      thread.innerHTML = `<div class="rc-empty"><p>Ask Radar to do something. It reads your emails, customers and bookings, and works on the server, so you can close the app.</p>
        <div class="rc-shortcuts">${SHORTCUTS.map(([label, text], i) => `<button type="button" class="rc-chip" data-rc-short="${i}">${esc(label)}</button>`).join('')}</div></div>`
      thread.querySelectorAll('[data-rc-short]').forEach((b) => b.addEventListener('click', () => { const input = $('#rc-input'); input.value = SHORTCUTS[b.dataset.rcShort][1]; input.focus(); input.dispatchEvent(new Event('input')) }))
    } else {
      thread.innerHTML = s.messages.map((m) => {
        if (m.role === 'user') {
          const t = taskFor.get(m.id), st = t && STATUS[t.status]
          return `<div class="rc-msg rc-user">
            ${m.context ? `<div class="rc-msg-ctx">${esc(KIND_LABEL[m.context.kind] || m.context.kind)}: ${esc(m.context.label || m.context.id)}</div>` : ''}
            <div class="rc-bubble">${esc(m.text)}</div>
            ${(m.attachments || []).length ? `<div class="rc-msg-files">${m.attachments.map((a) => `<span>📎 ${esc(a.filename)}</span>`).join('')}</div>` : ''}
            ${st ? `<div class="rc-state rc-${st[1]}">${esc(st[0])}${t.status === 'working' && t.step ? ` · ${esc(t.step)}` : ''}${t.status === 'failed' && t.error && !s.messages.some((x) => x.role === 'assistant' && x.created_at > m.created_at) ? ` · ${esc(t.error)}` : ''}</div>` : ''}
          </div>`
        }
        return `<div class="rc-msg rc-bot"><div class="rc-bubble">${format(m.text)}</div>
          ${(m.receipts || []).length ? `<ul class="rc-receipts">${m.receipts.map((r) => `<li class="rc-receipt rc-r-${esc(r.status)}">${r.url ? `<a href="${esc(r.url)}">${esc(r.label)}</a>` : esc(r.label)}</li>`).join('')}</ul>` : ''}
          <small class="rc-time">${esc(when(m.created_at))}</small></div>`
      }).join('')
    }
    const working = s.tasks.find((t) => t.status === 'queued' || t.status === 'working')
    if (working) thread.insertAdjacentHTML('beforeend', `<div class="rc-msg rc-bot rc-typing" role="status"><div class="rc-bubble"><span></span><span></span><span></span> ${esc(working.step || 'Working')}</div></div>`)
    thread.scrollTop = thread.scrollHeight
    paintContext(); paintFiles()
  }

  function setContext(ctx) { s.context = ctx && ctx.kind && ctx.id ? { kind: String(ctx.kind), id: String(ctx.id), label: String(ctx.label || '') } : null; paintContext() }
  function paintContext() {
    const box = $('#rc-context'); if (!box) return
    if (!s.context) { box.hidden = true; box.innerHTML = ''; return }
    box.hidden = false
    box.innerHTML = `<span class="rc-ctx-chip"><b>${esc(KIND_LABEL[s.context.kind] || s.context.kind)}</b> ${esc(s.context.label || s.context.id)}</span><button type="button" class="rc-x" aria-label="Clear the selected record" data-rc-clear>×</button>`
    box.querySelector('[data-rc-clear]').addEventListener('click', () => setContext(null))
  }

  async function search(q) {
    const out = $('#rc-results')
    if (String(q).trim().length < 2) { out.innerHTML = ''; return }
    out.innerHTML = '<p class="rc-muted">Searching…</p>'
    try {
      const r = await s.api(`/api/ai/chat/search?q=${encodeURIComponent(q)}`)
      const items = [
        ...(r.emails || []).map((e) => ({ kind: 'email', id: e.id, label: `${e.from || ''}: ${e.subject || '(no subject)'}`, sub: `${e.direction === 'received' ? 'From them' : 'From us'} · ${when(e.sent_at)}` })),
        ...(r.customers || []).map((c) => ({ kind: 'customer', id: c.id, label: c.name || c.email, sub: [c.email, c.address].filter(Boolean).join(' · ') })),
        ...(r.jobs || []).filter((j) => j.servicem8_job).map((j) => ({ kind: 'job', id: j.uuid, label: `Job #${j.servicem8_job}: ${j.address || ''}`, sub: j.status || '' })),
      ]
      out.innerHTML = items.length ? items.slice(0, 12).map((it, i) => `<button type="button" class="rc-result" data-rc-res="${i}"><span>${esc(it.label)}</span><small>${esc(KIND_LABEL[it.kind])}${it.sub ? ` · ${esc(it.sub)}` : ''}</small></button>`).join('') : '<p class="rc-muted">Nothing found.</p>'
      out.querySelectorAll('[data-rc-res]').forEach((b) => b.addEventListener('click', () => { const it = items[b.dataset.rcRes]; setContext(it); $('#rc-picker').hidden = true; $('#rc-search').value = ''; out.innerHTML = ''; $('#rc-input').focus() }))
    } catch (e) { out.innerHTML = `<p class="rc-error">${esc(e.message || 'Search failed')}</p>` }
  }

  function addFiles(list) {
    for (const f of list) {
      if (s.files.length >= MAX_FILES) { notify(`Up to ${MAX_FILES} files per message`); break }
      if (f.size > MAX_BYTES && !/^image\//.test(f.type)) { notify(`${f.name} is over 5 MB`); continue }
      s.files.push({ file: f, name: f.name, uploaded: null })
    }
    paintFiles()
  }
  function paintFiles() {
    const box = $('#rc-files'); if (!box) return
    box.hidden = !s.files.length
    box.innerHTML = s.files.map((f, i) => `<span class="rc-file">📎 ${esc(f.name)} <button type="button" class="rc-x" data-rc-rm="${i}" aria-label="Remove ${esc(f.name)}">×</button></span>`).join('')
    box.querySelectorAll('[data-rc-rm]').forEach((b) => b.addEventListener('click', () => { s.files.splice(Number(b.dataset.rcRm), 1); paintFiles() }))
  }
  /** Photos are shrunk like other TurnKey uploads, then stored privately under the business's folder. */
  async function upload(f) {
    if (f.uploaded) return f.uploaded
    const sb = root.TK_SUPABASE_CLIENT, biz = businessId()
    if (!sb || !biz) throw Error('Not connected yet. Refresh and try again.')
    let blob = f.file, name = (f.name || 'file').replace(/[^a-zA-Z0-9_.-]/g, '_'), type = f.file.type || 'application/octet-stream'
    if (/^image\//.test(type) && f.file.size > 300 * 1024 && typeof resizeImageBlob === 'function') {
      const small = await resizeImageBlob(f.file, 1920, 0.82).catch(() => null)
      if (small && small.size < f.file.size) { blob = small; type = 'image/jpeg'; name = name.replace(/\.[a-zA-Z0-9]+$/, '') + '.jpg' }
    }
    if (blob.size > MAX_BYTES) throw Error(`${f.name} is over 5 MB`)
    const path = `${biz}/radar-chat/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${name}`
    const { error } = await sb.storage.from('turnkey-uploads').upload(path, blob, { contentType: type })
    if (error) throw Error(`Upload failed for ${f.name}`)
    f.uploaded = { path, filename: f.name, mimeType: type }
    return f.uploaded
  }

  async function send() {
    if (s.sending) return
    const input = $('#rc-input'), text = input.value.trim()
    if (!text && !s.files.length) return
    s.sending = true; $('#rc-send').disabled = true; $('#rc-send').textContent = 'Sending…'
    // One id per message until it is accepted: a retry after a dropped connection is the same message, not a second one.
    s.pendingId = s.pendingId || uid()
    try {
      const attachments = []
      for (const f of s.files) attachments.push(await upload(f))
      const r = await s.api('/api/ai/chat/messages', { method: 'POST', body: JSON.stringify({ conversationId: s.current, text, context: s.context, attachments, clientId: s.pendingId }) })
      s.pendingId = null
      input.value = ''; input.style.height = 'auto'; s.files = []
      if (s.current !== r.conversationId) { s.current = r.conversationId; s.serial++ }
      s.messages.push(r.message); s.tasks.push({ id: r.task.id, message_id: r.message.id, status: r.task.status })
      paint(); loadList(); loadConversation()
    } catch (e) {
      notify(`Not sent: ${e.message || 'connection problem'}. Tap Send to try again; it won't be sent twice.`)
    } finally { s.sending = false; $('#rc-send').disabled = false; $('#rc-send').textContent = 'Send' }
  }
  function notify(m) { if (typeof toast === 'function') toast(m); else console.info(m) }

  /** Open Radar chat about a record from anywhere in TurnKey: TK_RADAR_CHAT.ask({kind:'email', id, label}). */
  function ask(context, { conversationId = null } = {}) {
    root.TK_RADAR_CHAT_OPEN = { context, conversationId }
    if (typeof switchView === 'function') switchView('ai')
    root.TK_AI_DASHBOARD?.open?.('chat')
  }
  function reset() { clearTimeout(s.timer); Object.assign(s, { host: null, conversations: [], current: null, messages: [], tasks: [], context: null, files: [], pendingId: null, sending: false, serial: s.serial + 1 }) }

  root.TK_RADAR_CHAT = { mount, ask, reset, setContext, openConversation: (id) => { root.TK_RADAR_CHAT_OPEN = { conversationId: id } }, _format: format }
})(typeof window !== 'undefined' ? window : globalThis)
