/* Pure response/cohort metrics. Browser: TK_LEAD_RESPONSE; CommonJS/AMD supported.
 * All timestamps returned are epoch milliseconds; unavailable values are null.
 * Input: CRM records (or jobs rows with details/status). emails must already be
 * scoped by the caller to this opportunity, not merely to a shared customer.
 * responseEvents is a NEW record-local evidence contract, persisted in details:
 *   {type:'email_sent'|'sms_sent'|'call_completed'|'contact_confirmed', at}
 * Append only after confirmed sending or staff confirming actual contact.
 * Never append for opening a composer, clicking tel:, copying, or reading.
 * Legacy firstResponseAt alone is unsafe: stage changes also wrote that field.
 * activityLog.created_at is log/import time, not necessarily contact time.
 * No clock, I/O, mutation, or inferred dates. Rates are fractions, not percent.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports)
    module.exports = factory(require('./sales-metrics.js'), require('./lead-identity.js'));
  else if (typeof define === 'function' && define.amd)
    define(['./sales-metrics', './lead-identity'], factory);
  else root.TK_LEAD_RESPONSE = factory(root.TK_METRICS, root.TK_LEAD_IDENTITY);
})(typeof window === 'object' ? window : globalThis, function (metrics, identity) {
  'use strict';
  const list = value => Array.isArray(value) ? value : [];
  const time = value => {
    if (value == null || value === '' || !['number', 'string'].includes(typeof value)) return null;
    const n = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(n) && Math.abs(n) <= 8640000000000000 ? n : null;
  };
  const firstValid = values => values.map(time).find(n => n !== null) ?? null;
  const normalize = record => {
    const r = record && typeof record === 'object' ? record : {};
    return { ...r.details, ...r, stage: r.stage ?? r.status ?? r.details?.stage };
  };
  const won = r => metrics ? metrics.won(r) : ['won', 'scheduled', 'completed', 'paid'].includes(r.stage);
  const ratio = (n, d) => d ? n / d : null;
  const contactTypes = new Set(['email_sent', 'sms_sent', 'call_completed', 'contact_confirmed', 'quote_sent']);
  const successful = e => e.success !== false && !['failed', 'rejected', 'draft', 'unknown', 'pending', 'unsent'].includes(e.status);
  function related(event, r) {
    for (const keys of [['businessId', 'business_id'], ['jobId', 'job_id'], ['customerId', 'customer_id']]) {
      const a = event[keys[0]] ?? event[keys[1]], b = r[keys[0]] ?? r[keys[1]];
      if (a != null && b != null && String(a) !== String(b)) return false;
    }
    return event.opportunityId == null || r.id == null || String(event.opportunityId) === String(r.id);
  }
  function derive(record) {
    const r = normalize(record);
    // Prefer original intake dates. Do not use databaseCreatedAt/import time.
    const receivedAt = firstValid([r.requestSubmittedAt, r.receivedAt, r.createdAt, r.submittedAt,
      r.importedFrom ? null : r.created_at]);
    const evidence = [];
    for (const e of list(r.responseEvents))
      if (e && successful(e) && related(e, r) && contactTypes.has(e.type)) evidence.push(time(e.at));
    for (const e of list(r.emails))
      if (e && successful(e) && related(e, r) && e.direction === 'sent') evidence.push(time(e.sent_at));
    // TK_PIPELINE.applyEvent writes automatic history only after successful
    // communications; manual sales-platform stage transitions omit automatic.
    for (const e of list(r.salesHistory))
      if (e && e.automatic === true && ['contacted', 'quoted'].includes(e.to)) evidence.push(time(e.at));
    // Older generic activity rows cannot prove delivery. An integration may
    // attach explicit confirmation and the actual event time in detail.
    for (const e of list(r.activityLog))
      if (e && successful(e) && related(e, r) && contactTypes.has(e.type) && e.detail?.confirmed === true)
        evidence.push(firstValid([e.detail.sentAt, e.detail.contactedAt]));
    const valid = evidence.filter(n => n !== null && (receivedAt === null || n >= receivedAt));
    const firstResponseAt = valid.length ? valid.reduce((a, b) => Math.min(a, b)) : null;
    return {
      receivedAt, firstResponseAt,
      responseMinutes: receivedAt !== null && firstResponseAt !== null ? (firstResponseAt - receivedAt) / 60000 : null,
      // Match TK_METRICS cohort quote/win definitions; stage alone is no quote.
      quoted: time(r.quoteSentAt) !== null,
      won: won(r),
    };
  }
  function summarize(records) {
    const rows = list(records).filter(r => r && typeof r === 'object').map(normalize);
    const representatives = identity ? identity.selectRepresentatives(rows) : rows;
    const derived = representatives.map(derive);
    // Caller supplies the reporting cohort. Unknown arrival dates stay in the
    // success-rate denominator; only response-time averages require dates.
    const leads = derived.length, quoted = derived.filter(r => r.quoted).length,
      wins = derived.filter(r => r.won).length,
      quotedWins = derived.filter(r => r.quoted && r.won).length,
      responded = derived.filter(r => r.firstResponseAt !== null).length,
      timed = derived.filter(r => r.responseMinutes !== null);
    return {
      leads, quoted, won: wins, quotedWins, responded,
      quoteRate: ratio(quoted, leads), winRate: ratio(wins, leads), quoteWinRate: ratio(quotedWins, quoted),
      denominators: { quoteRate: leads, winRate: leads, quoteWinRate: quoted, averageResponseMinutes: timed.length },
      averageResponseMinutes: timed.length ? timed.reduce((sum, r) => sum + r.responseMinutes, 0) / timed.length : null,
      coverage: { received: derived.filter(r => r.receivedAt !== null).length, responded, timed: timed.length },
    };
  }
  function responseLabel(record){
    const minutes=derive(record).responseMinutes;
    if(minutes===null)return 'Not responded to';
    if(minutes<1)return 'Responded in less than a minute';
    if(minutes<60){const n=Math.round(minutes);return 'Responded in '+n+' minute'+(n===1?'':'s');}
    const n=Math.round(minutes/6)/10;return 'Responded in '+n+' hour'+(n===1?'':'s');
  }
  function responder(record, people=[]) {
    const r=normalize(record),at=derive(r).firstResponseAt;
    if(at===null)return null;
    const events=[
      ...list(r.responseEvents).filter(e=>e&&successful(e)&&related(e,r)&&contactTypes.has(e.type)&&time(e.at)===at),
      ...list(r.emails).filter(e=>e&&successful(e)&&related(e,r)&&e.direction==='sent'&&time(e.sent_at)===at),
      ...list(r.salesHistory).filter(e=>e&&e.automatic===true&&['contacted','quoted'].includes(e.to)&&time(e.at)===at),
      ...list(r.activityLog).filter(e=>e&&successful(e)&&related(e,r)&&contactTypes.has(e.type)&&e.detail?.confirmed===true&&firstValid([e.detail.sentAt,e.detail.contactedAt])===at)
    ];
    for(const e of events){
      const id=e.by||e.user_id||e.userId||e.detail?.userId;
      const person=list(people).find(p=>id&&String(p.id)===String(id));
      const name=e.byName||e.employee_name||person?.name;
      if(name&&!String(name).includes('@'))return String(name);
    }
    return 'Staff member not recorded';
  }
  function responseSummary(record,people=[]){
    const name=responder(record,people);
    return responseLabel(record)+(name?' · '+name:'');
  }
  return { derive, summarize, responseLabel, responder, responseSummary };

});
