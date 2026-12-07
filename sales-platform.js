/* Sales application shell. Reuses the original auth, maps, quote editor, mail and import infrastructure. */
(function () {
  "use strict";
  const M = window.TK_METRICS,
    esc = (v) =>
      String(v == null ? "" : v).replace(
        /[&<>"']/g,
        (c) =>
          ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;",
          })[c],
      );
  const moneySafe = (v) => (v == null ? "Unavailable" : money(v)),
    pct = (v) => (v == null ? "—" : (v * 100).toFixed(1) + "%");
  const P=window.TK_PIPELINE;
  const defaults=P.stages.map(x=>({...x}));
  let stages = defaults.map((x) => ({ ...x })),
    settings = {},
    cloudGoals = [],
    spend = [],
    metrics = null,
    period = "30d",
    bucket = "day",
    custom = {},
    search = "",
    sourceFilter = "",
    stageFilter = "",
    leadSort = "newest",
    leadLayout = "cards",
    leadsDueOnly = false,
    migrationError = "",
    busy = false,
    serial = 0,
    activeId = null,
    mappings = [],
    pipelineScope="all", pipelineSearch="", pipelineDueOnly=false, pipelineShowOlder=false, pipelineFiltersOpen=false, pipelineLayout="list", pipelineSection="", pipelinePage=0, dashboardUrgentOpen=false;
  const oldRender = render,
    oldAll = renderAll,
    oldConnections = openConnections,
    oldAuth = handleAuthedSession,
    oldSettings = openSettings,
    originalCustomerProfile = openCustomerProfile;
  let people=[],peopleKey='',peopleLoadedAt=0,peoplePending=null;
  const peopleScope=()=>String(typeof currentBusinessId!=='undefined'?currentBusinessId||'':'')+':'+String(typeof currentUserId!=='undefined'?currentUserId||'':'')+':'+String(typeof businessSessionVersion!=='undefined'?businessSessionVersion:0);
  function salespeople(){
    const list=peopleKey===peopleScope()?people.map(person=>({...person,aliases:[...(person.aliases||[])]})):[];
    const local=typeof staff!=='undefined'&&Array.isArray(staff)?staff:[];
    for(const account of local){
      if(!account.id||account.business_id!==currentBusinessId)continue;
      let linked=list.find(person=>person.id===account.id||(person.aliases||[]).includes(account.id));
      if(!linked&&account.email){
        const matches=list.filter(person=>person.email?.toLowerCase()===account.email.toLowerCase());
        if(matches.length===1)linked=matches[0];
      }
      if(linked){linked.aliases=[...new Set([...(linked.aliases||[]),account.id])];continue;}
      const name=String(account.name||account.email?.split('@')[0]?.replace(/[._-]+/g,' ')||'Company member').trim();
      list.push({...account,name,aliases:[account.id]});
    }
    return list;
  }
  async function loadPeople(force=false){
    if(typeof currentBusinessId==='undefined'||!currentBusinessId||typeof currentUserId==='undefined'||!currentUserId)return [];
    const key=peopleScope();if(peopleKey!==key){peopleKey=key;people=[];peopleLoadedAt=0;peoplePending=null;}
    if(peoplePending)return peoplePending;
    if(!force&&Date.now()-peopleLoadedAt<300000)return salespeople();
    peoplePending=(async()=>{try{const data=await api('/api/job-calendar/staff');if(key!==peopleScope()||peopleKey!==key)return [];people=Array.isArray(data.staff)?data.staff:[];peopleLoadedAt=Date.now();render();return people;}
      catch(e){if(key===peopleScope()){peopleLoadedAt=Date.now()-285000;toast('Showing saved company staff. Could not refresh staff: '+e.message);}return [];}
      finally{if(peopleKey===key)peoplePending=null;}})();return peoplePending;
  }
  function salespersonOptions(r){const list=salespeople();return options([['','Unassigned'],...list.map(x=>[x.id,x.name]),...(r.assignedSalespersonId&&!list.some(x=>x.id===r.assignedSalespersonId)?[[r.assignedSalespersonId,r.salespersonName||'Previously assigned staff']]:[])],r.assignedSalespersonId||'');}
  function salespersonControl(r){void loadPeople();const allowed=typeof currentUserRole!=='undefined'&&['owner','manager'].includes(currentUserRole);return `<label class="sale-person-control"><span>Salesperson</span><select data-sale-assignee="${esc(r.id)}" aria-label="Salesperson for ${esc(r.name||'lead')}" ${allowed?'':'disabled'}>${salespersonOptions(r)}</select></label>`;}
  async function assignSalesperson(id,staffId){
    const r=record(id),person=salespeople().find(x=>x.id===staffId),key=peopleScope();
    if(!r||typeof currentUserRole==='undefined'||!['owner','manager'].includes(currentUserRole))throw Error('Only an owner or manager can assign salespeople.');
    if(staffId&&!person)throw Error('Choose staff from this business.');
    const previous={assignedSalespersonId:r.assignedSalespersonId,salespersonName:r.salespersonName};
    r.assignedSalespersonId=staffId||null;r.salespersonName=person?.name||null;
    try{await syncRecordToSupabase(r);if(key!==peopleScope())return;saveState();render();toast('Salesperson updated.');}
    catch(e){if(key===peopleScope()){Object.assign(r,previous);render();}throw e;}
  }
  const record = (id) => records.find((r) => String(r.id) === String(id));
  const button = (text, action, id = "", extra = "") =>
    `<button type="button" class="btn ${['quote-home','quote'].includes(action)?'accent quote-launch-btn':'ghost sm'}" data-sale-action="${action}" data-id="${esc(id)}" ${extra}>${['quote-home','quote'].includes(action)?'<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18M5 6.5h14M5 17.5h14"/></svg>':''}<span>${esc(text)}</span></button>`;
  function buildEarthQuote(id){
    if(!window.TK_EARTH_QUOTES?.open){toast('The Google Earth quote connection is still loading. Refresh TurnKey and try again.');return Promise.resolve(false);}
    return window.TK_EARTH_QUOTES.open(Number(id));
  }
  const field = (label, input) =>
    `<label class="sale-field"><span>${esc(label)}</span>${input}</label>`;
  const options = (list, value) =>
    list
      .map(
        ([v, t]) =>
          `<option value="${esc(v)}" ${String(v) === String(value) ? "selected" : ""}>${esc(t)}</option>`,
      )
      .join("");
  const empty = (text) => `<div class="sale-empty">${esc(text)}</div>`;
  const dates = (v) => (v ? new Date(v).toLocaleString() : "Not recorded");
  function header(title, sub, actions = "") {
    return `<header class="sale-head"><div><span class="sale-eyebrow">TURNKEY · SALES &amp; GROWTH</span><h2>${esc(title)}</h2><p>${esc(sub)}</p></div><div class="sale-actions">${actions}</div></header>`;
  }
  function filters() {
    return `<div class="sale-filters">${field(
      "Date range",
      `<select data-sale-filter="period">${options(
        [
          ["today", "Today"],
          ["7d", "7 days"],
          ["30d", "30 days"],
          ["90d", "90 days"],
          ["month", "This month"],
          ["year", "This year"],
          ["custom", "Custom"],
        ],
        period,
      )}</select>`,
    )}${period === "custom" ? field("From", `<input type="date" data-sale-filter="start" value="${esc(custom.start || "")}">`) + field("Through", `<input type="date" data-sale-filter="end" value="${esc(custom.end || "")}">`) : ""}${field(
      "Revenue grouping",
      `<select data-sale-filter="bucket">${options(
        [
          ["day", "Daily"],
          ["week", "Weekly"],
          ["month", "Monthly"],
        ],
        bucket,
      )}</select>`,
    )}<span class="sale-muted">${busy ? "Refreshing…" : metrics ? "Server-calculated · saved records" : "Calculated from loaded account records"}</span></div>`;
  }
  function currentReport() {
    try {
      return (
        metrics ||
        M.comparison(records, {
          period,
          bucket,
          custom: rangeCustom(),
          spend,
          probabilities: settings.probabilities || {},
        })
      );
    } catch {
      return M.comparison(records, { period: "30d" });
    }
  }
  function rangeCustom() {
    return {
      start: custom.start
        ? new Date(custom.start + "T00:00:00").getTime()
        : null,
      end: custom.end
        ? new Date(custom.end + "T00:00:00").getTime() + 86400000
        : null,
    };
  }
  async function api(path, opts = {}) {
    const base = backendUrl();
    if (!base) throw Error("Connect your TurnKey backend to use this feature.");
    const userId = typeof currentUserId !== 'undefined' ? currentUserId : null;
    const businessId = typeof currentBusinessId !== 'undefined' ? currentBusinessId : null;
    const sessionVersion = typeof businessSessionVersion !== 'undefined' ? businessSessionVersion : null;
    const validSession = (session) => userId && session?.user?.id === userId &&
      typeof session.access_token === 'string' && session.access_token.trim() &&
      Number.isFinite(session.expires_at) && session.expires_at * 1000 > Date.now() + 60000;
    const checkUser = () => {
      if (!userId || currentUserId !== userId) throw Error("Please sign in again.");
      if (businessId !== (typeof currentBusinessId !== 'undefined' ? currentBusinessId : null) ||
          sessionVersion !== (typeof businessSessionVersion !== 'undefined' ? businessSessionVersion : null))
        throw Error("Your business session changed. Reopen settings and try again.");
    };
    async function bounded(run, ms, message, controller) {
      let timer;
      try {
        return await Promise.race([
          Promise.resolve().then(run),
          new Promise((_, reject) => { timer = setTimeout(() => {
            const error = Error(message);
            controller?.abort(error);
            reject(error);
          }, ms); }),
        ]);
      } finally { clearTimeout(timer); }
    }
    checkUser();
    let session = window.TK_CURRENT_SESSION;
    if (!validSession(session)) {
      const result = await bounded(() => sb.auth.getSession(), 8000,
        "Session check timed out. Please retry or sign in again.");
      if (result?.error) throw result.error;
      session = result?.data?.session;
    }
    checkUser();
    if (!validSession(session)) throw Error("Please sign in again.");
    const controller = new AbortController();
    const abort = () => controller.abort(opts.signal.reason);
    if (opts.signal?.aborted) abort();
    else opts.signal?.addEventListener('abort', abort, { once: true });
    try {
      return await bounded(async () => {
        const response = await fetch(base + path, {
          credentials: path.startsWith("/api/sales/servicem8") ? "include" : "omit",
          ...opts,
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + session.access_token,
            ...opts.headers,
          },
          signal: controller.signal,
        });
        const data = await response.json();
        checkUser();
        if (!response.ok) throw Object.assign(Error(data.error || "Request failed"), {code:data.code,status:response.status,missingFields:data.missingFields});
        return data;
      }, 30000, "Request timed out. Please retry.", controller);
    } finally { opts.signal?.removeEventListener('abort', abort); }
  }

  async function syncServiceM8Dispatch() {
    return api("/api/job-calendar/servicem8/sync", {
      method: "POST",
      body: JSON.stringify({}),
    });
  }
  async function listServiceM8Jobs(status = "Completed") {
    return api("/api/sales/servicem8/jobs?status=" + encodeURIComponent(status));
  }
  async function refreshMetrics() {
    const call = ++serial;
    if (!backendUrl()) return;
    busy = true;
    try {
      const range = M.range(period, Date.now(), rangeCustom());
      const query = new URLSearchParams({
        start: range.start,
        end: range.end,
        bucket,
      });
      const data = await api("/api/sales/metrics?" + query);
      if (call === serial) metrics = data;
    } catch (e) {
      if (call === serial) {
        metrics = null;
        migrationError = e.message;
      }
    } finally {
      if (call === serial) {
        busy = false;
        renderActive();
      }
    }
  }
  function kpi(label, value, note = "") {
    return `<article class="sale-kpi"><span>${esc(label)}</span><strong>${esc(value)}</strong><small>${esc(note)}</small></article>`;
  }
  function chart(series) {
    if (!series.length)
      return empty("Booked sales will appear here when dated sales are won.");
    const max = Math.max(...series.map((x) => x.value), 1);
    return `<div class="sale-bars" role="img" aria-label="Booked sales by ${bucket}">${series.map((x) => `<div><span>${esc(money(x.value))}</span><i style="height:${Math.max(2, (x.value / max) * 150)}px"></i><small>${esc(x.date)}</small></div>`).join("")}</div>`;
  }
  function table(headers, rows) {
    return rows.length
      ? `<div class="sale-table-wrap"><table class="sale-table"><thead><tr>${headers.map((x) => `<th>${esc(x)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((x) => `<td>${esc(x)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
      : empty("No data in this period.");
  }
  function notice(report) {
    const source=metrics?.pricing;
    return (migrationError?`<div class="sale-notice" role="status">${esc(migrationError)}. Existing records and quoting tools remain available.</div>`:'')+
      (source?`<p class="sale-metric-source">${esc(source.source)} · ${Number(source.currentTotals)||0} of ${Number(source.linked)||0} linked jobs have a current total${source.unknownTotals?`; ${Number(source.unknownTotals)} totals unavailable`:''}. Original accepted quotes are preserved.</p>`:'')+
      (report?.unknownWinDates>0?`<p class="sale-metric-source" role="status">${esc(report.unknownWinDates)} historical ${report.unknownWinDates===1?'job has':'jobs have'} no verified sale date and ${report.unknownWinDates===1?'is':'are'} excluded from dated booked sales.</p>`:'');
  }
  renderDashboard = function () {
    const r = currentReport(),
      goal = cloudGoals.find(
        (g) =>
          g.metric === "revenue" &&
          Date.parse(g.starts_at) <= Date.now() &&
          Date.parse(g.ends_at) > Date.now(),
      ),
      gr = goal ? goalReport(goal) : null;
    const urgent = records.filter(x => (isOpen(x) && (P.key(x)==='new' || isOverdue(x))) || (x.stage==='won' && !x.scheduledDateISO))
      .sort((a,b)=>Number(isOverdue(b))-Number(isOverdue(a)) || (M.leadTime(a)||Infinity)-(M.leadTime(b)||Infinity));
    document.getElementById("view-dashboard").innerHTML =
      header(
        "Your sales, clearly.",
        "Capture enquiries. Quote profitably. Win the work.",
        button("+ New lead", "new") + button("Build a quote", "quote-home"),
      ) +
      filters() +
      notice(r) +
      `<details class="sale-urgent-dropdown" ${dashboardUrgentOpen?'open':''}><summary>Urgent &amp; next actions <span>${urgent.length}</span></summary><div class="ref-rows">${urgent.slice(0,10).map(r=>referenceRow(r,true)).join('')||empty('No urgent items awaiting action.')}</div>${urgent.length>10?button('Open pipeline','nav','pipeline'):''}</details>` +
      `<div class="sale-kpis">${kpi("Leads received", r.leads, "Arrival date in selected period")}${kpi("New leads awaiting action", r.newLeads, "Selected arrival cohort")}${kpi("Quotes sent", r.quotes, "Quote sent date in period")}${kpi("Quoted value", money(r.quotedValue), "GST-inclusive customer prices")}${kpi("Booked sales", money(r.bookedSales), "Won date in period; not cash received")}${kpi("Lead → won", pct(r.conversion), "Selected lead-arrival cohort")}${kpi("Quote acceptance", pct(r.acceptance), "Quoted leads in arrival cohort")}${kpi("Average quote", moneySafe(r.averageQuote))}${kpi("Estimated gross profit", moneySafe(r.estimatedProfit), `${r.costCoverage.known}/${r.costCoverage.total} won sales have cost/GST snapshots`)}${kpi("Estimated gross margin", pct(r.estimatedMargin), "Ex-GST revenue less estimated cost")}${kpi("Previous-period growth", pct(r.growth), "Equal-length previous period")}${kpi("Sales against target", goal ? pct(gr.bookedSales / Number(goal.target)) : "No active revenue goal", "Goal period, independent of report filter")}</div><div class="sale-grid"><section class="sale-panel"><h3>Revenue performance</h3>${chart(r.series)}</section><section class="sale-panel"><h3>Pipeline at a glance</h3>${table(
        ["Stage", "Opportunities", "Value"],
        r.pipeline.map((s) => [
          stages.find((x) => x.key === s.stage)?.label || s.stage,
          s.count,
          money(s.value),
        ]),
      )}<p class="sale-muted">Current open pipeline, across all arrival dates.</p></section></div><div class="sale-grid"><section class="sale-panel"><h3>Follow-ups due</h3>${
        r.overdue.length
          ? r.overdue
              .slice(0, 8)
              .map(
                (x) =>
                  `<div class="sale-row"><div><b>${esc(x.name)}</b><small>${esc(dates(x.nextFollowUpAt))}</small></div>${button("Open", "detail", x.id)}</div>`,
              )
              .join("")
          : empty("No overdue follow-ups.")
      }</section><section class="sale-panel"><h3>Recent sales activity</h3>${
        r.activity.length
          ? r.activity
              .slice(0, 8)
              .map(
                (x) =>
                  `<div class="sale-row"><div><b>${esc(x.record.name)}</b><small>${esc(x.label || x.to || "Updated")}${(x.label==='Lead received'||x.to==='new')?' · <span class="sale-response-time">'+esc(window.TK_LEAD_RESPONSE?.responseSummary(x.record,typeof staff!=='undefined'?staff:[])||'Not responded to')+'</span>':''} · ${esc(dates(x.at))}</small></div></div>`,
              )
              .join("")
          : empty("Sales activity will appear as opportunities progress.")
      }</section></div><p class="sale-muted">Invoiced revenue and cash received are reported separately in Analytics when ServiceM8 supplies them.</p>`;
  };
  function teamPerformancePanel(report){
    if(!window.TK_LEAD_RESPONSE?.teamReport)return '';
    const data=window.TK_LEAD_RESPONSE.teamReport(records,{people:salespeople(),businessId:currentBusinessId,range:report.range||M.range(period,Date.now(),rangeCustom())});
    const duration=n=>n==null?'Not recorded':n<1?Math.round(n*60)+' sec':n<60?n.toFixed(1)+' min':(n/60).toFixed(1)+' hr';
    return `<section class="sale-panel"><h3>Lead response performance</h3><p>First confirmed contact, measured from when each lead arrived. Uses the selected lead-arrival dates and loaded company records. Opening a lead or attempting an unanswered call does not count as a response.</p><div class="sale-kpis">${kpi('Average response',duration(data.timing.average))}${kpi('Median response',duration(data.timing.median))}${kpi('Fastest response',duration(data.timing.fastest))}${kpi('Slowest response',duration(data.timing.slowest))}${kpi('90th percentile',duration(data.timing.p90),'90% of recorded responses were this fast or faster')}${kpi('Within 15 minutes',pct(data.timing.within15))}</div><p class="sale-muted">${data.timing.count} timed responses across ${data.leads} leads · ${data.unresponded} have no confirmed response recorded. ${data.missingDates} records without an arrival date excluded.</p>${table(['Team member','First responses','Average','Median','Fastest','Slowest','90th percentile'],data.members.map(m=>[m.name,m.responses,duration(m.timing.average),duration(m.timing.median),duration(m.timing.fastest),duration(m.timing.slowest),duration(m.timing.p90)]))}<h3>Sales by assigned team member</h3><p class="sale-muted">Sales credit follows the current assigned salesperson; response credit follows who actually made first contact. Conversion is won leads ÷ assigned leads in the selected arrival cohort. ${currentBusinessId==='041e386f-beeb-4dd8-a515-e4293629a921'?'Elliot’s two verified Nova accounts are combined; original records and logins remain separate.':''}</p>${table(['Team member','Assigned leads','Quotes sent','Won jobs','Lead-to-sale'],data.members.filter(m=>m.leads).map(m=>[m.name,m.leads,m.quotes,m.wins,pct(m.conversion)]))}</section>`;
  }
  renderSales = function () {
    const r = currentReport();
    document.getElementById("view-sales").innerHTML =
      header(
        "Analytics",
        "Understand what brings work in, what converts, and what it earns.",
        button("Export report", "export") + button("Record ad spend", "spend")+button("Marketing performance", "marketing"),
      ) +
      filters() +
      notice(r) +
      teamPerformancePanel(r) +
      `<div class="sale-kpis">${kpi("Booked sales", money(r.bookedSales))}${kpi("Quoted revenue", money(r.quotedValue))}${kpi("Invoiced revenue", moneySafe(r.invoicedRevenue), "Linked ServiceM8 jobs only; availability stated below")}${kpi("Collected revenue", moneySafe(r.collectedRevenue), "Recorded payments, not quote approvals")}${kpi("Average sale", moneySafe(r.averageSale))}${kpi("Average days to close", r.closeDays == null ? "Unavailable" : r.closeDays.toFixed(1))}${kpi("Quotes below target", r.belowTarget)}</div><section class="sale-panel"><h3>Sales funnel · lead arrival cohort</h3>${table(
        ["Step", "Count", "Share of received leads"],
        [
          ["Received", r.leads, pct(r.leads ? 1 : null)],
          [
            "Contacted",
            r.contacted,
            pct(r.leads ? r.contacted / r.leads : null),
          ],
          [
            "Qualified",
            r.qualified,
            pct(r.leads ? r.qualified / r.leads : null),
          ],
          [
            "Quoted",
            r.cohortQuotes,
            pct(r.leads ? r.cohortQuotes / r.leads : null),
          ],
          ["Won", r.cohortWins, pct(r.conversion)],
        ],
      )}</section><section class="sale-panel"><h3>Lead source performance</h3>${table(
        [
          "Source",
          "Leads",
          "Won",
          "Cohort booked value",
          "Conversion",
          "Recorded spend",
          "CPL",
          "CAC",
          "Return",
        ],
        r.source.map((x) => [
          x.name,
          x.leads,
          x.won,
          money(x.revenue),
          pct(x.conversion),
          moneySafe(x.spend),
          moneySafe(x.cpl),
          moneySafe(x.cac),
          x.roas == null ? "Unavailable" : x.roas.toFixed(2) + "×",
        ]),
      )}<p class="sale-muted">Spend uses recorded dates; return uses revenue from the selected lead cohort. No campaign attribution is assumed.</p></section><div class="sale-grid"><section class="sale-panel"><h3>Salesperson performance</h3>${table(
        [
          "Salesperson",
          "Leads",
          "Won",
          "Cohort booked value",
          "Estimated profit",
          "Estimated margin",
          "Cost coverage",
        ],
        r.salespeople.map((x) => [
          x.name,
          x.leads,
          x.won,
          money(x.revenue),
          moneySafe(x.estimatedProfit),
          pct(x.estimatedMargin),
          esc(x.costCoverage),
        ]),
      )}<p class="sale-muted">Selected lead-arrival cohort. Profit and margin cover won sales with cost/GST snapshots; coverage shows costed wins / all wins.</p></section><section class="sale-panel"><h3>Lost-sale reasons</h3>${table(
        ["Reason", "Count", "Opportunity value"],
        r.lostReasons.map((x) => [x.name, x.leads, money(x.revenue)]),
      )}</section></div><section class="sale-panel"><h3>Service profitability</h3>${table(
        ["Service", "Allocated booked revenue", "Direct estimated cost"],
        r.services.map((x) => [
          SERVICES[x.name]?.label || x.name,
          moneySafe(x.revenue),
          x.costKnown ? money(x.cost) : "Unavailable",
        ]),
      )}<p class="sale-muted">Revenue allocation requires frozen line prices. Direct cost excludes unallocated job overhead. Actual profit is unavailable without real job-cost data.</p></section><section class="sale-panel"><h3>Forecast · current open pipeline</h3><strong class="sale-number">${money(r.forecast)}</strong><p>Probability-weighted potential sales, separate from confirmed booked sales. Uses configured stage probabilities, falling back to the selected cohort's historical conversion rate. Without history or configured probabilities, forecast is zero.</p>${button("Configure stages & probabilities", "stages")}</section>${r.financialCoverage ? `<p class="sale-muted">Financial coverage: ${esc(r.financialCoverage)}. Invoice/payment totals describe linked ServiceM8 jobs whose sales were won in this period, not invoice/payment-date accounting.</p>` : ""}`;
  };
  // Delivery status is a UI grouping only; P.key and sales metrics still count these as won.
  const uiStage = (r) => ['completed', 'paid'].includes(r.stage) ? 'completed' : P.key(r);
  const uiStages = () => [...stages, { key: 'completed', label: 'Completed', description: 'Completed work, including paid jobs.' }];
  const inScope = (r, scope) => scope === 'all' || (scope === 'open' ? isOpen(r) : uiStage(r) === scope);
  const isOpen = (r) => !["won", "lost"].includes(P.key(r));
  const followupTime = (r) => {
    const t = r.nextFollowUpAt ? new Date(r.nextFollowUpAt).getTime() : NaN;
    return Number.isFinite(t) ? t : null;
  };
  const isOverdue = (r) => !followupsOff(r) && isOpen(r) && followupTime(r) != null && followupTime(r) < Date.now();
  const stageLabel = (r) => uiStages().find((s) => s.key === uiStage(r))?.label || uiStage(r) || "Unassigned stage";
  function stageBadge(r) {
    const operational = { scheduled: "Scheduled", paid: "Paid" }[r.stage];
    return `<span class="sale-state" data-sale-state="${esc(uiStage(r))}">${esc(stageLabel(r))}</span>${operational ? `<span class="sale-state sale-state-operation">${operational}</span>` : ""}`;
  }
  function servicesLabel(r) {
    const upstream=window.TK_SM8_PRICING?.snapshot(r);
    if(upstream?.items?.length)return upstream.items.map(x=>x.name).filter(Boolean).join(', ');
    return (typeof getRequestedServices === 'function' ? getRequestedServices(r) : (r.requestedServices || [])).map((x) => x.name || x).join(", ") ||
      (r.services || []).map((x) => SERVICES[x.svc]?.label || x.svc).join(", ") || "Services to confirm";
  }
  function nextStep(r) {
    const key = P.key(r);
    if (key === "lost") return { action: "detail", label: "Review cancellation", note: r.lostReason || r.cancelReason || "Cancelled. Review the history before taking further action." };
    if (key === "won") return { action: "detail", label: "Review confirmed sale", note: {scheduled:"Work is scheduled. Review the booking and customer details.",completed:"Work is completed. Review the sale and its history.",paid:"Payment is recorded. Review this customer's sale."}[r.stage] || "Quote accepted. Review the sale and arrange delivery." };
    if (!r.email && !r.phone) return { action: "customer-edit", label: "Add contact details", note: "Add an email or phone number so you can reach this customer." };
    if (key === "new") return { action: r.email ? "contact" : "call", label: r.email ? "Contact customer" : "Call customer", note: "Respond to the enquiry and confirm the work they need." };
    if (key === "quoted") return { action: r.email ? "contact" : "call", label: r.email ? "Follow up" : "Call to follow up", note: "Ask about the quote and agree on the next step." };
    if (!r.address) return { action: "customer-edit", label: "Add property address", note: "Confirm the property address before opening Earth to quote." };
    return { action: "quote", label: "Build quote", note: "Open the property in Earth to measure and prepare a quote." };
  }
  function followupsOff(r){return r.followupsDisabled===true||!!r.customerId&&records.some(x=>x.customerId===r.customerId&&x.followupsDisabled===true);}
  function followupControl(r){if(!r)return '';return `<label class="sale-check sale-followup-preference"><input type="checkbox" data-customer-followups="${esc(r.id)}" ${followupsOff(r)?'checked':''}><span>Follow-ups off for this customer</span></label><small class="sale-muted">Automatic quote follow-ups require saved, enabled business settings and stop when the customer replies or the quote is accepted or cancelled. Manual emails remain available.</small>`;}
  async function setFollowupsDisabled(id,disabled){
    const r=record(id),biz=currentBusinessId,version=businessSessionVersion,client=(typeof sb!=='undefined'?sb:null)||window.TK_SUPABASE_CLIENT;
    if(!r||!client||!biz)throw Error('Sign in to save this preference.');
    if(!r.customerId)await syncRecordToSupabase(r);
    if(biz!==currentBusinessId||version!==businessSessionVersion)throw Error('Business session changed.');
    if(!r.customerId)throw Error('Save this customer first.');
    const controller=new AbortController();let timer;
    try{
      let query=client.from('customers').update({followups_disabled:!!disabled}).eq('business_id',biz).eq('id',r.customerId).select('id,followups_disabled').single();
      if(typeof query.abortSignal==='function')query=query.abortSignal(controller.signal);
      const {data,error}=await Promise.race([query,new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('Could not confirm the save. Reload this customer before retrying.'));},20000);})]);
      if(error)throw error;
      if(biz!==currentBusinessId||version!==businessSessionVersion)return;
      if(!data||data.id!==r.customerId||data.followups_disabled!==!!disabled)throw Error('The preference was not saved. Reload this customer and retry.');
      for(const item of records)if(item.customerId===data.id)item.followupsDisabled=data.followups_disabled;
      saveState();render();
      // Refresh the detail controls without rebuilding its editable notes or
      // other unsaved fields. Lead Manager's render updates its open panel.
      document.querySelectorAll('[data-customer-followups]').forEach(control=>{
        const linked=record(control.dataset.customerFollowups);if(linked?.customerId===data.id)control.checked=data.followups_disabled;
      });
      if(activeId!=null&&record(activeId)?.customerId===data.id){
        const date=document.getElementById('sale-followup');if(date)date.disabled=data.followups_disabled;
        const label=document.querySelector('#sale-plan .sale-followup');if(label)label.outerHTML=followupLabel(record(activeId));
      }
      if(typeof customerProfileCtx!=='undefined'&&customerProfileCtx?.customerId===data.id)renderCustomerProfile();
      toast(disabled?'Follow-ups turned off for this customer.':'Follow-up reminders enabled. Automatic emails remain paused.');
    }finally{clearTimeout(timer);}
  }
  let followupScope='due';
  function followupRows(scope=followupScope){const now=Date.now(),end=new Date();end.setHours(23,59,59,999);return records.filter(isOpen).filter(r=>!followupsOff(r)).filter(r=>{const at=followupTime(r);return scope==='all'||scope==='due'&&at!==null&&at<now||scope==='today'&&at!==null&&at>=now&&at<=end.getTime()||scope==='upcoming'&&at!==null&&at>end.getTime()||scope==='unscheduled'&&at===null;}).sort((a,b)=>(followupTime(a)??Infinity)-(followupTime(b)??Infinity));}
  function openFollowups(){const rows=followupRows();modal('Follow-ups',`${followupHistoryButton()}<p>Plan the next contact, email your customer, or mark a follow-up done. Manual emails are sent when you press Send. Saved, enabled automatic quote follow-ups also send on their configured schedule.</p><div class="sale-scope-tabs">${[['due','Overdue'],['today','Today'],['upcoming','Upcoming'],['unscheduled','Needs a date'],['all','All open']].map(([key,label])=>button(label+' ('+followupRows(key).length+')','followup-scope',key,`aria-pressed="${followupScope===key}"`)).join('')}</div><div class="sale-followup-queue">${rows.map(r=>`<article class="sale-followup-row"><div><button type="button" class="sale-customer-link" data-sale-action="followup-record" data-id="${esc(r.id)}">${esc(r.name||'Customer')}</button><p>${esc(r.address||'')} · ${esc(r.salespersonName||'Unassigned')}</p>${followupLabel(r)}<small>${r.clientResponded?'Customer responded — review their reply':r.quoteSentAt?'Quote sent · awaiting response':'Awaiting next contact'}</small></div><div class="sale-followup-actions"><label class="sale-field"><span>Next follow-up</span><input type="datetime-local" data-followup-date="${esc(r.id)}" value="${followupTime(r)===null?'':esc(localDateTime(r.nextFollowUpAt))}"></label><div class="sale-actions">${r.email?button('Email','followup-email',r.id):''}${r.phone?`<a class="btn ghost sm" href="tel:${esc(String(r.phone).replace(/[^+\d]/g,''))}">Call</a>`:''}${button('Tomorrow','followup-tomorrow',r.id)}${button('In 3 days','followup-three',r.id)}${button('Done','followup-done',r.id)}</div></div></article>`).join('')||empty('No follow-ups in this group.')}</div>`);}
  async function saveFollowup(r,date,label){if(r&&followupsOff(r))throw Error('Follow-ups are off for this customer. Enable reminders on their customer record first.');if(!r||!isOpen(r))throw Error('Only open opportunities need sales follow-ups.');const previous={nextFollowUpAt:r.nextFollowUpAt,salesHistory:r.salesHistory};r.nextFollowUpAt=date;r.salesHistory=[...(r.salesHistory||[]),{at:Date.now(),label}];try{await syncRecordToSupabase(r);saveState();render();openFollowups();toast('Follow-up updated.');}catch(e){Object.assign(r,previous);throw e;}}
  function followupLabel(r) {
    if(followupsOff(r))return '<span class="sale-followup sale-followup-unset">Follow-ups off</span>';
    if (!isOpen(r)) return "";
    const t = followupTime(r);
    if (t == null) return '<span class="sale-followup sale-followup-unset">No follow-up scheduled</span>';
    return `<span class="sale-followup ${isOverdue(r) ? 'sale-overdue' : ''}">${isOverdue(r) ? 'Overdue' : 'Follow-up'} · ${esc(dates(t))}</span>`;
  }
  function stepButton(r) {
    const step = nextStep(r);
    return step.action === 'call' ? `<a class="btn ghost sm" href="tel:${esc(r.phone.replace(/[^+\d]/g, ''))}">${esc(step.label)}</a>` : button(step.label, step.action, r.id);
  }
  function nextButton(r) {
    return `<div class="sale-next-action">${stepButton(r).replace('class="btn ', 'class="btn sale-next ')}<p>${esc(nextStep(r).note)}</p></div>`;
  }
  function contactActions(r) {
    return `${r.phone ? `<a class="btn ghost sm" href="tel:${esc(r.phone.replace(/[^+\d]/g, ""))}" aria-label="Call ${esc(r.name || 'customer')}">Call</a>` : ""}${r.email ? `<a class="btn ghost sm" href="mailto:${esc(r.email)}">Email</a>` : ""}`;
  }
  function recordActions(r) {
    const step = nextStep(r);
    return `<div class="sale-record-actions" aria-label="Actions for ${esc(r.name || 'customer')}">${contactActions(r)}${step.action !== 'contact' ? button('Contact', 'contact', r.id) : ''}${step.action !== 'quote' && P.key(r) !== 'lost' ? button(M.won(r) ? 'New quote' : 'Build quote', 'quote', r.id) : ''}${button('History', 'history', r.id)}${button('Edit customer', 'customer-edit', r.id)}</div>`;
  }
  function stageControl(r) {
    if (uiStage(r) === 'completed') return field('Sales stage', '<span>Completed</span>');
    return field("Sales stage", `<select data-sale-stage="${esc(r.id)}" aria-label="Sales stage">${options(stages.map((s) => [s.key, s.label]), P.key(r))}</select>`);
  }
  function recordHeading(r) {
    return `<button type="button" class="sale-record-open" data-sale-action="detail" data-id="${esc(r.id)}" aria-label="Open ${esc(r.name || 'Unnamed enquiry')}">${esc(r.name || "Unnamed enquiry")}</button>`;
  }
  function customerInfo(r) {
    return `${r._customerMissing?'<p class="sale-warning" role="status">Customer details need repair. Use Edit customer details to add the missing name; this job is excluded from automatic saving until repaired.</p>':''}<div class="sale-section-head"><div><span class="sale-eyebrow">CUSTOMER</span><h3>Contact &amp; property</h3></div>${button('Edit customer details', 'customer-edit', r.id)}</div><dl class="sale-dl"><dt>Name</dt><dd>${esc(r.name || 'Not set')}</dd><dt>Email</dt><dd>${r.email ? `<a href="mailto:${esc(r.email)}">${esc(r.email)}</a>` : 'Not set — add an email to send quotes'}</dd><dt>Phone</dt><dd>${r.phone ? `<a href="tel:${esc(r.phone.replace(/[^+\d]/g, ''))}">${esc(r.phone)}</a>` : 'Not set — add a phone number'}</dd><dt>Property</dt><dd>${esc([r.address, r.suburb].filter(Boolean).join(', ') || 'Not set — add the property to quote in Earth')}</dd><dt>Received</dt><dd>${esc(dates(M.leadTime(r)))}</dd><dt>Lead source</dt><dd>${esc(r.source || 'Manual')}</dd></dl><div class="sale-actions">${contactActions(r)}${button('Contact customer', 'contact', r.id)}${button('Conversations', 'customer-conversations', r.id)}</div><p class="sale-muted">Customer details are shared across this customer's opportunities. Sales notes below belong to this opportunity.</p>`;
  }
  function detailNextActions(r) {
    return `${P.key(r) === 'won' ? button('Open jobs & invoices', 'nav', 'operations') : P.key(r) === 'lost' ? button('View sales history', 'history', r.id) : stepButton(r)}${button('Set follow-up / add notes', 'sales-plan', r.id)}`;
  }
  function refreshCustomerSummary() {
    const detail = document.getElementById('view-detail'), r = record(activeId);
    if (!r || !detail.classList.contains('active') || !detail.querySelector('#sale-customer')) return;
    // Shared customer saves rerender the list. Refresh contact context here while
    // preserving any unsaved owner, follow-up, value or notes in the sales plan.
    detail.querySelector('.sale-head h2').textContent = r.name || 'Sales opportunity';
    detail.querySelector('.sale-head p').textContent = r.address || 'Property address not set';
    detail.querySelector('#sale-customer').innerHTML = customerInfo(r);
    const next = detail.querySelector('.sale-detail-next');
    next.querySelector('h3').textContent = nextStep(r).label;
    next.querySelector('p').textContent = nextStep(r).note;
    next.querySelector('.sale-actions').innerHTML = detailNextActions(r);
  }
  function card(r) {
    const age = M.leadTime(r), value = window.TK_LEADS.value(r), grade = window.TK_LEADS.grade(r);
    return `<article class="sale-card sale-opportunity" draggable="${uiStage(r) !== 'completed'}" data-record="${esc(r.id)}" aria-label="${esc(r.name || 'Unnamed enquiry')}">
      <div class="sale-card-top">${recordHeading(r)}<div class="sale-card-value"><strong>${esc(window.TK_SM8_PRICING?.total(r,value == null?'Not estimated':money(value))||(value == null?'Not estimated':money(value)))}</strong><small>${esc(window.TK_SM8_PRICING?.label(r,r.total>0?'Quote incl. GST':'Estimated value')||(r.total>0?'Quote incl. GST':'Estimated value'))}</small></div></div>
      <p class="sale-card-address">${esc(r.address || "Property address needed")}</p>${window.TK_LEAD_REQUEST?.render(r)||''}${window.TK_SM8_PRICING?.render(r,{compact:true})||(!window.TK_LEAD_REQUEST?.requests(r)?.length?`<p class="sale-card-services">${esc(servicesLabel(r))}</p>`:'')}
      <div class="sale-tags"><span>${esc(r.source || "Manual")}</span><span title="${esc(grade.description)}">${esc(grade.label)}</span><span>${age ? Math.max(0, Math.floor((Date.now() - age) / 86400000)) + "d old" : "Age unknown"}</span></div>
      ${followupLabel(r)}<div class="sale-card-footer">${nextButton(r)}<details class="sale-card-tools"><summary>Manage</summary><div>${salespersonControl(r)}${recordActions(r)}<div class="sale-card-stage">${stageControl(r)}</div></div></details></div></article>`;
  }
  function referenceJobTime(r) {
    return new Date(r.scheduledDateISO + 'T00:00:00').getTime() + (Number.isFinite(r.scheduledStartMin) ? r.scheduledStartMin : 0) * 60000;
  }
  function referenceRail(r) {
    const current = r.stage === 'paid' ? 5 : r.stage === 'completed' ? 4 : r.stage === 'scheduled' ? 3 : P.key(r) === 'won' ? 2 : P.key(r) === 'quoted' ? 1 : 0;
    return `<span class="ref-stage-rail" role="img" aria-label="${esc(stageLabel(r))}${r.stage === 'scheduled' ? ', scheduled' : r.stage === 'paid' ? ', paid' : ''}">${Array.from({length:6},(_,i)=>`<i class="${P.key(r)==='lost' ? '' : i<current?'ref-stage-done':i===current?'ref-stage-current':''}"></i>`).join('')}</span>`;
  }
  function referenceRow(r, compact=false) {
    const value=window.TK_LEADS.value(r), age=M.leadTime(r);
    const status=isOverdue(r) ? 'Follow-up overdue, '+dates(r.nextFollowUpAt) : r.stage==='scheduled' ? 'Scheduled, '+(r.scheduledDate||r.scheduledDateISO||'date to confirm') : r.stage==='won' ? 'Accepted, arrange delivery' : P.key(r)==='new' ? (age ? 'Enquiry received '+dates(age) : 'New enquiry, date not recorded') : P.key(r)==='quoted' ? (r.quoteSentAt ? 'Quote sent '+dates(r.quoteSentAt) : 'Quote sent') : stageLabel(r);
    return `<article class="ref-opportunity${compact?' ref-compact-row':''}" data-record="${esc(r.id)}"><div class="ref-row-customer">${recordHeading(r)}<small>${esc(r.address||r.suburb||'Property address needed')}</small></div><p class="ref-row-services">${esc(servicesLabel(r))}</p>${referenceRail(r)}<p class="ref-row-status${isOverdue(r)?' ref-urgent':''}">${esc(status)}</p><div class="ref-row-value"><strong>${esc(window.TK_SM8_PRICING?.total(r,value==null?'Not estimated':money(value))||(value==null?'Not estimated':money(value)))}</strong><small>${esc(stageLabel(r))}</small></div><div class="ref-row-action">${compact?(P.key(r)==='new'?button('Build quote','quote',r.id):stepButton(r)):stepButton(r)}</div>${compact?'':`<details class="ref-row-manage"><summary>Manage</summary><div>${salespersonControl(r)}${recordActions(r)}${stageControl(r)}${button('Set follow-up / add notes','sales-plan',r.id)}${window.TK_LEAD_REQUEST?.render(r)||''}${window.TK_SM8_PRICING?.render(r,{compact:true})||''}</div></details>`}</article>`;
  }
  function resultBar(count, total, filtered, action, context) {
    return `<div class="sale-results"><p role="status" aria-live="polite" aria-atomic="true">Showing <strong>${count}</strong> of <strong>${total}</strong> opportunities <span>· ${esc(context)}</span></p>${button('Reset filters', action, '', filtered ? '' : 'disabled')}</div>`;
  }
  function scopeButtons(action, selected, choices) {
    return `<div class="sale-scope-tabs" role="group" aria-label="Opportunity filters">${choices.map(([key, label, count]) => `<button type="button" class="btn ${selected === key ? 'accent' : 'ghost'}" data-sale-action="${action}" data-id="${key}" aria-pressed="${selected === key}">${esc(label)} <span>${count}</span></button>`).join('')}</div>`;
  }
  render = function () {
    if (typeof saveState === "function") saveState();
    document.getElementById("cnt-leads").textContent = window.TK_NOVA_LEAD_MANAGER?.pendingLeads().length || 0;
    const pipelineRecords = records.filter(r => uiStage(r) !== 'new').filter(r => pipelineShowOlder || P.recent(r)).sort(P.newestFirst);
    const scopeStages = uiStages().filter(s => s.key !== 'new').filter(s => (pipelineScope === 'all' ? !['completed','lost'].includes(s.key) : false) || (pipelineScope === 'open' ? !['won', 'lost', 'completed'].includes(s.key) : s.key === pipelineScope));
    let list = pipelineRecords.filter(r => pipelineScope === 'all' ? !['completed','lost'].includes(uiStage(r)) : inScope(r, pipelineScope));
    if (pipelineSearch.trim()) list = list.filter(r => [r.name, r.address, r.email, r.phone, r.source].join(' ').toLowerCase().includes(pipelineSearch.trim().toLowerCase()));
    if (pipelineDueOnly) list = list.filter(isOverdue);
    const filterCount = Number(Boolean(pipelineSearch.trim())) + Number(pipelineDueOnly) + Number(['completed', 'lost'].includes(pipelineScope));
    const allowed=scopeStages;
    if(!allowed.some(stage=>stage.key===pipelineSection))pipelineSection=(allowed.find(stage=>list.some(r=>uiStage(r)===stage.key))||allowed[0])?.key||'';
    const sectionRecords=list.filter(r=>uiStage(r)===pipelineSection);
    const pageSize=10, pageCount=Math.max(1,Math.ceil(sectionRecords.length/pageSize));
    pipelinePage=Math.max(0,Math.min(pipelinePage,pageCount-1));
    const visibleStages=pipelineLayout==='board'?allowed:allowed.filter(stage=>stage.key===pipelineSection);
    const activeTabs=uiStages().filter(stage=>stage.key!=='new'&&!['completed','lost'].includes(stage.key));
    const summaryGroups = [['Preparing quotes', list.filter(r=>P.key(r)==='contacted')], ['Quotes out',list.filter(r=>P.key(r)==='quoted')], ['Accepted, not scheduled',list.filter(r=>r.stage==='won')], ['Scheduled',list.filter(r=>r.stage==='scheduled')]];
    document.getElementById('view-pipeline').innerHTML = `<div class="ref-pipeline">` + header('Pipeline', list.length + ' opportunities, ' + money(list.reduce((n,r)=>n+(window.TK_SM8_PRICING?.amount(r) ?? window.TK_LEADS.value(r) ?? 0),0)) + ' in this view. Newest first · '+(pipelineShowOlder?'all dates':'last 7 days; older leads kept in history'), `<div class="ref-view-toggle" role="group" aria-label="Pipeline layout">${button('List','pipeline-layout','list',`aria-pressed="${pipelineLayout==='list'}"`)}${button('Board','pipeline-layout','board',`aria-pressed="${pipelineLayout==='board'}"`)}</div>` + button('New quote', 'quote-home') + `<details class="nlm-tools"><summary>Pipeline tools</summary><div>${button('+ New lead', 'new')}${button('Follow-ups', 'followups')}${button('Activity & replies', 'activity')}${button('Pipeline settings', 'stages')}</div></details>`) +
      `<div class="ref-kpi-band ref-pipeline-summary">${summaryGroups.map(([label,rs])=>kpi(label,money(rs.reduce((n,r)=>n+(window.TK_SM8_PRICING?.amount(r) ?? window.TK_LEADS.value(r) ?? 0),0)),rs.length+' opportunities in this view')).join('')}</div>` +
      `<div class="sale-pipeline-toolbar"><button type="button" id="pipeline-filter-toggle" class="btn ghost sale-pipeline-filter-toggle" data-sale-action="pipeline-filters" aria-expanded="${pipelineFiltersOpen}" aria-controls="pipeline-filter-panel">Filters${filterCount ? ` <span class="sale-filter-count" aria-label="${filterCount} active filters">${filterCount}</span>` : ''}</button><div id="pipeline-filter-panel" class="sale-pipeline-filter-panel" data-open="${pipelineFiltersOpen}">${scopeButtons('pipeline-scope', pipelineScope, [['all', 'All active', pipelineRecords.filter(r=>!['completed','lost'].includes(uiStage(r))).length], ['open', 'Open opportunities', pipelineRecords.filter(isOpen).length], ['won', 'Quote confirmed', pipelineRecords.filter(r => uiStage(r) === 'won').length]])}<details class="sale-past-jobs"><summary>${pipelineScope==='completed'?'Completed':pipelineScope==='lost'?'Cancelled':'Past jobs'} <span>${pipelineRecords.filter(r=>['completed','lost'].includes(uiStage(r))).length}</span><span aria-hidden="true">⌄</span></summary><div class="sale-past-menu">${scopeButtons('pipeline-scope',pipelineScope,[['completed','Completed',pipelineRecords.filter(r=>uiStage(r)==='completed').length],['lost','Cancelled',pipelineRecords.filter(r=>uiStage(r)==='lost').length]])}</div></details>
      <label class="sale-check"><input type="checkbox" id="pipeline-older" ${pipelineShowOlder ? 'checked' : ''}> Show leads older than 7 days</label>${field('Search pipeline', `<input id="pipeline-search" type="search" value="${esc(pipelineSearch)}" placeholder="Customer, address or source">`)}<label class="sale-check"><input type="checkbox" id="pipeline-due" ${pipelineDueOnly ? 'checked' : ''}> Follow-ups overdue</label></div></div>` +
      resultBar(pipelineLayout==='list'?sectionRecords.length:list.length, pipelineRecords.length, pipelineScope !== 'all' || pipelineSearch || pipelineDueOnly, 'pipeline-reset', pipelineDueOnly ? 'Overdue follow-ups' : pipelineScope === 'all' ? 'Active stages' : pipelineScope === 'open' ? 'Open opportunities' : uiStages().find(s => s.key === pipelineScope)?.label || pipelineScope) +
      `<div class="pipeline-section-navigation"><div class="pipeline-section-tabs" role="tablist" aria-label="Pipeline sections">${activeTabs.map(stage=>`<button type="button" class="btn ghost" id="pipeline-tab-${esc(stage.key)}" role="tab" aria-selected="${pipelineSection===stage.key}" tabindex="${pipelineSection===stage.key||(!activeTabs.some(active=>active.key===pipelineSection)&&activeTabs[0]?.key===stage.key)?'0':'-1'}" aria-controls="pipeline-stage-panel" data-sale-action="pipeline-section" data-id="${esc(stage.key)}">${esc(stage.label)} <span>${pipelineRecords.filter(r=>uiStage(r)===stage.key).length}</span></button>`).join('')}</div><details class="sale-past-jobs pipeline-archive-tabs"><summary>${['completed','lost'].includes(pipelineSection)?esc(stageLabel({stage:pipelineSection==='lost'?'cancelled':'completed'})):'Past jobs'}</summary><div class="sale-past-menu">${uiStages().filter(stage=>['completed','lost'].includes(stage.key)).map(stage=>button(stage.label+' ('+pipelineRecords.filter(r=>uiStage(r)===stage.key).length+')','pipeline-section',stage.key)).join('')}</div></details></div>` +
      (!list.length ? `<div class="sale-no-results">${empty('No matching opportunities. Reset filters to see your pipeline.')}${button('Reset filters', 'pipeline-reset')}</div>` : '') +
      `<div class="${pipelineLayout==='board'?'sale-kanban':'ref-pipeline-list'}" id="pipeline-stage-panel" role="${pipelineLayout==='board'?'region':'tabpanel'}" aria-label="${esc(uiStages().find(stage=>stage.key===pipelineSection)?.label||'Pipeline')}" style="--pipeline-columns:${scopeStages.length}">${visibleStages.map(s => {
        const allSectionRecords = list.filter(r => uiStage(r) === s.key);
        const rs=pipelineLayout==='board'?allSectionRecords:allSectionRecords.slice(pipelinePage*pageSize,(pipelinePage+1)*pageSize);
        return `<section class="${pipelineLayout==='board'?'sale-column':'ref-pipeline-group'}" id="pipeline-${esc(s.key)}" ${s.key === 'completed' ? '' : `data-drop-stage="${esc(s.key)}"`}><header><h3>${esc(s.label)} <span>${allSectionRecords.length}</span></h3><small>${esc(money(allSectionRecords.reduce((n, r) => n + (window.TK_SM8_PRICING?.amount(r) ?? window.TK_LEADS.value(r) ?? 0), 0)))}</small><p>${esc(s.description || defaults.find(d => d.key === s.key)?.description || '')}</p></header>${pipelineLayout==='board' ? rs.map(card).join('') || empty('No opportunities in this stage') : `<div class="ref-rows">${rs.map(r=>referenceRow(r)).join('')||empty('No opportunities in this stage')}</div>`}</section>`;
      }).join('')}</div>${pipelineLayout==='list'?`<div class="pipeline-pagination"><span>${sectionRecords.length?pipelinePage*pageSize+1:0}–${Math.min((pipelinePage+1)*pageSize,sectionRecords.length)} of ${sectionRecords.length} in this section</span><div>${button('Previous','pipeline-page',pipelinePage-1,pipelinePage===0?'disabled':'')}${button('Next','pipeline-page',pipelinePage+1,pipelinePage>=pageCount-1?'disabled':'')}</div></div>`:''}</div>`;
    refreshCustomerSummary();
    renderLeads();
  };
  function leadsTable(rs) {
    return `<div class="sale-table-wrap sale-leads-table-wrap"><table class="sale-table sale-leads-table"><caption class="sale-sr-only">Sales opportunities and next actions</caption><thead><tr>${['Customer / property', 'Stage / source', 'Value', 'Next step', 'Actions'].map(t => `<th scope="col">${t}</th>`).join('')}</tr></thead><tbody>${rs.map(r => `<tr data-record="${esc(r.id)}"><td data-label="Customer / property">${recordHeading(r)}<p>${esc(r.address || 'Property address needed')}</p><small>${esc(servicesLabel(r))}</small>${window.TK_LEAD_REQUEST?.render(r)||''}</td><td data-label="Stage / source"><div class="sale-state-row">${stageBadge(r)}</div><p>${esc(r.source || 'Manual')} · ${esc(r.salespersonName || 'Unassigned')}</p>${stageControl(r)}</td><td data-label="Value"><strong>${esc(window.TK_SM8_PRICING?.total(r,window.TK_LEADS.value(r)==null?'Not estimated':money(window.TK_LEADS.value(r)))||(window.TK_LEADS.value(r)==null?'Not estimated':money(window.TK_LEADS.value(r))))}</strong><p>${esc(window.TK_SM8_PRICING?.label(r,r.total>0?'Saved quote':'Estimate')||(r.total>0?'Saved quote':'Estimate'))}</p>${window.TK_SM8_PRICING?.render(r,{compact:true})||''}</td><td data-label="Next step">${followupLabel(r)}${nextButton(r)}</td><td data-label="Actions">${recordActions(r)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  function renderLeads() {
    let rs = records.filter(r => inScope(r, stageFilter || 'open'));
    if (search.trim()) rs = rs.filter(r => [r.name, r.email, r.phone, r.address, r.source].join(' ').toLowerCase().includes(search.trim().toLowerCase()));
    if (sourceFilter) rs = rs.filter(r => (r.source || 'Manual') === sourceFilter);
    if (leadsDueOnly) rs = rs.filter(isOverdue);
    rs = window.TK_LEADS.sort(rs, leadSort);
    const sources = [...new Set(records.map(r => r.source || 'Manual'))].sort();
    const filtered = search || sourceFilter || stageFilter || leadsDueOnly || leadSort !== 'newest';
    document.getElementById('view-leads').innerHTML = header('Leads', 'Know who needs a response, what to do next, and which enquiries are ready to quote.', button('+ New lead', 'new') + button('Build a quote', 'quote-home') + button('Import', 'import')) +
      `<div class="sale-leads-overview">${scopeButtons('leads-scope', stageFilter, [['', 'Open leads', records.filter(isOpen).length], ['all', 'All opportunities', records.length], ['won', 'Quote confirmed', records.filter(r => uiStage(r) === 'won').length], ['completed', 'Completed', records.filter(r => uiStage(r) === 'completed').length], ['lost', 'Cancelled', records.filter(r => P.key(r) === 'lost').length]])}</div>` +
      `<div class="sale-filters">${field('Search leads', `<input id="sale-search" type="search" value="${esc(search)}" placeholder="Name, email, phone or address">`)}${field('Source', `<select data-sale-filter="source">${options([['', 'All sources'], ...sources.map(s => [s, s])], sourceFilter)}</select>`)}${field('Sales stage', `<select data-sale-filter="stage">${options([['', 'All open stages'], ['all', 'All opportunities'], ...uiStages().map(s => [s.key, s.label])], stageFilter)}</select>`)}${field('Sort by', `<select data-sale-filter="sort">${options([['newest','Newest first'],['oldest','Oldest first'],['value-high','Highest estimated value'],['value-low','Lowest estimated value'],['followup','Follow-up due first'],['name','Customer name']],leadSort)}</select>`)}<label class="sale-check"><input type="checkbox" id="sale-leads-due" ${leadsDueOnly ? 'checked' : ''}> Follow-ups overdue</label></div>` +
      `<div class="sale-leads-results">${resultBar(rs.length, records.length, filtered, 'leads-reset', leadsDueOnly ? 'Overdue follow-ups' : stageFilter === 'all' ? 'All stages' : stageFilter ? uiStages().find(s => s.key === stageFilter)?.label || stageFilter : 'Open leads')}<div class="sale-layout-switch" role="group" aria-label="Lead layout">${['cards', 'table'].map(layout => `<button class="btn ghost sm" data-sale-action="leads-layout" data-id="${layout}" aria-pressed="${leadLayout === layout}">${layout === 'cards' ? 'Cards' : 'Table'}</button>`).join('')}</div></div>` +
      (rs.length ? leadLayout === 'table' ? leadsTable(rs) : `<div class="sale-lead-grid">${rs.map(card).join('')}</div>` : `<div class="sale-no-results">${empty('No matching enquiries. Add a lead, import contacts or reset your filters.')}${button('Reset filters', 'leads-reset')}${button('+ New lead', 'new')}</div>`);
  }
  async function move(r, key) {
    if (!r) return;
    if (M.won(r) && !["won","lost"].includes(key)) {
      toast(
        "Won sales stay recorded. Create a new opportunity for further work.",
      );
      return;
    }
    if (key === "won" && !M.won(r)) {
      if (
        !sb ||
        !currentBusinessId ||
        !r.quoteId ||
        !r.jobId ||
        !(r.total > 0) ||
        !r.services?.length
      ) {
        toast("Save a sent quote on this opportunity before marking it won.");
        render();
        return;
      }
      // Persist the linked job's current commercial snapshot before accepting it.
      try {
        await syncRecordToSupabase(r);
      } catch (e) {
        toast("Could not save quote: " + e.message);
        return;
      }
      if (M.won(r)) {
        render();
        renderActive();
        return;
      }
    }
    const at = Date.now();
    if (key === "lost") {
      const reason = prompt("Why is this being cancelled?");
      if (!reason?.trim()) return;
      if(M.won(r)){r.cancelReason=reason.trim().slice(0,500);r.cancelledAt=at;}
      else{r.lostReason=reason.trim().slice(0,500);r.lostAt=at;}
      r.stage = "cancelled";
    } else {
      r.stage = key;
      if (key === "won") r.wonAt = r.wonAt || at;
      if (
        ["contacted", "qualified", "quoting", "quoted", "followup"].includes(
          key,
        )
      )
        r.firstResponseAt = r.firstResponseAt || at;
      if (key === "qualified") r.qualifiedAt = r.qualifiedAt || at;
    }
    r.salesHistory = [
      ...(r.salesHistory || []),
      { at, to: key, label: stages.find((x) => x.key === key)?.label || key },
    ];
    metrics = null;
    try {
      if (sb && currentBusinessId) await syncRecordToSupabase(r);
      render();
      renderActive();
      toast("Opportunity updated");
    } catch (e) {
      toast("Could not save: " + e.message);
      await loadFromSupabase();
    }
  }
  openDetail = function (id) {
    const r = record(id);
    if (!r) return;
    activeId = r.id;
    const map = mappings.find(m => m.local_id === r.jobId && m.object_type === "job"), step = nextStep(r);
    const stagePath = defaults.map(s => `<li ${s.key === P.key(r) ? 'aria-current="step"' : ''}><span>${esc(s.label)}</span></li>`).join('');
    document.getElementById("view-detail").innerHTML =
      header(r.name || "Sales opportunity", r.address || "Property address not set", button('← Pipeline', 'pipeline') + button('Leads', 'nav', 'leads') + button(M.won(r) ? 'New quote for this customer' : 'Build quote', 'quote', r.id)) +
      `<section class="sale-detail-summary" aria-label="Opportunity overview"><div class="sale-state-row">${stageBadge(r)}${followupLabel(r)}</div><ol class="sale-stage-path" aria-label="Sales stages">${stagePath}</ol><div class="sale-detail-next"><div><span class="sale-eyebrow">${isOpen(r) ? 'NEXT STEP' : 'OUTCOME'}</span><h3>${esc(step.label)}</h3><p>${esc(step.note)}</p></div><div class="sale-actions">${detailNextActions(r)}</div></div></section>
      <nav class="sale-detail-nav" aria-label="Opportunity sections"><a href="#sale-customer">Customer</a><a href="#sale-plan">Sales plan</a><a href="#sale-quote">Quote &amp; handoff</a><a href="#sale-history">Sales history</a></nav>
      <div class="sale-detail-layout"><div>
      <section class="sale-panel" id="sale-customer">${customerInfo(r)}<p class="sale-muted">${esc(window.TK_LEAD_RESPONSE?.responseSummary(r,typeof staff!=='undefined'?staff:[])||'Not responded to')}</p></section>${window.TK_LEAD_REQUEST?.renderAnswers(r)||''}
      <section class="sale-panel" id="sale-plan"><span class="sale-eyebrow">SALES PLAN</span><h3 tabindex="-1">Owner, follow-up &amp; notes</h3>${followupControl(r)}${stageControl(r)}<p class="sale-muted">Contact and quote stages also update after a successful send. Confirming a sale requires a saved, complete quote.</p>
      <div class="sale-form-pair">${field('Estimated opportunity value', `<input id="sale-opportunity" type="number" min="0" step="0.01" value="${esc(r.opportunityValue || 0)}">`)}${field('Salesperson', `<select id="sale-assignee">${salespersonOptions(r)}</select>`)}</div>${field('Next follow-up', `<input id="sale-followup" type="datetime-local" ${followupsOff(r)?'disabled':''} value="${followupTime(r) == null ? '' : esc(localDateTime(r.nextFollowUpAt))}">`)}${followupLabel(r)}${field('Sales notes', `<textarea id="sale-notes" rows="4" placeholder="What did you agree? What should happen next?">${esc(r.salesNotes || r.jobNotes || '')}</textarea>`)}${button('Save sales details', 'save-details', r.id)}</section></div>
      <div>${window.TK_LEAD_REQUEST?.render(r)||''}${window.TK_SM8_PRICING?.render(r)||''}<section class="sale-panel" id="sale-quote"><span class="sale-eyebrow">QUOTE</span><h3>Quote &amp; profitability</h3><p class="sale-quote-services">${esc(servicesLabel(r))}</p>${table(['Metric', 'Value'], [
        ['Original TurnKey quote (incl. GST)', r.quoteId||r.total>0?money(r.total||0):'No TurnKey quote saved'],
        ['Estimated delivery costs', moneySafe(r.estimatedCost)],
        ['Estimated margin', r.estimatedMarginPct == null ? 'Unavailable' : r.estimatedMarginPct + '%'],
        ['Quote sent', dates(r.quoteSentAt)], ['Sale won', dates(M.winTime(r))]
      ])}<div class="sale-actions sale-quote-actions">${button(M.won(r) ? 'New quote for this customer' : 'Build quote', 'quote', r.id)}${!M.won(r) && (r.services || []).length ? button('Edit saved quote', 'edit-quote', r.id) : ''}${r.quotePublicToken ? `<a class="btn ghost" target="_blank" rel="noopener" href="quote.html?t=${encodeURIComponent(r.quotePublicToken)}">Open customer quote</a>` : ''}${!M.won(r) && r.quoteId && r.total > 0 ? button('Confirm quote accepted', 'confirm-sale', r.id) : ''}${button('Quote history', 'versions', r.id)}${!M.won(r) && r.total > 0 ? button('Send quote to ServiceM8', 'handoff-quote', r.id) : ''}</div>${!r.quoteId ? '<p class="sale-muted">No saved quote yet. Build a quote in Earth to start quoting this opportunity.</p>' : ''}<div id="sale-versions" tabindex="-1" aria-live="polite"></div>
      <div class="sale-handoff"><h3>ServiceM8 handoff</h3><p>Manage this job in TurnKey, or transfer it to your connected ServiceM8 account for delivery and billing.</p>${map ? `<a class="btn accent" target="_blank" rel="noopener" href="https://go.servicem8.com/OpenJob/${encodeURIComponent(map.external_uuid)}">Open in ServiceM8</a><p class="sale-muted">ServiceM8: ${esc(map.snapshot?.status || 'Transferred')} · Last checked ${esc(dates(map.synced_at))}</p>` : button('Transfer approved sale', 'handoff', r.id, M.won(r) ? '' : 'disabled')}${!map && !M.won(r) ? '<p class="sale-muted">Available after the customer accepts a saved quote.</p>' : ''}${!map && M.won(r) && !r.quoteId && r.jobId ? '<p class="sale-muted">This sale predates quote tracking — no quote was ever saved for it. Transferring will ask you to review its recorded amount and services before creating one.</p>' : ''}</div></section></div></div>
      <section class="sale-panel" id="sale-history"><span class="sale-eyebrow">ACTIVITY</span><h3 tabindex="-1">Sales history</h3>${(r.salesHistory || []).length ? `<ol class="sale-history-list">${r.salesHistory.slice().reverse().map(e => `<li><strong>${esc(e.label || e.to)}</strong><time>${esc(dates(e.at))}</time></li>`).join('')}</ol>` : empty('Historical stage timestamps are not available for this record.')}</section>`;
    switchView("detail");
  };
  function localDateTime(value) {
    const d = new Date(value);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16);
  }
  function goalReport(g) {
    return M.report(
      records.filter(
        (r) =>
          !g.salesperson_id || r.assignedSalespersonId === g.salesperson_id,
      ),
      { range: { start: Date.parse(g.starts_at), end: Date.parse(g.ends_at) } },
    );
  }
  function canRecoverLegacyGoals() {
    try {
      const owner = localStorage.getItem(STORE_KEY + ":legacy-goals-owner");
      return (
        !!currentBusinessId &&
        !owner &&
        Array.isArray(
          JSON.parse(
            localStorage.getItem(STORE_KEY + ":legacy-unassigned") || "{}",
          ).goals,
        ) &&
        JSON.parse(
          localStorage.getItem(STORE_KEY + ":legacy-unassigned") || "{}",
        ).goals.length > 0
      );
    } catch {
      return false;
    }
  }
  renderGoals = function () {
    document.getElementById("view-goals").innerHTML =
      header(
        "Goals & forecasts",
        "Clear targets, a visible gap, and the pace needed to close it.",
        button("+ New goal", "goal-new") +
          (canRecoverLegacyGoals()
            ? button("Recover earlier device goals", "recover-goals")
            : ""),
      ) +
      notice() +
      `<div class="sale-lead-grid">${
        cloudGoals
          .map((g) => {
            const r = goalReport(g),
              cur = {
                revenue: r.bookedSales,
                leads: r.leads,
                quotes: r.quotes,
                conversion: r.conversion == null ? null : r.conversion * 100,
                margin:
                  r.estimatedMargin == null ? null : r.estimatedMargin * 100,
              }[g.metric],
              gap = Math.max(0, Number(g.target) - (cur || 0)),
              days = Math.max(
                1,
                Math.ceil((Date.parse(g.ends_at) - Date.now()) / 86400000),
              );
            return `<article class="sale-panel"><span class="sale-eyebrow">${esc(g.metric)}</span><h3>${esc(g.label)}</h3><p>${esc(new Date(g.starts_at).toLocaleDateString())} – ${esc(new Date(g.ends_at).toLocaleDateString())}</p><strong class="sale-number">${cur == null ? "Unavailable" : g.metric === "revenue" ? money(cur) : cur.toFixed(1)} / ${g.metric === "revenue" ? money(g.target) : esc(g.target)}</strong><progress max="100" value="${cur == null ? 0 : Math.min(100, (cur / Number(g.target)) * 100)}" aria-label="Goal progress"></progress><p>${g.metric === "revenue" ? money(gap) + " remaining · " + money(gap / days) + " per day" + (r.averageSale ? " · about " + Math.ceil(gap / r.averageSale) + " average sales" : "") : "Gap: " + gap.toFixed(1)}</p><p>${esc(g.reward || "")}</p>${button("Delete", "goal-delete", g.id)}</article>`;
          })
          .join("") ||
        empty(
          "Create a weekly, monthly, quarterly or annual target. Goals are stored against your business account.",
        )
      }</div>${goals.length ? `<section class="sale-panel"><h3>Earlier device-only goals</h3><p>These goals have no reporting dates. They are preserved below; create a dated account goal to track an equivalent target across devices.</p>${goals.map((g) => `<p>${esc(g.label)} · target ${esc(g.target)} · ${esc(g.reward)}</p>`).join("")}</section>` : ""}<section class="sale-panel"><h3>Current pipeline forecast</h3><strong class="sale-number">${money(currentReport().forecast)}</strong><p>Probability-weighted potential sales; not confirmed revenue.</p></section>`;
  };
  function modal(title, html) {
    let el = document.getElementById("sales-dialog");
    if (!el) {
      el = document.createElement("dialog");
      el.id = "sales-dialog";
      document.body.append(el);
    }
    el.innerHTML = `<div class="sale-dialog-head"><h2>${esc(title)}</h2>${button("Close", "dialog-close")}</div>${html}<p id="sales-dialog-error" role="alert"></p>`;
    el.showModal();
  }
  function quotePickerRows(query='') {
    const q=query.trim().toLowerCase();
    const groups=typeof groupRecordsByCustomer==='function' ? groupRecordsByCustomer() : records.map(r=>({customerId:r.customerId,name:r.name,email:r.email,phone:r.phone,address:r.address,suburb:r.suburb,jobs:[r]}));
    const matches=groups.filter(g=>g.jobs.some(r=>!M.won(r)) && (!q||[g.name,g.email,g.phone,g.address,g.suburb].some(v=>String(v||'').toLowerCase().includes(q)))).slice(0,12);
    return matches.map(g=>{const r=g.jobs.find(x=>!M.won(x))||g.jobs[0];return `<button type="button" class="sale-card" style="width:100%;text-align:left" data-sale-action="quote-select" data-id="${esc(r.id)}"><b>${esc(g.name||'New customer')}</b><div class="sale-muted">${esc([g.address,g.phone,g.email].filter(Boolean).join(' · '))}</div></button>`;}).join('')||'<p class="sale-muted">No matching opportunities. Create a customer below or adjust the search.</p>';
  }
  function openQuotePicker(query='') {
    modal('Build a quote in Google Earth', `<p>Choose a customer to open their property in Google Earth. Measurements, pricing and expenses return to their TurnKey file.</p><label class="sale-field"><span>Search customers</span><input id="sale-quote-search" type="search" value="${esc(query)}" placeholder="Name, phone, email or address"></label><div id="sale-quote-results">${quotePickerRows(query)}</div><hr><form id="sale-quote-new"><h3>New customer</h3>${field('Name','<input name="name" required maxlength="160" autocomplete="name">')}${field('Phone','<input name="phone" maxlength="80" autocomplete="tel">')}${field('Email','<input name="email" type="email" maxlength="254" autocomplete="email">')}${field('Property address','<input name="address" required maxlength="500" autocomplete="street-address">')}<button class="btn accent quote-launch-btn" type="submit">Create customer &amp; open Google Earth</button></form>`);
    document.getElementById('sale-quote-search')?.focus();
  }
  // Only the settings endpoint persists automation. Editing this form never sends mail.
  let followupHistorySerial = 0, followupHistoryOffset = 0, followupHistoryItems = [];
  const followupHistoryLimit = 20;
  function followupHistoryButton() {
    return canEditFollowupSettings() ? button('Sent follow-ups','followup-history') : '';
  }
  function followupHistoryDate(value) {
    return value && Number.isFinite(Date.parse(value)) ? dates(value) : 'Not recorded';
  }
  function followupHistoryRow(item) {
    const statuses={draft:'Not sent',sending:'Sending',sent:'Sent',unknown:'Delivery unconfirmed',pending:'Queued',running:'Processing',succeeded:'Processed',failed:'Failed',cancelled:'Cancelled',stopped:'Stopped'};
    const reasons={customer_replied:'Customer replied',customer_responded:'Customer responded',customer_opted_out:'Follow-ups off for customer',job_closed:'Job closed',quote_closed:'Quote closed',followups_disabled:'Automatic follow-ups disabled',job_unavailable:'Job unavailable'};
    return `<article class="sale-followup-history-row" data-history-id="${esc(item.id)}"><div class="sale-followup-history-heading"><h3>${esc(item.customer_name||'Customer unavailable')}</h3><span class="sale-followup">${esc(statuses[item.status]||'Status unavailable')}</span></div><p class="sale-muted">${item.sent_at?'Sent':'Created'} · ${esc(followupHistoryDate(item.sent_at||item.created_at))}</p>${item.stoppedReason?`<p class="sale-followup-safety">Stopped · ${esc(reasons[item.stoppedReason]||String(item.stoppedReason).replace(/_/g,' '))}</p>`:''}<details><summary>${esc(item.subject||'Follow-up message')}</summary><div class="sale-followup-message">${esc(item.bodyText||'Message unavailable.')}</div></details><section class="sale-followup-replies" aria-label="Customer responses"><h4>${esc(({thread:'Thread replies',customer_after_send:'Customer replies after follow-up',customer_after_quote:'Customer replies after quote'})[item.replyMatch]||'Customer responses')}</h4>${(item.replies||[]).map(reply=>`<article><p class="sale-muted">Received · ${esc(followupHistoryDate(reply.sent_at))}</p><strong>${esc(reply.subject||'Customer response')}</strong><div class="sale-followup-message">${esc(reply.bodyText||'Response text unavailable.')}</div></article>`).join('')||'<p class="sale-muted">No responses recorded.</p>'}${item.repliesHasMore?button(item.loadingReplies?'Loading responses…':'More responses','followup-history-replies',item.id,item.loadingReplies?'disabled':''):''}${item.replyError?'<p role="alert">Responses could not be loaded. Try More responses again.</p>':''}</section></article>`;
  }
  function followupHistoryPage(data) {
    const offset=followupHistoryOffset,items=followupHistoryItems;
    return `<p>Automatic quote follow-ups and customer responses recorded in TurnKey. Replies appear after the connected mailbox syncs. Queued or stopped attempts may not have been sent.</p><div class="sale-followup-history-list">${items.map(followupHistoryRow).join('')||empty('No follow-up history on this page.')}</div><nav class="sale-followup-history-pages" aria-label="Follow-up history pages">${button('Previous','followup-history-page',Math.max(0,offset-followupHistoryLimit),offset===0?'disabled':'')}<p role="status">${items.length?`${offset+1}–${offset+items.length}`:'No entries'} · Page ${Math.floor(offset/followupHistoryLimit)+1}</p>${button('Next','followup-history-page',offset+followupHistoryLimit,data.hasMore===true?'':'disabled')}</nav>`;
  }
  async function openFollowupHistory(offset=0) {
    if(!canEditFollowupSettings())return;
    offset=Number.isSafeInteger(offset)&&offset>=0?offset:0;
    closeModal('settings-overlay');
    modal('Sent follow-ups','<div id="sale-followup-history" tabindex="-1" aria-busy="true"><p role="status">Loading follow-up history…</p></div>');
    const call=++followupHistorySerial,scope=peopleScope(),dialog=document.getElementById('sales-dialog'),host=document.getElementById('sale-followup-history');
    followupHistoryOffset=offset;followupHistoryItems=[];
    const current=()=>call===followupHistorySerial&&scope===peopleScope()&&canEditFollowupSettings()&&dialog.open&&host.isConnected;
    try {
      const data=await api(`/api/sales/followup-history?limit=${followupHistoryLimit}&offset=${offset}&repliesLimit=25&repliesOffset=0`);
      if(!current())return;
      if(!Array.isArray(data.items))throw Error('Invalid history response');
      followupHistoryItems=data.items;
      host.innerHTML=followupHistoryPage(data);
      host.setAttribute('aria-busy','false');
      host.focus({preventScroll:true});
    } catch(err) {
      if(!current())return;
      host.innerHTML=`<p role="alert">Follow-up history could not be loaded. Please try again.</p>${button('Retry','followup-history-page',offset)}`;
      host.setAttribute('aria-busy','false');
    }
  }
  async function loadFollowupReplies(id) {
    if(!canEditFollowupSettings())return;
    const item=followupHistoryItems.find(row=>String(row.id)===String(id));
    if(!item||!item.repliesHasMore||item.loadingReplies||!Number.isSafeInteger(item.repliesNextOffset)||item.repliesNextOffset<0)return;
    const call=followupHistorySerial,scope=peopleScope(),dialog=document.getElementById('sales-dialog'),host=document.getElementById('sale-followup-history');
    if(!dialog?.open||!host)return;
    const current=()=>call===followupHistorySerial&&scope===peopleScope()&&canEditFollowupSettings()&&dialog.open&&host.isConnected;
    const update=()=>{
      const find=()=>Array.from(host.querySelectorAll('[data-history-id]')).find(el=>el.dataset.historyId===String(id));
      const row=find();if(!row)return;
      const opened=row.querySelector('details')?.open,focused=row.contains(document.activeElement);
      row.outerHTML=followupHistoryRow(item);
      const next=find();if(opened)next?.querySelector('details')?.setAttribute('open','');
      if(focused||!item.loadingReplies){const target=next?.querySelector('[data-sale-action="followup-history-replies"]')||next?.querySelector('summary');target?.focus({preventScroll:true});}
    };
    item.loadingReplies=true;item.replyError=false;update();
    try {
      const data=await api(`/api/sales/followup-history?limit=${followupHistoryLimit}&offset=${followupHistoryOffset}&repliesLimit=25&repliesOffset=${item.repliesNextOffset}`);
      if(!current())return;
      const next=data.items?.find(row=>String(row.id)===String(id));
      if(!next||!Array.isArray(next.replies))throw Error('Responses unavailable');
      const seen=new Set((item.replies||[]).map(reply=>reply.id));
      item.replies=[...(item.replies||[]),...next.replies.filter(reply=>!seen.has(reply.id))];
      item.repliesHasMore=next.repliesHasMore===true;item.repliesNextOffset=next.repliesNextOffset;
    } catch(err) {if(current())item.replyError=true;}
    finally {if(current()){item.loadingReplies=false;update();}}
  }
  let followupEditorSerial = 0;
  const canEditFollowupSettings = () => typeof currentUserRole !== 'undefined' && ['owner','manager'].includes(currentUserRole);
  function newFollowupStep(delayDays = 2) {
    return {id:'step_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,10),delayDays,
      subject:'Following up on your quote from {business_name}',
      body:'Hi {customer_name},\n\nJust checking whether you have any questions about your quote. You can view it here:\n{quote_link}\n\nReply to this email if we can help.\n\n{business_name}'};
  }
  function readFollowupDraft(form) {
    return {enabled:form.elements.namedItem('enabled').checked,steps:Array.from(form.querySelectorAll('[data-followup-step]'),row=>({
      id:row.dataset.followupStep,delayDays:Number(row.querySelector('[name="delayDays"]').value),
      subject:row.querySelector('[name="subject"]').value,body:row.querySelector('[name="body"]').value,
    }))};
  }
  function validateFollowupDraft(draft) {
    if(!draft||typeof draft.enabled!=='boolean'||!Array.isArray(draft.steps)||draft.steps.length>6)throw Error('Add up to six follow-up steps.');
    if(draft.enabled&&!draft.steps.length)throw Error('Add at least one step before enabling automatic follow-ups.');
    let previous=0;const ids=new Set();
    const steps=draft.steps.map((step,i)=>{
      if(typeof step.id!=='string'||!step.id||ids.has(step.id))throw Error('Each follow-up step needs its own identifier. Reopen settings and try again.');
      ids.add(step.id);
      if(!Number.isInteger(step.delayDays)||step.delayDays<1||step.delayDays>365||step.delayDays<=previous)throw Error('Step '+(i+1)+': choose a whole day from 1 to 365, later than the previous step.');
      previous=step.delayDays;
      const subject=String(step.subject||'').trim(),body=String(step.body||'').trim();
      if(!subject||subject.length>200||/[\r\n]/.test(subject))throw Error('Step '+(i+1)+': enter a subject of 1–200 characters on one line.');
      if(!body||body.length>10000)throw Error('Step '+(i+1)+': enter a message of 1–10,000 characters.');
      for(const text of [subject,body])for(const token of text.matchAll(/\{\{?\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}?/g))if(!['customer_name','business_name','quote_link'].includes(token[1]))throw Error('Step '+(i+1)+': unsupported placeholder '+token[0]+'. Use customer_name, business_name or quote_link.');
      return {id:step.id,delayDays:step.delayDays,subject,body};
    });
    return {enabled:draft.enabled,steps};
  }
  function followupSettingsForm(draft) {
    const editable=canEditFollowupSettings();
    return `<form id="sale-followup-settings-form"><p>Send a sequence of emails after a quote is sent. Each delay is measured from the original quote email, not from the previous step. Only quotes sent after automatic follow-ups are enabled are eligible; earlier quotes are excluded.</p><p class="sale-followup-safety">Follow-ups stop after a customer reply, acceptance, cancellation or completion. Customers with follow-ups switched off are excluded.</p><p>Emails use the connected Gmail account of the owner or manager who saves these settings. Connect Gmail in Email settings before enabling.</p><p id="sale-followup-saved-status" role="status">${draft.enabled?'Saved automatic follow-ups are enabled.':'Automatic follow-ups are off.'} Changes take effect only after you press Save.</p>${editable?'':'<p>Only an owner or manager can change these business settings.</p>'}<fieldset class="sale-followup-editor" ${editable?'':'disabled'}><label class="sale-check"><input name="enabled" type="checkbox" ${draft.enabled?'checked':''}><span>Enable automatic quote follow-up emails</span></label><p class="sale-muted">Personalise with <code>{customer_name}</code>, <code>{business_name}</code> and <code>{quote_link}</code>. Messages are plain text.</p><div class="sale-followup-steps">${draft.steps.map((step,i)=>`<fieldset class="sale-followup-step" data-followup-step="${esc(step.id)}"><legend>Step ${i+1}</legend>${field('Days after quote was sent',`<input name="delayDays" type="number" min="1" max="365" step="1" required value="${esc(step.delayDays)}">`)}${field('Email subject',`<input name="subject" required maxlength="200" value="${esc(step.subject)}">`)}${field('Email message',`<textarea name="body" rows="6" required maxlength="10000">${esc(step.body)}</textarea>`)}${button('Remove step '+(i+1),'followup-step-remove',step.id)}</fieldset>`).join('')||'<p>No steps configured. Add a step to create your first follow-up email.</p>'}</div><div class="sale-actions">${button('Add follow-up step','followup-step-add','',draft.steps.length>=6?'disabled':'')}<button class="btn accent" type="submit">Save follow-up settings</button></div></fieldset></form>`;
  }
  async function openFollowupSettings() {
    closeModal('settings-overlay');
    const call=++followupEditorSerial,scope=peopleScope();
    modal('Automatic quote follow-ups','<p id="sale-followup-settings-loading" role="status">Loading saved business settings…</p>');
    const dialog=document.getElementById('sales-dialog');
    try {
      const saved=await api('/api/sales/followup-settings');
      if(call!==followupEditorSerial||scope!==peopleScope()||!dialog.open||!document.getElementById('sale-followup-settings-loading'))return;
      const draft={enabled:saved.enabled===true,steps:Array.isArray(saved.steps)?saved.steps:[]};
      dialog.querySelector('#sale-followup-settings-loading').outerHTML=followupSettingsForm(draft);
      const form=document.getElementById('sale-followup-settings-form');
      form.dataset.scope=scope;
      form.elements.namedItem('enabled')?.focus();
    } catch(err) {
      if(call!==followupEditorSerial||scope!==peopleScope()||!dialog.open||!document.getElementById('sale-followup-settings-loading'))return;
      dialog.querySelector('#sale-followup-settings-loading').outerHTML='<p>Saved settings could not be loaded. Close this window and try again.</p>';
      error(err);
    }
  }
  function editFollowupSteps(action,id) {
    const form=document.getElementById('sale-followup-settings-form');
    if(!form||!canEditFollowupSettings()||form.dataset.scope!==peopleScope()||form.querySelector('.sale-followup-editor').disabled)return;
    const draft=readFollowupDraft(form);
    if(action==='followup-step-add') {
      if(draft.steps.length>=6)throw Error('You can add up to six follow-up steps.');
      draft.steps.push(newFollowupStep(draft.steps.length?Math.min(365,(draft.steps.at(-1).delayDays||0)+2):2));
    } else draft.steps=draft.steps.filter(step=>step.id!==id);
    const scope=form.dataset.scope;
    form.outerHTML=followupSettingsForm(draft);
    const next=document.getElementById('sale-followup-settings-form');next.dataset.scope=scope;
    next.querySelector('#sale-followup-saved-status').textContent='Unsaved changes. Press Save to apply your sequence.';
    const rows=next.querySelectorAll('[data-followup-step]');
    (action==='followup-step-add'?rows[rows.length-1]?.querySelector('input'):next.querySelector('[data-sale-action="followup-step-add"]'))?.focus();
  }
  async function saveFollowupSettings(form) {
    if(!canEditFollowupSettings())throw Error('Only an owner or manager can save follow-up settings.');
    const scope=peopleScope();
    if(!currentBusinessId||form.dataset.scope!==scope)throw Error('Your business session changed. Reopen follow-up settings.');
    const draft=validateFollowupDraft(readFollowupDraft(form));
    const editor=form.querySelector('.sale-followup-editor');
    if(editor.disabled)return;
    editor.disabled=true;
    const dialog=document.getElementById('sales-dialog');
    const alert=dialog.querySelector('#sales-dialog-error');if(alert)alert.textContent='';
    try {
      await api('/api/sales/followup-settings',{method:'PUT',body:JSON.stringify(draft)});
      if(scope!==peopleScope()||!form.isConnected)return;
      dialog.close();toast(draft.enabled?'Automatic quote follow-ups saved and enabled.':'Follow-up settings saved. Automatic emails are off.');
    } finally {if(scope===peopleScope()&&form.isConnected)editor.disabled=false;}
  }
  function openStageSettings() {
    modal('Pipeline settings', `<form id="sale-stages-form"><p>Rename and reorder stages to fit your sales process. Built-in stages keep their identity for reporting. A custom stage can be deleted after all its opportunities have been moved elsewhere.</p>${stages.map((s,i) => `<div class="sale-settings-row"><b>${esc(s.key)}</b><input name="label-${esc(s.key)}" value="${esc(s.label)}" required maxlength="50"><input aria-label="${esc(s.label)} probability" name="prob-${esc(s.key)}" type="number" min="0" max="100" value="${Math.round((settings.probabilities?.[s.key] || 0) * 100)}"><button type="button" class="btn ghost sm" data-sale-action="stage-move" data-stage="${esc(s.key)}" data-delta="-1" aria-label="Move ${esc(s.label)} up" ${i===0?'disabled':''}>↑</button><button type="button" class="btn ghost sm" data-sale-action="stage-move" data-stage="${esc(s.key)}" data-delta="1" aria-label="Move ${esc(s.label)} down" ${i===stages.length-1?'disabled':''}>↓</button>${defaults.some(d=>d.key===s.key)?'':'<button type="button" class="btn ghost sm" data-sale-action="stage-remove" data-stage="'+esc(s.key)+'">Delete</button>'}</div>`).join('')}<button type="button" class="btn ghost" data-sale-action="stage-add">＋ Add custom stage</button>${field("Quote follow-up reminder after days", `<input name="days" type="number" min="1" max="365" value="${settings.followup_days || 2}">`)}<button class="btn accent">Save settings</button></form>`);
  }
  function error(e) {
    const el = document.getElementById("sales-dialog-error");
    if (el) el.textContent = e.message;
    toast(e.message);
  }
  async function loadSales() {
    void loadPeople();
    if (!sb || !currentBusinessId) return;
    const biz = currentBusinessId;
    const results = await Promise.all([
      sb
        .from("sales_settings")
        .select("*")
        .eq("business_id", biz)
        .maybeSingle(),
      sb
        .from("sales_goals")
        .select("*")
        .eq("business_id", biz)
        .order("ends_at"),
      sb.from("sales_spend").select("*").eq("business_id", biz),
    ]);
    if (biz !== currentBusinessId) return;
    if (results.some((x) => x.error)) {
      migrationError = "The sales database upgrade has not been applied yet";
    } else {
      settings = results[0].data || {};
      cloudGoals = results[1].data || [];
      spend = results[2].data || [];
      const configuredPipeline = Array.isArray(settings.pipeline) ? settings.pipeline : [];
      const allowedStage = s => s && typeof s.key === 'string' && (defaults.some(d => d.key === s.key) || /^custom_[a-z0-9_]{3,48}$/.test(s.key));
      stages = configuredPipeline.filter(allowedStage).map(s => ({
        key: s.key,
        label: defaults.find(d => d.key === s.key)?.label || String(s.label || 'Custom stage').slice(0,50),
      }));
      for (const d of defaults) if (!stages.some(s => s.key === d.key)) stages.push({...d});
      migrationError = "";
    }
    try {
      const s = await api("/api/sales/servicem8/status");
      mappings = s.mappings || [];
    } catch {}
    render();
    renderActive();
    refreshMetrics();
  }
  handleAuthedSession = async function (session) {
    cloudGoals = [];
    spend = [];
    settings = {};
    metrics = null;
    mappings = [];
    stages = defaults.map((x) => ({ ...x }));
    await oldAuth(session);
  };
  renderAll = function () {
    if (typeof saveState === "function") saveState();
    metrics = null;
    renderActive();
  };
  function renderActive() {
    if (document.getElementById("view-dashboard").classList.contains("active"))
      renderDashboard();
    if (document.getElementById("view-sales").classList.contains("active"))
      renderSales();
    if (document.getElementById("view-goals").classList.contains("active"))
      renderGoals();
  }
  openMoreSheet = function () {
    document.getElementById("more-body").innerHTML =
      [
        ["Dashboard", "dashboard"],
        ["Leads", "leads"],
        ["Pipeline", "pipeline"],
        ["Customers", "customers"],
        ["Jobs & invoices", "operations"],
        ["Analytics", "sales"],
        ["Goals", "goals"],
        ["Conversations", "inbox"],
      ]
        .map(
          ([t, v]) =>
            `<button class="more-row" data-sale-action="nav" data-id="${v}">${t}</button>`,
        )
        .join("") +
      `<button class="more-row" data-sale-action="connections">Connections</button><button class="more-row" data-sale-action="import">Import records</button><button class="more-row" onclick="closeModal('more-overlay');openSettings()">Settings</button><button class="more-row" onclick="handleLogout()">Log out</button>`;
    openModal("more-overlay");
  };
  let connectionOpenSerial=0, connectionDirty=false, connectionSourcesAt=0;
  let connectionCache=null, connectionFlight=null, connectionSourcesFlight=null;
  const connectionScope=()=>String(currentBusinessId)+':'+String(currentUserId)+':'+String(businessSessionVersion);
  document.addEventListener('input',event=>{if(event.target.closest('#conn-body'))connectionDirty=true;});
  function renderServiceM8Connection(el,s){
      el.innerHTML = `<h3>ServiceM8 · operations handoff</h3><p>${s.connected ? "Connected to " + esc(s.accountName || s.accountUuid) : "Connect ServiceM8 to transfer approved work."}</p>${s.connected ? `<p>Pending: ${s.pending || 0} · Failed: ${s.failed || 0} · Last sync: ${esc(dates(s.lastSyncAt))} · Status updates: ${s.webhookSubscribed ? "connected" : "not subscribed"}</p>${s.fullImport ? `<p>Full import: ${Number(s.fullImport.linked)||0} linked jobs · Last completed ${esc(dates(s.fullImport.completedAt))}. Analytics use current ServiceM8 prices for linked jobs.</p>${s.fullImport.skipped?`<details><summary>${Number(s.fullImport.skipped)} records need review</summary><ul>${(s.fullImport.warnings||[]).slice(0,30).map(w=>`<li>${esc(w.jobUuid||'Unknown job')}: ${esc(w.reason||'Review required')}</li>`).join('')}</ul></details>`:''}` : ''}${s.scheduleSyncPermissionMissing ? '<p class="sale-warning">Reconnect ServiceM8 to grant read_schedule. TurnKey cannot read the dispatch board until this permission is approved.</p>' : '<p>Bookings and job statuses are saved in TurnKey and checked automatically in the background every 15 minutes. Available ServiceM8 webhooks also trigger updates.</p>'}${s.syncWarning ? `<p class="sale-warning">${esc(s.syncWarning)}</p>` : ""}${s.lastError ? `<p role="alert">${esc(s.lastError)}</p>` : ""}<label><input type="checkbox" data-sale-auto ${s.autoHandoff ? "checked" : ""}> Automatically transfer approved sales</label><div class="sale-actions">${button("Retry failed transfers", "retry", "", s.retryAvailable ? "" : "disabled")}${button("Full import from ServiceM8", "full-import-sm8")}${button("Refresh linked jobs", "refresh-jobs")}${s.scheduleSyncPermissionMissing?button("Reconnect for booking sync", "oauth-sm8"):""}${button(s.webhookSubscribed?"Refresh status hooks":"Connect status updates", "subscribe-sm8")}${button("Disconnect", "disconnect-sm8")}</div>` : `<div class="sale-actions">${button("Connect ServiceM8", "oauth-sm8", "", s.oauthConfigured ? "" : "disabled")}${s.privateEnabled ? button("Private API key (testing)", "private-sm8") : ""}</div><p>${s.oauthConfigured ? "Authorize access to your ServiceM8 account." : "ServiceM8 OAuth needs to be configured on the backend."}</p>`}`;
  }
  function paintConnections(){
    oldConnections();
    const el=document.createElement('div');el.className='conn-card';el.id='sale-sm8';
    document.getElementById('conn-body').prepend(el);
    if(connectionCache?.scope===connectionScope())renderServiceM8Connection(el,connectionCache.data);
    else el.innerHTML='<h3>ServiceM8</h3><p role="status">Checking saved account…</p>';
  }
  openConnections = function () {
    const call=++connectionOpenSerial,scope=connectionScope();connectionDirty=false;
    // Saved cards are useful immediately. Checking the providers must not gate
    // the entire Connections screen or erase credentials being typed.
    paintConnections();void loadConnection();
    if(Date.now()-connectionSourcesAt<60000)return;
    if(!connectionSourcesFlight||connectionSourcesFlight.scope!==scope){
      const flight={scope,promise:Promise.allSettled([loadEmailAccountStatus(),wixStatus.pendingUrl?Promise.resolve():loadWixStatus(),loadMetaStatus()])};
      connectionSourcesFlight=flight;
      flight.promise.finally(()=>{if(connectionSourcesFlight===flight)connectionSourcesFlight=null;});
    }
    void connectionSourcesFlight.promise.then(()=>{
      if(scope!==connectionScope()||call!==connectionOpenSerial)return;
      connectionSourcesAt=Date.now();
      if(connectionDirty||!document.getElementById('conn-overlay').classList.contains('open'))return;
      paintConnections();void loadConnection();
    });
  };
  async function loadConnection(force=false) {
    const scope=connectionScope();
    try {
      let s;
      if(!force&&connectionCache?.scope===scope&&Date.now()-connectionCache.at<60000)s=connectionCache.data;
      else{
        if(!connectionFlight||connectionFlight.scope!==scope){
          const flight={scope,promise:api('/api/sales/servicem8/status')};connectionFlight=flight;
          flight.promise.finally(()=>{if(connectionFlight===flight)connectionFlight=null;}).catch(()=>{});
        }
        s=await connectionFlight.promise;
        if(scope!==connectionScope())return;
        connectionCache={scope,at:Date.now(),data:s};
      }
      if(scope!==connectionScope())return;
      mappings=s.mappings||[];
      const el=document.getElementById('sale-sm8');
      if(el&&!connectionDirty)renderServiceM8Connection(el,s);
    }catch(e){
      if(scope!==connectionScope())return;
      const el=document.getElementById('sale-sm8');
      if(el&&!connectionDirty&&!connectionCache)el.textContent='ServiceM8: '+e.message;
    }
  }
  openSettings = function () {
    oldSettings();
    const body = document.getElementById("settings-body");
    body.insertAdjacentHTML('beforeend',settingsGroup('Pipeline',`<p>Configure stage names, order and sales probabilities for your business.</p>${button('Manage pipeline stages','stages')}`));
    body.insertAdjacentHTML('beforeend',settingsGroup('Automatic quote follow-ups',`<p>Choose when to follow up on quotes and write a different email for each step. Automatic emails stay off until you save and enable them.</p><div class="sale-actions">${button('Manage automatic follow-ups','followup-settings')}${followupHistoryButton()}</div>`));
  };
  const oldSaveLead = saveLead;
  saveLead = function () {
    const email = document
        .getElementById("l-email")
        ?.value?.trim()
        .toLowerCase(),
      phone = document.getElementById("l-phone")?.value?.replace(/[^0-9]/g, "");
    const matches = records.filter(
      (r) =>
        (email && r.email?.trim().toLowerCase() === email) ||
        (phone && r.phone?.replace(/[^0-9]/g, "") === phone),
    );
    if (
      matches.length &&
      !confirm(
        "An enquiry with this email or phone already exists. Create a separate opportunity anyway?",
      )
    ) {
      closeModal("lead-overlay");
      openDetail(matches[0].id);
      return;
    }
    const prior = new Set(records.map((r) => r.id));
    oldSaveLead();
    const r = records.find((r) => !prior.has(r.id));
    if (r) {
      r.nextFollowUpAt =
        r.nextFollowUpAt ||
        new Date(
          Date.now() + (settings.followup_days || 2) * 86400000,
        ).toISOString();
      r.salesHistory = [
        { at: Date.now(), label: "Manual lead captured", to: "new" },
      ];
      saveState();
    }
  };
  // Keep the original customer modal and its shared contact-save workflow reachable.
  openCustomerProfile = async function (id) {
    const r = record(id) || records.find(x => x.customerId === id);
    if (!r) { toast("Select an opportunity in Leads."); return; }
    await originalCustomerProfile(r.id);
  };
  openCustomerProfileByCustomerId = function (id) {
    const r = records.find((x) => x.customerId === id);
    if (r) openDetail(r.id);
    else switchView("leads");
  };
  openNewJobModal = function (customerId) {
    const r = records.find((x) => x.customerId === customerId);
    openLeadModal();
    if (r) {
      document.getElementById("l-name").value = r.name || "";
      document.getElementById("l-email").value = r.email || "";
      document.getElementById("l-phone").value = r.phone || "";
      document.getElementById("l-address").value = r.address || "";
    }
    document.getElementById("lead-modal-title").textContent =
      "New sales opportunity";
  };
  const originalIngest = ingestQuoteRequest;
  ingestQuoteRequest = function (payload) {
    if(!payload||payload.testLeadArchivedAt)return;
    const matches=records.filter(r=>window.TK_LEAD_IDENTITY?.sameIntake(r,payload,currentBusinessId));
    if(matches.length===1)return matches[0];
    if(matches.length>1)return;
    // The intake function returns its actual object; numeric UI IDs and
    // shared timestamps cannot identify which enquiry was just created.
    const r = originalIngest(payload);
    if (r) {
      r.externalId = payload.external_id || r.externalId || null;
      r.externalSource = payload.source || r.externalSource || null;
      r.campaignId = payload.campaign_id || r.campaignId || null;
      r.campaignName = payload.campaign_name || r.campaignName || null;
      r.nextFollowUpAt =
        r.nextFollowUpAt ||
        new Date(
          Date.now() + (settings.followup_days || 2) * 86400000,
        ).toISOString();
      if (!r.salesHistory?.length)
        r.salesHistory = [
          {
            at: M.leadTime(r) || Date.now(),
            label: "Lead received",
            to: "new",
          },
        ];
    }
    return r;
  };
  let polling = false;
  pollBackendLeads = async function () {
    if (polling || !sb || !currentBusinessId || !backendUrl()) return;
    polling = true;
    const biz = currentBusinessId;
    try {
      const j = await api("/api/leads/pending");
      const ack = [];
      for (const item of j.leads || []) {
        if (biz !== currentBusinessId) break;
        const r = ingestQuoteRequest({...item.payload,
          external_id:item.payload.external_id||'intake:'+item.id,
          source:item.payload.source||item.payload.customer?.source||'website'});
        if (!r) continue;
        try {
          await syncRecordToSupabase(r);
          ack.push(item.id);
        } catch (e) {
          console.error(
            "Lead save failed; intake remains pending",
            e.code || e.name,
          );
        }
      }
      if (ack.length && biz === currentBusinessId)
        await api("/api/leads/ack", {
          method: "POST",
          body: JSON.stringify({ ids: ack }),
        });
      backendOnline = true;
    } catch (e) {
      backendOnline = false;
    } finally {
      polling = false;
    }
  };
  const oldQuote = openQuoteModal;
  openQuoteModal = function (id) {
    const r = record(id);
    if (M.won(r)) {
      toast(
        "Approved pricing is locked. Create a new opportunity for additional work.",
      );
      return;
    }
    oldQuote(id);
  };
  const oldConfirm = confirmQuoteSend;
  confirmQuoteSend = function () {
    const r = record(activeLeadId);
    if (M.won(r)) {
      toast("Approved quote is locked.");
      return;
    }
    oldConfirm();
    if (!r || !r.services?.length) return;
    r.gstRegistered = !!COST_INPUTS.gstRegistered;
    r.targetMargin = Number(COST_INPUTS.targetMargin);
    r.services.forEach((l) => {
      l.priceSnapshot = lineSubtotal(l);
      l.fixedPrice = l.priceSnapshot;
    });
    r.publicTerms = currentBusinessProfile?.policies_config?.quoteTerms || "";
  };
  // The Conversations bridge advances the stage only after Gmail confirms delivery.
  // Reminders never send customer messages automatically. Existing manual mail flow remains available.
  autoFollowUp = function () {};
  const recordControl = '.ux-select,a,button,input,select,textarea,label,summary,[role="button"],[role="combobox"],[role="listbox"],[role="option"],[contenteditable]:not([contenteditable="false"])';
  document.addEventListener("dragstart", (e) => {
    const c = e.target.closest("[data-record]");
    if (c && e.target.closest(recordControl)) { e.preventDefault(); return; }
    if (c) { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", c.dataset.record); }
  });
  document.addEventListener("dragover", (e) => {
    if (e.target.closest("[data-drop-stage]")) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; }
  });
  document.addEventListener("drop", (e) => {
    const col = e.target.closest("[data-drop-stage]");
    if (!col) return;
    e.preventDefault();
    move(record(e.dataTransfer.getData("text/plain")), col.dataset.dropStage);
  });
  // Customer-name buttons supply native Enter/Space behaviour without nesting
  // links, inputs or stage menus inside an article with role="button".
  document.addEventListener("input", (e) => {
    if(e.target.id==='pipeline-search'){pipelineSearch=e.target.value;pipelinePage=0;const pos=e.target.selectionStart;render();const input=document.getElementById('pipeline-search');input.focus();input.setSelectionRange(pos,pos);return;}

    if (e.target.id === "sale-search") {
      search = e.target.value;
      const pos = e.target.selectionStart;
      renderLeads();
      const input = document.getElementById("sale-search");
      input.focus();
      input.setSelectionRange(pos, pos);
    }
  });
  document.addEventListener("change", async (e) => {
    if(e.target.hasAttribute('data-customer-followups')){const control=e.target;control.disabled=true;try{await setFollowupsDisabled(control.dataset.customerFollowups,control.checked);}catch(err){control.checked=!control.checked;toast('Could not save follow-up preference: '+err.message);}finally{if(control.isConnected)control.disabled=false;}return;}

    if(e.target.hasAttribute('data-followup-date')){try{const value=e.target.value;if(!value||!Number.isFinite(Date.parse(value)))throw Error('Choose a valid follow-up date.');await saveFollowup(record(e.target.dataset.followupDate),new Date(value).toISOString(),'Follow-up scheduled');}catch(err){toast(err.message);}return;}

    if(e.target.hasAttribute('data-sale-assignee')){const control=e.target;control.disabled=true;try{await assignSalesperson(control.dataset.saleAssignee,control.value);}catch(err){toast(err.message);}finally{if(control.isConnected)control.disabled=false;}return;}

    if(e.target.id==='pipeline-older'){pipelineShowOlder=e.target.checked;pipelinePage=0;render();return;}
    if(e.target.id==='pipeline-due'){pipelineDueOnly=e.target.checked;pipelinePage=0;render();return;}
    if(e.target.id==='sale-leads-due'){leadsDueOnly=e.target.checked;renderLeads();return;}

    if (e.target.dataset.saleStage) {
      await move(record(e.target.dataset.saleStage), e.target.value);
      // A blocked or cancelled move must leave the visible menu on its saved stage.
      // Rebuild rejected controls so the parent's enhanced select also refreshes.
      if (e.target.isConnected && e.target.value !== P.key(record(e.target.dataset.saleStage))) render();
      if (
        activeId != null &&
        document.getElementById("view-detail").classList.contains("active")
      )
        openDetail(activeId);
    }
    if (e.target.hasAttribute("data-sale-auto")) {
      try {
        await api("/api/sales/servicem8/settings", {
          method: "POST",
          body: JSON.stringify({ autoHandoff: e.target.checked }),
        });
        toast("Handoff setting saved");
      } catch (err) {
        error(err);
      }
    }
    const key = e.target.dataset.saleFilter;
    if (!key) return;
    if (key === "sort") { leadSort=e.target.value; renderLeads(); return; }
    if (key === "source") {
      sourceFilter = e.target.value;
      renderLeads();
      return;
    }
    if (key === "stage") {
      stageFilter = e.target.value;
      renderLeads();
      return;
    }
    if (key === "period") period = e.target.value;
    if (key === "bucket") bucket = e.target.value;
    if (["start", "end"].includes(key)) custom[key] = e.target.value;
    metrics = null;
    renderActive();
    if (period !== "custom" || (custom.start && custom.end)) refreshMetrics();
  });
  document.addEventListener('toggle',e=>{if(e.target.matches?.('.sale-urgent-dropdown'))dashboardUrgentOpen=e.target.open;},true);
  document.addEventListener('keydown',e=>{if(!e.target.matches?.('[data-sale-action="pipeline-section"][role="tab"]')||!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;const tabs=[...e.target.closest('[role="tablist"]').querySelectorAll('[role="tab"]')],i=tabs.indexOf(e.target),next=e.key==='Home'?0:e.key==='End'?tabs.length-1:(i+(e.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length;e.preventDefault();tabs[next]?.click();});
  document.addEventListener("click", async (e) => {
    if (e.defaultPrevented) return;
    const b = e.target.closest("[data-sale-action]");
    if (!b) {
      const c = e.target.closest("[data-record]");
      if (c && !e.target.closest(recordControl) && !window.getSelection()?.toString())
        openDetail(record(c.dataset.record)?.id);
      return;
    }
    const a = b.dataset.saleAction,
      r = record(b.dataset.id);
    try {
      if(a==='followup-history'){await openFollowupHistory();return;}
      if(a==='followup-history-page'){await openFollowupHistory(Number(b.dataset.id));return;}
      if(a==='followup-history-replies'){await loadFollowupReplies(b.dataset.id);return;}
      if(a==='followup-settings'){await openFollowupSettings();return;}
      if(a==='followup-step-add'||a==='followup-step-remove'){editFollowupSteps(a,b.dataset.id);return;}
      if(a==='followups'){followupScope='due';openFollowups();return;}
      if(a==='followup-scope'){followupScope=b.dataset.id;openFollowups();return;}
      if(a==='activity'){openNotificationCentre();return;}
      if(a==='followup-record'){document.getElementById('sales-dialog')?.close();openDetail(r.id);return;}
      if(a==='followup-email'){document.getElementById('sales-dialog')?.close();openComposeModal({to:r.email||'',subject:r.quoteSentAt?'Following up on your quote':'Your enquiry',customerId:r.customerId,jobId:r.jobId,opportunityId:String(r.id)});return;}
      if(['followup-tomorrow','followup-three','followup-done'].includes(a)){let date=null;if(a!=='followup-done'){const next=new Date();next.setDate(next.getDate()+(a==='followup-three'?3:1));next.setHours(9,0,0,0);date=next.toISOString();}await saveFollowup(r,date,a==='followup-done'?'Follow-up completed':'Follow-up rescheduled');return;}
      if(a==='pipeline-section'){if(!uiStages().some(stage=>stage.key===b.dataset.id&&stage.key!=='new'))return;pipelineSection=b.dataset.id;pipelineScope=['completed','lost'].includes(pipelineSection)?pipelineSection:'all';pipelinePage=0;render();document.getElementById('pipeline-tab-'+pipelineSection)?.focus({preventScroll:true});if(pipelineLayout==='board')document.getElementById('pipeline-'+pipelineSection)?.scrollIntoView({block:'nearest',inline:'center',behavior:'instant'});return;}
      if(a==='pipeline-page'){pipelinePage=Math.max(0,Number(b.dataset.id)||0);render();document.getElementById('pipeline-stage-panel')?.scrollIntoView({block:'start',behavior:'instant'});return;}
      if(a==='pipeline-layout'){pipelineLayout=b.dataset.id==='board'?'board':'list';render();document.querySelector(`#view-pipeline [data-sale-action="pipeline-layout"][data-id="${pipelineLayout}"]`)?.focus();return;}
      if(a==='pipeline-filters'){pipelineFiltersOpen=!pipelineFiltersOpen;render();document.querySelector('[data-sale-action="pipeline-filters"]')?.focus();return;}
      if(a==='pipeline-reset'){pipelineScope='all';pipelineSearch='';pipelineDueOnly=false;pipelineShowOlder=false;pipelinePage=0;render();const focusId=window.matchMedia('(max-width: 640px)').matches&&!pipelineFiltersOpen?'pipeline-filter-toggle':'pipeline-search';document.getElementById(focusId)?.focus();return;}
      if(a==='leads-reset'){search='';sourceFilter='';stageFilter='';leadSort='newest';leadsDueOnly=false;renderLeads();document.getElementById('sale-search')?.focus();return;}
      if(a==='leads-layout'){leadLayout=b.dataset.id==='table'?'table':'cards';renderLeads();document.querySelector(`#view-leads [data-sale-action="leads-layout"][data-id="${leadLayout}"]`)?.focus();return;}
      if(a==='leads-scope'){stageFilter=b.dataset.id;renderLeads();document.querySelector(`#view-leads [data-sale-action="leads-scope"][data-id="${stageFilter}"]`)?.focus();return;}
      if(a==='pipeline-scope'){pipelineScope=b.dataset.id;pipelineSection='';pipelinePage=0;render();document.querySelector(`#view-pipeline [data-sale-action="pipeline-scope"][data-id="${pipelineScope}"]`)?.focus();return;}
      if(a==='pipeline-jump'){document.getElementById('pipeline-'+b.dataset.id)?.scrollIntoView({behavior:'smooth',block:'nearest',inline:'start'});return;}
      if(a==='customer-edit'){
        await openCustomerProfile(r.id);
        const input=document.getElementById('cp-name');
        input?.scrollIntoView({block:'center'});input?.focus({preventScroll:true});return;
      }
      if(a==='history'){
        if(activeId!==r.id||!document.getElementById('view-detail').classList.contains('active'))openDetail(r.id);
        const title=document.querySelector('#sale-history h3');title?.scrollIntoView({block:'start'});title?.focus({preventScroll:true});return;
      }
      if(a==='sales-plan'){const input=document.getElementById('sale-followup');input?.scrollIntoView({block:'center'});input?.focus({preventScroll:true});return;}
      if(a==='contact'){openComposeModal({to:r.email||'',subject:P.key(r)==='quoted'?'Following up on your quote':'Your enquiry',customerId:r.customerId,jobId:r.jobId,opportunityId:String(r.id)});return;}
      if(a==='marketing'){window.TK_MARKETING?.open();return;}
      if(a==='confirm-sale'){if(confirm('Record this quote as accepted? If automatic handoff is enabled, the approved work will be sent to ServiceM8.')){await move(r,'won');openDetail(r.id);}return;}
      if (a === "collapse") {
        const collapsed = document.body.classList.toggle(
          "sale-sidebar-collapsed",
        );
        b.setAttribute("aria-expanded", String(!collapsed));
      }
      if (a === "dialog-close") document.getElementById("sales-dialog").close();
      if (a === "new") openLeadModal();
      if (a === "import") openImportWizard();
      if (a === "nav") {
        closeModal("more-overlay");
        switchView(b.dataset.id);
      }
      if (a === "pipeline") switchView("pipeline");
      if (a === "quote-home") openQuotePicker();
      if (a === "quote-select") { document.getElementById('sales-dialog')?.close(); await buildEarthQuote(r.id); }
      if (a === "edit-quote") openQuoteModal(r.id);
      if (a === "inbox") switchView("inbox");
      if(a === "customer-conversations") await window.TK_CONVERSATIONS_BRIDGE?.openCustomerHistory?.(r.id);
      if (a === "detail") openDetail(r.id);
      if (a === "connections") openConnections();
      if (a === "quote") {
        if (M.won(r)) {
          if (
            !confirm(
              "Create a separate opportunity for this customer? The approved quote will stay unchanged.",
            )
          )
            return;
          const n = newRecord({
            name: r.name,
            email: r.email,
            phone: r.phone,
            address: r.address,
            suburb: r.suburb,
            source: r.source,
            customerId: r.customerId,
          });
          records.unshift(n);
          render();
          await buildEarthQuote(n.id);
        } else await buildEarthQuote(r.id);
      }
      if (a === "save-details") {
        r.opportunityValue = Math.max(
          0,
          Number(document.getElementById("sale-opportunity").value) || 0,
        );
        r.assignedSalespersonId =
          document.getElementById("sale-assignee").value || null;
        r.salespersonName =
          salespeople().find((x) => x.id === r.assignedSalespersonId)?.name || null;
        const v = document.getElementById("sale-followup").value;
        r.nextFollowUpAt = v ? new Date(v).toISOString() : null;
        r.salesNotes = document
          .getElementById("sale-notes")
          .value.slice(0, 10000);
        r.salesHistory = [
          ...(r.salesHistory || []),
          { at: Date.now(), label: "Sales details updated" },
        ];
        await syncRecordToSupabase(r);
        saveState();
        openDetail(r.id);
        toast("Sales details saved");
      }
      if (a === "versions") {
        const host=document.getElementById("sale-versions");
        if(!r?.quoteId){host.innerHTML=empty(r&&M.won(r)&&r.jobId?"This sale predates quote tracking and has no saved quote. Use “Transfer approved sale” to review and record its details.":r?.total>0?"An estimate is on file but no quote has been saved yet. Open “Build / edit quote” and continue through to Preview & send to save it and start its history.":"No saved quote yet. Build and save a quote to start its history.");return;}
        host.innerHTML='<p role="status">Loading saved quotes…</p>';
        b.disabled=true;
        try {
          const result=await api("/api/sales/quotes/"+encodeURIComponent(r.quoteId)+"/history");
          if(activeId!==r.id||!host.isConnected)return;
          const versions=result.versions||[];
          host.innerHTML='<h3>Saved quote versions</h3>'+ (versions.length ? table(["Saved","Quote amount","Status"],versions.map(x=>[dates(x.createdAt||x.created_at),money(x.snapshot?.amount||0),x.snapshot?.accepted?'Accepted · locked':'Saved quote'])) : empty("No saved versions exist for this legacy quote."));
        } catch(e) {if(host.isConnected)host.innerHTML='<p role="alert">'+esc(e.message)+'</p>';}
        finally {b.disabled=false;}
      }
      if (a === "export") {
        const rep = currentReport(),
          rows = [
            ...rep.source.map((x) => ({ report: "Lead source", ...x })),
            ...rep.salespeople.map((x) => ({ report: "Salesperson", ...x })),
            ...rep.services.map((x) => ({ report: "Service", ...x })),
            ...rep.series.map((x) => ({ report: "Booked sales", ...x })),
            ...rep.lostReasons.map((x) => ({ report: "Lost reason", ...x })),
          ];
        const url = URL.createObjectURL(
          new Blob([M.csv(rows)], { type: "text/csv;charset=utf-8" }),
        );
        const link = document.createElement("a");
        link.href = url;
        link.download =
          "turnkey-sales-" + new Date().toISOString().slice(0, 10) + ".csv";
        link.click();
        URL.revokeObjectURL(url);
      }
      if (a === "goal-new")
        modal(
          "Set a business goal",
          `<form id="sale-goal-form">${field("Goal name", '<input name="label" required maxlength="200">')}${field(
            "Metric",
            `<select name="metric">${options([
              ["revenue", "Booked revenue"],
              ["leads", "Leads received"],
              ["quotes", "Quotes sent"],
              ["conversion", "Conversion %"],
              ["margin", "Estimated gross margin %"],
            ])}</select>`,
          )}${field("Target", '<input name="target" type="number" min="0.01" step="0.01" required>')}${field(
            "Period preset",
            `<select name="preset">${options([
              ["month", "Monthly"],
              ["week", "Weekly"],
              ["quarter", "Quarterly"],
              ["year", "Annual"],
              ["custom", "Custom"],
            ])}</select>`,
          )}${field("Start", '<input name="start" type="date" required value="' + todayISO() + '">')}${field("End (inclusive)", '<input name="end" type="date">')}${field("Salesperson", `<select name="person">${options([["", "Whole business"], ...staff.map((x) => [x.id, x.name || x.email])])}</select>`)}${field("Reward", '<input name="reward" maxlength="500">')}<button class="btn accent" type="submit">Save goal</button></form>`,
        );
      if (a === "recover-goals" && canRecoverLegacyGoals()) {
        if (
          !confirm(
            "Earlier goals have no business identity. Confirm that the goals previously stored on this device belong to your current business before importing them.",
          )
        )
          return;
        const cached = JSON.parse(
          localStorage.getItem(STORE_KEY + ":legacy-unassigned") || "{}",
        );
        goals = [...goals, ...cached.goals];
        localStorage.setItem(
          STORE_KEY + ":legacy-goals-owner",
          currentBusinessId,
        );
        saveState();
        renderGoals();
        toast("Earlier device goals recovered for this business");
      }
      if (a === "goal-delete") {
        if (!confirm("Delete this goal?")) return;
        const { error: err } = await sb
          .from("sales_goals")
          .delete()
          .eq("business_id", currentBusinessId)
          .eq("id", b.dataset.id);
        if (err) throw err;
        await loadSales();
      }
      if (a === "stages") {closeModal('settings-overlay');openStageSettings();}
      if (a === "stage-add") {
        const label = prompt("Name this pipeline stage");
        if (!label?.trim()) return;
        const key = 'custom_' + Date.now().toString(36) + Math.random().toString(36).slice(2,6);
        stages.push({key,label:label.trim().slice(0,50)});
        openStageSettings(); return;
      }
      if (a === "stage-move") {
        const from=stages.findIndex(s=>s.key===b.dataset.stage),to=from+Number(b.dataset.delta);
        if(from<0||to<0||to>=stages.length)return;
        [stages[from],stages[to]]=[stages[to],stages[from]];
        openStageSettings(); return;
      }
      if (a === "stage-remove") {
        const key=b.dataset.stage;
        if(defaults.some(s=>s.key===key)){toast('Built-in stages cannot be removed.');return;}
        if(records.some(r=>String(r.stage)===key)){toast('Move every opportunity out of this stage before deleting it.');return;}
        stages=stages.filter(s=>s.key!==key);openStageSettings();return;
      }
      if (a === "spend")
        modal(
          "Record advertising spend",
          `<form id="sale-spend-form">${field("Source", '<input name="source" placeholder="e.g. Meta, Instagram or Wix" required maxlength="100">')}${field("Campaign (optional)", '<input name="campaign" maxlength="200">')}${field("Amount", '<input name="amount" type="number" min="0" step="0.01" required>')}${field("Spend date", '<input name="date" type="date" required value="' + todayISO() + '">')}<button class="btn accent">Save spend</button></form>`,
        );
      if (a === "oauth-sm8") {
        const targetOrigin = new URL(backendUrl()).origin;
        let popup;
        const listener = async (event) => {
          if (
            event.origin !== targetOrigin ||
            event.source !== popup ||
            event.data?.type !== "turnkey-servicem8-ready"
          )
            return;
          window.removeEventListener("message", listener);
          try {
            const { url } = await api(
              "/api/sales/servicem8/oauth/start?browser=" +
                encodeURIComponent(event.data.nonce),
            );
            popup.location = url;
          } catch (err) {
            popup.close();
            error(err);
          }
        };
        window.addEventListener("message", listener);
        popup = window.open(
          backendUrl() + "/api/sales/servicem8/oauth/prepare",
          "turnkey-servicem8",
          "width=650,height=800",
        );
        if (!popup) {
          window.removeEventListener("message", listener);
          throw Error("Allow the connection popup to authorize ServiceM8.");
        }
      }
      if(a === "subscribe-sm8") {await api('/api/sales/servicem8/webhooks',{method:'POST'});await loadConnection(true);toast('ServiceM8 status updates connected');}
      if (a === "private-sm8")
        modal(
          "Private ServiceM8 test connection",
          `<form id="sale-private-form">${field("API key", '<input name="key" type="password" autocomplete="off" required>')}<p>For a single-company private test. Production SaaS accounts should connect with OAuth.</p><button class="btn accent">Connect test account</button></form>`,
        );
      if (a === "disconnect-sm8") {
        if (
          confirm(
            "Disconnect ServiceM8? Existing sales and transferred jobs will be preserved.",
          )
        ) {
          await api("/api/sales/servicem8/disconnect", { method: "POST" });
          await loadConnection(true);
        }
      }
      if (a === "retry") {
        await api("/api/sales/servicem8/retry", { method: "POST" });
        toast("Failed transfers queued for retry");
        loadConnection(true);
      }
      if(a === 'full-import-sm8'){
        b.disabled=true;
        try{const result=await api('/api/sales/servicem8/import',{method:'POST'});toast(result.queued?'Full ServiceM8 import queued. Existing quotes and history are preserved.':'ServiceM8 import is already queued.');await loadConnection(true);}
        finally{if(b.isConnected)b.disabled=false;}
      }
      if (a === "refresh-jobs") {
        await api("/api/sales/servicem8/refresh", { method: "POST" });
        toast("Linked jobs queued for refresh");
      }
      if (a === "handoff" || a === "handoff-quote") {
        b.disabled=true;
        try {
          if(a==='handoff-quote'&&r.stage==='new')r.stage='quoting';
          await syncRecordToSupabase(r);
          if(!r.jobId)throw Error("Save this opportunity before transferring it.");
          // A draft quote transfer always needs an actual saved quote object.
          // An approved-sale transfer can still proceed without one — a
          // pre-quote-tracking legacy sale goes through the explicit review
          // below instead (backend never fabricates a quote without it).
          if(a==='handoff-quote'&&!r.quoteId)throw Error("Save a complete quote before transferring it.");
          let reviewedGst;
          const transfer=reviewLegacy=>api("/api/sales/servicem8/handoff", {
            method: "POST",
            body: JSON.stringify({ jobId: r.jobId, ...(a==='handoff-quote'?{mode:'quote'}:{}), ...(reviewLegacy?{reviewLegacy:true}:{}), ...(typeof reviewedGst==='boolean'?{gstRegistered:reviewedGst}:{}) }),
          });
          try {await transfer(false);}
          catch(e){
            if(e.code!=='LEGACY_REVIEW_REQUIRED')throw e;
            if(e.missingFields?.includes('amount'))throw Error('This legacy opportunity has no recorded quote amount to transfer. Enter and save a quote total first, then retry the transfer.');
            if(e.missingFields?.includes('gstRegistered')){
              const tax=prompt('This historical quote has no saved GST treatment. Check the original quote. Type GST if the accepted total includes 15% GST, or NO GST if no GST was charged. Cancel stops the transfer.');
              if(tax===null)return;
              const answer=tax.trim().toUpperCase();
              if(!['GST','NO GST'].includes(answer))throw Error('Transfer cancelled. Enter GST or NO GST to review the historical tax treatment.');
              reviewedGst=answer==='GST';
            }
            const services=(r.services||[]).map(l=>(SERVICES[l.svc]?.label||l.svc)+': '+l.qty).join('\n');
            if(!confirm('This accepted quote predates saved approval versions. Review its current details before transferring.\n\n'+r.name+'\n'+(r.address||'')+'\n'+services+'\nAccepted total: '+money(r.total)+'\nTax: '+((reviewedGst??r.gstRegistered)?'Includes 15% GST':'No GST charged')+'\n\nTransfer these details to ServiceM8? This records your review; it does not recreate the original approval history.'))return;
            await transfer(true);
          }
          toast(a==='handoff-quote'?"Quote queued for ServiceM8. Send and schedule it there.":"Approved sale queued for ServiceM8.");
          await loadSales();
          if(activeId===r.id)openDetail(r.id);
        } finally {b.disabled=false;}
      }

    } catch (err) {
      error(err);
    }
  });
  document.addEventListener("submit", async (e) => {
    const form = e.target;
    if(form.id==='sale-followup-settings-form') {
      e.preventDefault();
      try{await saveFollowupSettings(form);}catch(err){if(form.isConnected&&form.dataset.scope===peopleScope())error(err);}
      return;
    }
    if (form.id === 'sale-quote-new') {
      e.preventDefault();
      const f=new FormData(form),name=String(f.get('name')||'').trim();
      if(!name)return;
      if(!sb||!currentBusinessId){error(Error('Sign in before creating a customer quote.'));return;}
      const customer=newRecord({name,phone:String(f.get('phone')||'').trim(),email:String(f.get('email')||'').trim(),address:String(f.get('address')||'').trim(),source:'Manual'});
      records.unshift(customer);render();
      const submit=form.querySelector('button[type="submit"],button:last-child');if(submit)submit.disabled=true;
      try{await syncRecordToSupabase(customer);document.getElementById('sales-dialog').close();}
      catch(err){records=records.filter(x=>x!==customer);render();error(err);}
      if(records.includes(customer))try{await buildEarthQuote(customer.id);}catch(err){error(err);}
      return;
    }
    if (
      ![
        "sale-goal-form",
        "sale-stages-form",
        "sale-spend-form",
        "sale-private-form",
      ].includes(form.id)
    )
      return;
    e.preventDefault();
    const f = new FormData(form);
    const submit = form.querySelector('[type="submit"],button:last-child');
    if (submit) submit.disabled = true;
    try {
      if (form.id === "sale-goal-form") {
        const start = new Date(f.get("start") + "T00:00:00"),
          end = new Date(start),
          preset = f.get("preset");
        if (f.get("end")) {
          end.setTime(new Date(f.get("end") + "T00:00:00").getTime());
          end.setDate(end.getDate() + 1);
        } else if (preset === "week") end.setDate(end.getDate() + 7);
        else if (preset === "month") end.setMonth(end.getMonth() + 1);
        else if (preset === "quarter") end.setMonth(end.getMonth() + 3);
        else if (preset === "year") end.setFullYear(end.getFullYear() + 1);
        else throw Error("Choose an end date");
        if (end <= start) throw Error("End must be after start");
        const { error: err } = await sb.from("sales_goals").insert({
          business_id: currentBusinessId,
          label: f.get("label"),
          metric: f.get("metric"),
          target: Number(f.get("target")),
          starts_at: start.toISOString(),
          ends_at: end.toISOString(),
          salesperson_id: f.get("person") || null,
          reward: f.get("reward"),
        });
        if (err) throw err;
      }
      if (form.id === "sale-stages-form") {
        const pipeline = stages.map((s) => ({
            key: s.key,
            label: String(f.get("label-" + s.key)),
          })),
          probabilities = Object.fromEntries(
            stages.map((s) => [s.key, Number(f.get("prob-" + s.key)) / 100]),
          );
        const { error: err } = await sb.from("sales_settings").upsert({
          business_id: currentBusinessId,
          pipeline,
          probabilities,
          followup_days: Number(f.get("days")),
          updated_at: new Date().toISOString(),
        });
        if (err) throw err;
      }
      if (form.id === "sale-spend-form") {
        const { error: err } = await sb.from("sales_spend").insert({
          business_id: currentBusinessId,
          source: f.get("source"),
          campaign: f.get("campaign") || null,
          amount: Number(f.get("amount")),
          spent_at: f.get("date"),
        });
        if (err) throw err;
      }
      if (form.id === "sale-private-form") {
        await api("/api/sales/servicem8/private", {
          method: "POST",
          body: JSON.stringify({ apiKey: f.get("key") }),
        });
        loadConnection(true);
      }
      document.getElementById("sales-dialog").close();
      toast("Saved");
      await loadSales();
    } catch (err) {
      error(err);
    } finally {
      if (submit) submit.disabled = false;
    }
  });
  document.addEventListener('input',e=>{if(e.target.id==='sale-quote-search'){const host=document.getElementById('sale-quote-results');if(host)host.innerHTML=quotePickerRows(e.target.value);}});
  document.addEventListener('input',e=>{const form=e.target.closest('#sale-followup-settings-form');if(form){const status=form.querySelector('#sale-followup-saved-status');if(status)status.textContent='Unsaved changes. Press Save to apply your sequence.';}});
  // Match mobile selection and initial server-side login landing.
  document
    .querySelector('#bottom-nav [data-view="pipeline"]')
    ?.classList.remove("active");
  const dashboardNav = document.querySelector(
    '#bottom-nav [data-view="leads"]',
  );
  if (dashboardNav) {
    dashboardNav.dataset.view = "dashboard";
    dashboardNav.textContent = "Dashboard";
    dashboardNav.classList.add("active");
  }
  window.addEventListener("focus", () => {
    if (document.getElementById("conn-overlay")?.classList.contains("open"))
      loadConnection();
  });
  function showServiceM8Ready(url){
    let notice=document.getElementById('servicem8-quote-ready');
    if(!notice){notice=document.createElement('div');notice.id='servicem8-quote-ready';notice.className='sale-panel';notice.setAttribute('role','status');document.body.append(notice);}
    notice.replaceChildren();
    const link=document.createElement('a');link.href=url;link.className='btn accent';link.textContent='Quote ready — open in ServiceM8';notice.append(link);
    const close=document.createElement('button');close.className='btn ghost';close.textContent='Dismiss';close.onclick=()=>notice.remove();notice.append(close);
    toast('Your quote is ready in ServiceM8.');
  }
  window.TK_SALES_PLATFORM = {
    loadPeople, salespeople, salespersonControl, assignSalesperson, openFollowups, followupRows, followupControl, followupsOff, setFollowupsDisabled,
    openFollowupSettings, openFollowupHistory,
    request: api,
    moveStage: async (id, key) => move(record(id), key),
    transferQuote: async (id, options = {}) => {
      const r=record(id);
      if(!r)throw Error('Reopen this customer to load the saved quote.');
      if(r.stage==='cancelled')throw Error('This job is cancelled. Restore it before transferring.');
      const approved=M.won(r);
      // Sent and approved snapshots must not be rewritten just to hand them off.
      if(!options.saved&&!approved&&!r.quoteSentAt&&!['sent','accepted'].includes(r.quoteStatus)){
        const previousStage=r.stage;
        if(r.stage==='new')r.stage='quoting';
        try{await syncRecordToSupabase(r);}catch(error){r.stage=previousStage;throw error;}
      }
      if(!r.jobId||!r.quoteId||!r.services?.length||!(r.total>0))throw Error('Save service prices before sending this quote to ServiceM8.');
      const handoffScope=peopleScope();
      try{
        let result=await api('/api/sales/servicem8/handoff',{method:'POST',body:JSON.stringify({jobId:r.jobId,mode:approved?'approved':'quote'})});
        if(result.handoffKey){
          const handoffKey=result.handoffKey;
          toast('Sending to ServiceM8. You can keep using TurnKey.');
          for(let attempt=0;attempt<30;attempt++){
            if(peopleScope()!==handoffScope)throw Error('Your account changed. Reopen the customer.');
            result=await api('/api/sales/servicem8/handoff-status?key='+encodeURIComponent(handoffKey));
            if(peopleScope()!==handoffScope)throw Error('Your account changed. Reopen the customer.');
            if(result.ready||result.state==='succeeded'){
              if(result.url&&/^https:\/\/go\.servicem8\.com\/OpenJob\/[a-f0-9-]+$/i.test(result.url)){
                if(options.onReady){
                  if(options.onReady(result.url)===false)showServiceM8Ready(result.url);
                }else window.location.assign(result.url);
              }
              if(typeof render==='function')render();
              toast('Saved to ServiceM8. Use Send Quote there to email the customer and start its quote workflow.');return result;
            }
            if(result.state==='failed')throw Error(result.message||'ServiceM8 could not finish the transfer. Your prices are saved; retry to resume it.');
            options.onProgress?.('Sending to ServiceM8… You can keep using this screen.');
            await new Promise(resolve=>setTimeout(resolve,2000));
          }
        }
        options.onProgress?.('ServiceM8 is still processing this quote. Your prices are saved. Retry to check its progress.');
        toast('Still queued for ServiceM8. Your quote is saved.');return result;
      }catch(error){throw error;}

    },
    refresh: loadSales,
    syncServiceM8Dispatch,
    listServiceM8Jobs,
    report: currentReport,
    reset: () => {
      document.getElementById('servicem8-quote-ready')?.remove();
      pipelineScope="all"; pipelineSearch=""; pipelineDueOnly=false; pipelineShowOlder=false; pipelineFiltersOpen=false;
      search=""; sourceFilter=""; stageFilter=""; leadSort="newest"; leadLayout="cards"; leadsDueOnly=false; activeId=null;
      cloudGoals = [];
      spend = [];
      settings = {};
      ++followupEditorSerial;
      ++followupHistorySerial;followupHistoryItems=[];
      const history=document.getElementById('sale-followup-history');
      if(history){history.replaceChildren();document.getElementById('sales-dialog')?.close();}
      metrics = null;
      mappings = [];
      migrationError = "";
      ++connectionOpenSerial;connectionCache=null;connectionFlight=null;connectionSourcesFlight=null;connectionSourcesAt=0;connectionDirty=false;
      stages = defaults.map((x) => ({ ...x }));
    },
  };
})();
