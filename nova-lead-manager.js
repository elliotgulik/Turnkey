/* Nova Lead Manager: focused response workspace on TurnKey's existing CRM records. */
(function () {
  'use strict';
  const STORE = 'turnkey-nova-lead-manager-v1';
  const preferredDefaults = ['Forrest Hill','Takapuna','Devonport','Milford','Albany','Birkenhead','Northcote','Glenfield','Browns Bay','Mairangi Bay','Auckland CBD','Newmarket','Remuera','Epsom','Ponsonby','Herne Bay','Grey Lynn','Mount Eden','Sandringham','Kingsland'];
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const stages = [{key:'new',label:'New lead'},{key:'contacted',label:'Contacted'},{key:'quoted',label:'Quote sent'},{key:'followup',label:'Follow-up'},{key:'won',label:'Confirmed'},{key:'completed',label:'Completed'},{key:'lost',label:'Cancelled'}];
  let query='', source='', stage='open', gradeFilter='', salesperson='', zone='', sort='newest', detailId=null, areaOpen=false, overdueOnly=false;
  let previewId=null, previewBusiness=null, viewerScope=null;
  const disclosureState={};
  document.addEventListener('toggle',event=>{const el=event.target;if(el.isConnected&&el.matches?.('.nlm-grade-disclosure,.nlm-filter-disclosure'))disclosureState[el.className]=el.open;},true);
  let config = {suburbs: preferredDefaults.slice(), postcodes:['0620','0622','0624','0626','0627','0629','0630','0632','1010','1021','1022','1023','1024','1025']};

  function loadConfig(){
    try { const all=JSON.parse(localStorage.getItem(STORE)||'{}'); const saved=all[String(currentBusinessId||'default')]; config=Array.isArray(saved?.suburbs)?saved:{suburbs:preferredDefaults.slice(),postcodes:['0620','0622','0624','0626','0627','0629','0630','0632','1010','1021','1022','1023','1024','1025']}; } catch {config={suburbs:preferredDefaults.slice(),postcodes:[]};}
  }
  function saveConfig(){try{const all=JSON.parse(localStorage.getItem(STORE)||'{}');all[String(currentBusinessId||'default')]=config;localStorage.setItem(STORE,JSON.stringify(all));}catch{}if(typeof savePricingConfig==='function')void savePricingConfig();}
  function bizName(){try{return typeof docBizName==='function'?docBizName():'your business';}catch{return 'your business';}}
  function isOverdue(r){if(window.TK_SALES_PLATFORM?.followupsOff?.(r))return false;if(['won','completed','lost'].includes(keyStage(r)))return false;const now=Date.now(), next=r.nextFollowUpAt?Date.parse(r.nextFollowUpAt):null, at=stamp(r);return Number.isFinite(next)&&next<now||r.stage==='new'&&at&&now-at>86400000||r.stage==='quoted'&&r.quoteSentAt&&!r.clientResponded&&now-r.quoteSentAt>5*86400000;}
  function stamp(r){for(const v of [r.requestSubmittedAt,r.receivedAt,r.createdAt]){if(v==null||v==='')continue;const n=typeof v==='number'?v:Date.parse(v);if(Number.isFinite(n))return n;}return null;}
  function value(r){return window.TK_LEADS?.value(r)??(Number(r.total)>0?Number(r.total):null);}
  function zoneFor(r){
    const normalize=v=>String(v||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
    const raw=normalize(`${r.suburb||''} ${r.address||''}`), words=` ${raw} `;
    if(!raw)return 'uncertain';
    const matches=x=>{const name=normalize(x);return name&&words.includes(` ${name} `);};
    if(config.suburbs.some(matches)||(config.postcodes||[]).some(matches))return 'preferred';
    if(/\bnorth\s*shore\b|\b(?:central auckland|auckland central)\b/.test(raw))return 'preferred';
    // Auckland alone and unrecognised addresses are not evidence of being outside.
    const outside=['West Auckland','South Auckland','East Auckland','Henderson','Manurewa','Whangaparaoa','Orewa','Silverdale','Papakura','Pukekohe','Howick','Botany','Titirangi','New Lynn','Glen Eden','Te Atatu','Massey','Papatoetoe','Mangere','Manukau'];
    return outside.some(matches)?'outside':'uncertain';
  }
  function commercial(r){
    const propertyAnswers=formAnswers(r).filter(row=>/^(residentialorcommercial|propertytype|customertype)$/.test(row.label.toLowerCase().replace(/[^a-z0-9]/g,''))).map(row=>row.answer);
    const text=[r.propertyType,r.property_type,r.customerType,...propertyAnswers].map(readableAnswer).join(' ').toLowerCase();
    return /commercial|business|body corporate|school|industrial/.test(text);
  }
  function readableAnswer(value){return String(value??'').replace(/_/g,' ').replace(/\s+/g,' ').trim().replace(/^[,;\s]+|[,;\s]+$/g,'');}
  function formAnswers(r){
    const reader=window.TK_LEAD_ANSWERS;
    const submitted=reader?.answersFromSubmission?.(r.formAnswers)||[];
    if(submitted.length)return submitted.map(row=>({kind:row.kind==='service'?'services':/urgency|how.soon|timing/i.test(row.label)?'timing':'other',label:row.label,answer:row.answer}));
    const rows=reader?.answersFromNotes(String(r.notes||''))||[];
    if(!rows.some(row=>row.kind==='service')&&reader){
      const explicit=String(r.jobNotes||'').split(/\r?\n/).filter(line=>reader.isServiceField(line.split(':')[0]));
      rows.push(...reader.answersFromNotes(explicit.join('\n')).filter(row=>row.kind==='service'));
    }
    return rows.map(row=>({kind:row.kind==='service'?'services':/residential.or.commercial|property.type/i.test(row.label)?'property':/urgency|how.soon|preferred.timing/i.test(row.label)?'timing':'other',label:row.kind==='service'?'Customer request':/residential.or.commercial|property.type/i.test(row.label)?'Property type':/urgency|how.soon/i.test(row.label)?'Preferred timing':row.label,answer:readableAnswer(row.answer)}));
  }
  function services(r){
    // Explicit Wix selections stay separate from the customer's longer message.
    if(Array.isArray(r.formAnswers)&&r.formAnswers.length&&Array.isArray(r.requestedServices)&&r.requestedServices.length)return [...new Set(r.requestedServices.map(x=>readableAnswer(typeof x==='string'?x:x?.name||x?.label)).filter(Boolean))];
    const written=formAnswers(r).filter(x=>x.kind==='services').map(x=>x.answer);
    if(written.length)return [...new Set(written)];
    const items=[...(Array.isArray(r.requestedServices)?r.requestedServices:[]),...(Array.isArray(r.services)?r.services:[])];
    return [...new Set(items.map(x=>typeof x==='string'?x:x?.label||x?.name||(typeof SERVICES!=='undefined'?SERVICES[x?.svc]?.label:'')).map(readableAnswer).filter(Boolean))];
  }
  function answerList(r, includeRequests=false){
    const answers=window.TK_LEAD_ANSWERS?.presentRecord?.(r);
    if(!answers)return '';
    const rows=answers.filter(x=>includeRequests || (x.label!=='Requested services'&&x.group!=='Contact details'));
    const categories=[...new Set(rows.map(x=>x.group))];
    return categories.map(group=>`<section class="nlm-answer-group"><h4>${esc(group)}</h4><dl class="nlm-form-answers">${rows.filter(x=>x.group===group).map(x=>`<div><dt>${esc(x.label)}</dt><dd>${esc(x.answer)}${x.needsClarification?'<small class="nlm-answer-clarify">The customer did not name a service. Confirm what “outside” or “inside” refers to.</small>':''}</dd></div>`).join('')}</dl></section>`).join('');
  }
  function serviceList(items){return items.length?`<ul class="nlm-selected-services" aria-label="Selected services">${items.map(x=>`<li>${esc(x)}</li>`).join('')}</ul>`:'<p class="nlm-services-empty">Services not recorded</p>';}
  function automaticGrade(r){
    const area=zoneFor(r), requested=services(r), count=requested.length, answers=formAnswers(r);
    const urgency=[r.urgency,...answers.filter(x=>x.kind==='timing').map(x=>x.answer)].join(' ').toLowerCase();
    const missing=[...(area==='uncertain'?['service area']:[]),...(!count?['requested services']:[])];
    const result=(grade,why)=>({grade,why:missing.length?`${why}, tentative: confirm ${missing.join(' and ')}`:why});
    // Retain urgency's outside-area, single-service exception and commercial priority.
    if(/asap|as[\s_]+soon[\s_]+as[\s_]+possible|urgent/.test(urgency)&&!(area==='outside'&&count===1))return result('A','Urgent enquiry');
    if(commercial(r))return result('A','Commercial property');
    if(area==='preferred'&&count>1)return result('A','Preferred area, multiple services');
    if(area==='preferred'&&count===1&&/house|roof/i.test(requested[0]))return result('B','Preferred area, core service');
    if(area==='outside'&&count>1)return result('B','Multiple services');
    if(missing.length){
      const usable=count>0||[r.name,r.phone,r.email,r.address,r.suburb,r.notes,r.jobNotes,r.urgency,r.propertyType,r.property_type,r.customerType,...answers.map(x=>x.answer)].some(x=>typeof x==='string'&&x.trim());
      if(!usable)return {grade:'Review',why:'No usable enquiry details recorded'};
      return result(area==='outside'?'C':'B',area==='outside'?'Outside preferred area':'Enquiry details incomplete');
    }
    return result('C','Lower-fit enquiry');
  }
  function grade(r){return r.novaLeadManager?.gradeOverride||automaticGrade(r).grade;}
  function gradeBadge(r){
    const g=grade(r),why=r.novaLeadManager?.gradeOverride?'Manual override':automaticGrade(r).why;
    const label=g==='Review'?'Needs review':`Grade ${g}`;
    return `<span class="nlm-grade grade-${esc(g.toLowerCase())}" role="img" aria-label="${esc(label+': '+why)}" title="${esc(label+': '+why)}">${esc(g==='Review'?'?':g)}</span>`;
  }
  function sourceName(r){return r.source||'Manual';}
  function dateLabel(n){return n!=null?new Date(n).toLocaleString('en-NZ',{timeZone:'Pacific/Auckland',day:'numeric',month:'short',year:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit',hour12:true,timeZoneName:'short'}):'Date not recorded';}
  function ageLabel(n){if(n==null)return 'Age unknown';const minutes=Math.max(0,Math.floor((Date.now()-n)/60000)),hours=Math.floor(minutes/60),days=Math.floor(hours/24);return days?`${days} ${days===1?'day':'days'} ago`:hours?`${hours} ${hours===1?'hour':'hours'} ago`:minutes?`${minutes} min ago`:'Just now';}
  // UI delivery grouping only; the shared pipeline and revenue win semantics stay unchanged.
  function keyStage(r){if(['completed','paid'].includes(r.stage)||r.completedAt||r.postJobCompletedAt||r.jobStatus==='completed')return 'completed';return window.TK_PIPELINE?.key(r)||r.stage||'new';}
  // Alert lifetime follows the original enquiry arrival, never the last sync.
  function dashboardArchived(r){
    if(r.leadDashboardArchivedAt)return true;
    const profile=typeof currentBusinessProfile!=='undefined'?currentBusinessProfile:null;
    if(!profile||String(profile.id)!==String(currentBusinessId))return false;
    const cutoff=Date.parse(profile.pricing_config?.leadDashboardArchiveBefore||'');
    let raw=String(r.databaseCreatedAt||'').replace(' ','T');
    if(raw&&!/(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(raw))raw+='Z';
    const at=Date.parse(raw);
    return Number.isFinite(cutoff)&&Number.isFinite(at)&&at<=cutoff;
  }
  function isRecentUnresponded(r,now=Date.now()){const at=stamp(r);return !dashboardArchived(r)&&keyStage(r)==='new'&&!r.firstResponseAt&&!r.contactedAt&&!r.respondedAt&&!r.clientResponded&&!r.quoteSentAt&&at!==null&&at<=now&&now-at<3*86400000;}
  function recentLeads(now=Date.now()){return records.filter(r=>isRecentUnresponded(r,now)).sort((a,b)=>stamp(b)-stamp(a));}
  function alertReadKey(){return 'turnkey-lead-alerts-read:'+String(typeof currentBusinessId!=='undefined'?currentBusinessId||'default':'default')+':'+String(typeof currentUserId!=='undefined'?currentUserId||'default':'default');}
  function readAlerts(){try{const saved=JSON.parse(localStorage.getItem(alertReadKey())||'{}');return saved&&typeof saved==='object'&&!Array.isArray(saved)?saved:{};}catch{return {};}}
  function alertIdentity(r){return String(r.id)+':'+String(stamp(r));}
  function isAlertRead(r){return !!readAlerts()[alertIdentity(r)];}
  // Read state is per business/user and persists independently of the alert window.
  // Retain existing markers; their timestamps are never used as expiry dates.
  function setLeadRead(r,read){const state=readAlerts();if(read)state[alertIdentity(r)]=Date.now();else delete state[alertIdentity(r)];try{localStorage.setItem(alertReadKey(),JSON.stringify(state));}catch{}expose();}
  function markAlertRead(r){setLeadRead(r,true);void window.TK_LEAD_ENGAGEMENT?.opened(r);}
  function pendingLeads(now=Date.now()){const read=readAlerts();return recentLeads(now).filter(r=>!read[alertIdentity(r)]);}
  function clearLeadAlerts(){
    const now=Date.now(),leads=pendingLeads(now),state=readAlerts();
    for(const r of leads)state[alertIdentity(r)]=now;
    try{localStorage.setItem(alertReadKey(),JSON.stringify(state));}catch{}
    expose();
  }
  function renderLeadAlerts(){const host=document.getElementById('lead-alert-list');if(!host)return;const leads=pendingLeads();host.innerHTML=leads.length?`<button type="button" class="btn ghost" data-nlm="clear-alerts">Clear all</button>`+leads.map(r=>`<button type="button" class="nlm-alert-row unread" data-nlm="alert" data-id="${esc(r.id)}"><strong>${esc(r.name||'New enquiry')}<small class="nlm-alert-read-state">New</small></strong><span>${esc(sourceName(r))} · ${esc(dateLabel(stamp(r)))}</span><small>${esc(services(r).join(', ')||r.address||'Open enquiry')}</small></button>`).join(''):'<div class="empty-state"><p>No new leads awaiting a response.</p></div>';}
  function staleNewLead(r){const received=stamp(r);return keyStage(r)==='new'&&received!==null&&received<Date.now()-3*86400000;}
  function inScope(r,scope){const key=keyStage(r);if(key!=='new'||dashboardArchived(r))return false;return scope==='all'||(['open','new'].includes(scope)&&isRecentUnresponded(r));}
  function ownerKey(r){return r.assignedSalespersonId?'id:'+r.assignedSalespersonId:r.salespersonName?'name:'+r.salespersonName.trim().toLowerCase():'unassigned';}
  function ownerTone(r){if(ownerKey(r)==='unassigned')return 'unassigned';const name=String(r.salespersonName||r.assignedSalespersonId).trim().toLowerCase();let hash=0;for(const ch of name)hash=(hash*31+ch.charCodeAt(0))>>>0;return String(hash%6);}
  function ownerOptions(){const options=new Map();for(const person of window.TK_SALES_PLATFORM?.salespeople?.()||[])options.set('id:'+person.id,person.name);for(const r of records){const key=ownerKey(r);if(key!=='unassigned'&&!options.has(key))options.set(key,r.salespersonName||'Assigned salesperson');}return [...options].sort((a,b)=>a[1].localeCompare(b[1]));}
  function viewer(){
    const id=String(typeof currentUserId!=='undefined'?currentUserId||'':'');
    const session=window.TK_CURRENT_SESSION?.user;
    const account=session?.id===id?session:null;
    const members=typeof staff!=='undefined'&&Array.isArray(staff)?staff:[];
    const local=members.find(p=>String(p.id)===id);
    const people=window.TK_SALES_PLATFORM?.salespeople?.()||[];
    const person=people.find(p=>String(p.id)===id||(p.aliases||[]).some(a=>String(a)===id))||people.find(p=>account?.email&&p.email?.toLowerCase()===account.email.toLowerCase());
    const ownName=records.find(r=>id&&String(r.assignedSalespersonId||'')===id&&r.salespersonName)?.salespersonName;
    const profileName=local?.name&&!String(local.name).includes('@')?local.name:'';
    const fullName=String(profileName||account?.user_metadata?.full_name||account?.user_metadata?.name||account?.user_metadata?.given_name||person?.name||ownName||'').trim();
    const email=account?.email||local?.email||'';
    const localPart=email.split('@')[0];
    const first=fullName.split(/\s+/)[0]||(/[._-]/.test(localPart)?localPart.split(/[._-]/)[0]:'');
    const aliases=new Set([id,...(person?.aliases||[]),person?.id,person?.serviceM8Id].filter(Boolean).map(String));
    for(const alias of [...aliases])if(alias.startsWith('servicem8:'))aliases.add(alias.slice(10));
    return {id,first:first?first[0].toUpperCase()+first.slice(1):'',fullName,aliases};
  }
  function mine(r){
    const v=viewer();if(!v.id)return false;
    if(r.assignedSalespersonId)return v.aliases.has(String(r.assignedSalespersonId));
    const normalize=value=>String(value||'').trim().toLowerCase().replace(/\s+/g,' ');
    if(!r.salespersonName||!v.fullName)return false;
    const value=normalize(r.salespersonName),name=normalize(v.fullName);
    if(value===name)return true;
    // Legacy first-name assignments qualify only when unambiguous in this company.
    if(value!==normalize(v.first))return false;
    const names=new Set((window.TK_SALES_PLATFORM?.salespeople?.()||[]).map(p=>normalize(p.name)).filter(n=>n.split(' ')[0]===value));
    return names.size===1&&names.has(name);
  }
  function owned(r){return salesperson==='mine'?mine(r):!salesperson||ownerKey(r)===salesperson;}
  function dashboardTitle(){const first=viewer().first;return first?first+'’s Leads Dashboard':'Your Leads Dashboard';}
  function unreadLabel(r){const at=stamp(r);return !isAlertRead(r)&&at!==null&&at<=Date.now()&&Date.now()-at<3*86400000?'NEW':'UNREAD';}
  function filtered(){let rs=records.filter(r=>inScope(r,stage)&&owned(r));if(query.trim()){const q=query.toLowerCase();rs=rs.filter(r=>[r.name,r.email,r.phone,r.address,r.suburb,sourceName(r),services(r).join(' ')].join(' ').toLowerCase().includes(q));}if(source)rs=rs.filter(r=>sourceName(r)===source);if(gradeFilter)rs=rs.filter(r=>grade(r)===gradeFilter);if(zone)rs=rs.filter(r=>zoneFor(r)===zone);if(overdueOnly)rs=rs.filter(isOverdue);return rs.sort((a,b)=>{if(sort==='value-high'||sort==='value-low'){const x=value(a)||0,y=value(b)||0;return sort==='value-high'?y-x:x-y;}if(sort==='name')return String(a.name||'').localeCompare(String(b.name||''));if(sort==='priority'){const rank={A:0,Review:1,B:2,C:3};return rank[grade(a)]-rank[grade(b)]||(stamp(a)||0)-(stamp(b)||0);}if(sort==='oldest')return (stamp(a)||Infinity)-(stamp(b)||Infinity);return (stamp(b)||0)-(stamp(a)||0);});}
  function tag(text,cls=''){return `<span class="nlm-tag ${cls}">${esc(text)}</span>`;}
  function drawManager(){
    expose();const host=document.getElementById('view-leads');if(!host)return;loadConfig();
    const business=String(typeof currentBusinessId!=='undefined'?currentBusinessId||'default':'default');
    const scope=business+':'+viewer().id;
    if(viewerScope!==scope){
      // Filters and open editors belong to the company that opened them.
      if(previewBusiness!==null){query=source=gradeFilter=salesperson=zone='';stage='open';sort='newest';overdueOnly=false;detailId=null;areaOpen=false;}
      previewId=null;previewBusiness=business;viewerScope=scope;salesperson=viewer().id?'mine':'';
    }
    void window.TK_SALES_PLATFORM?.loadPeople?.();
    const incoming=records.filter(r=>!dashboardArchived(r)&&keyStage(r)==='new'&&owned(r)),rs=filtered(),sources=[...new Set(incoming.map(sourceName))].sort();
    const selected=rs.find(r=>String(r.id)===previewId)||rs[0];
    previewId=selected?String(selected.id):null;
    host.innerHTML=`<div class="nlm-shell nlm-compact nlm-reference">
      <header class="nlm-header"><div><h2>${esc(dashboardTitle())} <span class="nlm-heading-count">${rs.length}</span></h2><p>${salesperson==='mine'?'Your assigned enquiries. Open a lead to mark it as read.':salesperson==='unassigned'?'New enquiries waiting for a salesperson.':'Company enquiries, filtered by salesperson.'}</p></div><div class="nlm-header-actions"><button class="btn ghost" type="button" onclick="switchView('pipeline')">Pipeline</button><button class="btn ghost nlm-alert-button" type="button" data-nlm="notifications" aria-label="New lead notifications">${bellIcon()}<span class="nlm-alert-count">${pendingLeads().length}</span></button><details class="nlm-tools"><summary>Tools</summary><div><button class="btn ghost" type="button" data-sale-action="followups">Follow-ups</button><button class="btn ghost" type="button" data-nlm="area">Service area</button><button class="btn ghost" type="button" onclick="openImportWizard()">Import leads</button></div></details><button class="btn primary" type="button" onclick="openLeadModal()">+ New lead</button></div></header>
      <div class="nlm-owner-tabs" role="group" aria-label="Lead assignment">${[['mine','My leads'],['unassigned','Unassigned'],['','All leads']].map(([key,label])=>`<button type="button" data-nlm-owner="${key}" aria-pressed="${salesperson===key}" ${key==='mine'&&!viewer().id?'disabled':''}>${label} <span>${records.filter(r=>inScope(r,stage)&&(key==='mine'?mine(r):!key||ownerKey(r)===key)).length}</span></button>`).join('')}</div>
      <div class="nlm-command-row"><div class="nlm-scopes" role="group" aria-label="Opportunity status">${[['open','Recent'],['all','All new leads']].map(([key,label])=>`<button type="button" data-nlm-scope="${key}" aria-pressed="${stage===key}">${label} <span>${records.filter(r=>inScope(r,key)&&owned(r)).length}</span></button>`).join('')}</div><label class="nlm-search"><input aria-label="Search leads" type="search" data-nlm-filter="query" value="${esc(query)}" placeholder="Search customers, addresses or services"></label><details class="nlm-filter-disclosure" ${(disclosureState['nlm-filter-disclosure']??false)?'open':''}><summary>Filters${source||zone||gradeFilter||salesperson||overdueOnly?' · Active':''}</summary><div class="nlm-filters"><label><span>Salesperson</span><select aria-label="Filter by salesperson" data-nlm-filter="salesperson"><option value="mine" ${salesperson==='mine'?'selected':''}>My leads</option><option value="" ${!salesperson?'selected':''}>All salespeople</option><option value="unassigned" ${salesperson==='unassigned'?'selected':''}>Unassigned</option>${ownerOptions().map(([id,name])=>`<option value="${esc(id)}" ${salesperson===id?'selected':''}>${esc(name)}</option>`).join('')}</select></label><label><span>Source</span><select data-nlm-filter="source"><option value="">All sources</option>${sources.map(s=>`<option value="${esc(s)}" ${source===s?'selected':''}>${esc(s)}</option>`).join('')}</select></label><label><span>Service area</span><select data-nlm-filter="zone"><option value="">All areas</option><option value="preferred" ${zone==='preferred'?'selected':''}>Preferred</option><option value="outside" ${zone==='outside'?'selected':''}>Outside</option><option value="uncertain" ${zone==='uncertain'?'selected':''}>Needs checking</option></select></label><label><span>Lead grade</span><select data-nlm-filter="grade"><option value="">All grades</option>${['A','B','C','Review'].map(g=>`<option value="${g}" ${gradeFilter===g?'selected':''}>${g==='Review'?'Needs review':g}</option>`).join('')}</select></label><label><span>Sort by</span><select data-nlm-filter="sort"><option value="newest" ${sort==='newest'?'selected':''}>Newest first</option><option value="oldest" ${sort==='oldest'?'selected':''}>Oldest first</option><option value="priority" ${sort==='priority'?'selected':''}>Best fit</option><option value="value-high" ${sort==='value-high'?'selected':''}>Highest value</option><option value="value-low" ${sort==='value-low'?'selected':''}>Lowest value</option><option value="name" ${sort==='name'?'selected':''}>Customer name</option></select></label><label class="nlm-overdue"><input type="checkbox" data-nlm-filter="overdue" ${overdueOnly?'checked':''}><span>Needs follow-up</span></label></div></details></div>
      <div class="nlm-result-line"><span>${rs.length} ${rs.length===1?'enquiry':'enquiries'}${stage==='open'?' · Received in the last 3 days':''}</span><button type="button" class="nlm-clear" data-nlm="clear">Reset filters</button></div>
      ${rs.length?`<div class="nlm-master-detail"><div class="nlm-list" aria-label="Lead enquiries">${rs.map(card).join('')}</div>${preview(selected)}</div>`:`<div class="nlm-empty"><h3>No enquiries match</h3><p>Try All new leads or clear your filters.</p><button class="btn ghost" data-nlm="clear">Clear filters</button></div>`}
      <p class="nlm-queue-note">Automatic follow-up emails are paused. Nothing is sent without your action.</p>
      ${detailId?detail(records.find(r=>String(r.id)===String(detailId))):''}
      ${areaOpen?`<div class="nlm-detail-backdrop" data-nlm="dismiss-area"><section class="nlm-detail nlm-area-dialog" role="dialog" aria-modal="true" aria-labelledby="nlm-area-title"><header><h3 id="nlm-area-title">Preferred service area</h3><button class="nlm-close" data-nlm="cancel-area" aria-label="Close">×</button></header><div class="nlm-detail-scroll"><label class="nlm-note">Preferred suburbs<textarea data-nlm-area="suburbs" rows="6">${esc(config.suburbs.join('\n'))}</textarea></label><label class="nlm-note">Preferred postcodes<input data-nlm-area="postcodes" value="${esc(config.postcodes.join(', '))}"></label><div class="nlm-detail-buttons"><button class="btn ghost" data-nlm="cancel-area">Cancel</button><button class="btn primary" data-nlm="save-area">Save service area</button></div></div></section></div>`:''}</div>`;
  }
  function bookingLabel(r){const start=r.serviceM8Booking?.startAt;if(start&&Number.isFinite(Date.parse(start)))return dateLabel(Date.parse(start));const day=r.scheduledDateISO;return /^\d{4}-\d{2}-\d{2}$/.test(day||'')?new Date(day+'T12:00:00').toLocaleDateString('en-NZ',{day:'numeric',month:'short',year:'numeric'}):'';}
  function card(r){const at=stamp(r),amount=value(r),follow=r.nextFollowUpAt?new Date(r.nextFollowUpAt):null;
    const original=window.TK_LEAD_REQUEST?.requests(r)||[],requests=(original.length?original:services(r)).map(readableAnswer),owner=r.salespersonName||'Unassigned';
    return `<article class="nlm-card ${isAlertRead(r)?'read':'unread'} ${String(r.id)===previewId?'selected':''}" data-nlm-record="${esc(r.id)}" tabindex="0" aria-label="${esc(r.name||'Unnamed lead')}. ${isAlertRead(r)?'Read':'Unread'}. Select lead"><div class="nlm-customer-cell"><div class="nlm-card-top"><button class="nlm-name" data-nlm="select" data-id="${esc(r.id)}">${esc(r.name||'Unnamed lead')}</button><span class="nlm-new" ${isAlertRead(r)?'hidden':''}>${unreadLabel(r)}</span>${gradeBadge(r)}</div><p class="nlm-row-address">${esc(r.address||r.suburb||'Address needed')}</p>${r.phone?`<a class="nlm-row-phone" href="tel:${esc(String(r.phone).replace(/[^+\d]/g,''))}">${esc(r.phone)}</a>`:''}</div><div class="nlm-services"><div class="nlm-row-services">${requests.length?serviceList(requests):'<span class="nlm-muted">Not specified</span>'}</div>${isOverdue(r)?`<span class="nlm-row-overdue">${follow?'Follow-up overdue':'Awaiting response'}</span>`:''}</div><div class="nlm-source-cell"><span class="nlm-source-label">${esc(sourceName(r))}</span></div><div class="nlm-received-cell"><time datetime="${at!==null?new Date(at).toISOString():''}" title="${esc(dateLabel(at))}">${esc(ageLabel(at))}</time><small class="nlm-muted">${esc(window.TK_LEAD_RESPONSE?.responseSummary(r,typeof staff!=='undefined'?staff:[])||'Not responded to')}</small><button class="nlm-owner-link" data-owner-tone="${ownerTone(r)}" data-nlm="detail" data-id="${esc(r.id)}">${esc(owner)}</button></div><div class="nlm-value-cell">${window.TK_SM8_PRICING?.snapshot(r)?esc(window.TK_SM8_PRICING.total(r)):amount?esc(money(amount)):'<span class="nlm-muted">Not estimated</span>'}</div><div class="nlm-actions"><button class="nlm-action" data-nlm="quote" data-id="${esc(r.id)}">Build quote</button>${r.phone?`<a class="nlm-action nlm-row-call" href="tel:${esc(String(r.phone).replace(/[^+\d]/g,''))}">Call</a>`:''}<button class="nlm-row-open" data-nlm="detail" data-id="${esc(r.id)}" aria-label="Open ${esc(r.name||'lead')}"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button></div></article>`;
  }
  function preview(r){
    if(!r)return '';
    const amount=value(r);
    return `<aside class="nlm-preview" aria-labelledby="nlm-preview-title"><header><h3 id="nlm-preview-title">${esc(r.name||'Unnamed lead')}</h3><p>${esc(sourceName(r))}, ${esc(dateLabel(stamp(r)))}</p></header><dl class="nlm-preview-fields"><dt>Lead openings</dt><dd data-lead-open-state="${esc(r.id)}">${esc(window.TK_LEAD_ENGAGEMENT?.label(r)||'Opening time not yet recorded')}</dd><dt>Phone</dt><dd>${r.phone?`<a href="tel:${esc(String(r.phone).replace(/[^+\d]/g,''))}">${esc(r.phone)}</a>`:'Not provided'}</dd><dt>Email</dt><dd>${r.email?`<button class="nlm-clear" data-nlm="email" data-id="${esc(r.id)}">${esc(r.email)}</button>`:'Not provided'}</dd><dt>Address</dt><dd>${esc(r.address||r.suburb||'Not provided')}</dd><dt>Grade</dt><dd>${gradeBadge(r)}<small class="nlm-grade-reason">${esc(r.novaLeadManager?.gradeOverride?'Manual override':automaticGrade(r).why)}</small></dd><dt>Owner</dt><dd>${esc(r.salespersonName||'Unassigned')}</dd>${amount?`<dt>Quote value</dt><dd>${esc(money(amount))}</dd>`:''}</dl>${answerList(r,true)}<div class="nlm-preview-actions"><button class="btn primary" data-nlm="quote" data-id="${esc(r.id)}">Build quote</button>${r.phone?`<a class="btn ghost" href="tel:${esc(String(r.phone).replace(/[^+\d]/g,''))}">Call</a>`:''}<button class="btn ghost" data-nlm="detail" data-id="${esc(r.id)}">Manage lead</button></div></aside>`;
  }
  function selectLead(r){
    if(!r)return;
    markAlertRead(r);previewId=String(r.id);
    if(!window.matchMedia('(min-width: 1100px)').matches)detailId=String(r.id);
    rerender();
    requestAnimationFrame(()=>{if(detailId)document.getElementById('nlm-detail-title')?.focus({preventScroll:true});else document.querySelector(`[data-nlm-record="${CSS.escape(String(r.id))}"] .nlm-name`)?.focus({preventScroll:true});});
  }
  function detail(r){if(!r)return '';const z=zoneFor(r),ac=automaticGrade(r),amount=value(r);
    return `<div class="nlm-detail-backdrop" data-nlm="close"><section class="nlm-detail nlm-record-panel" role="dialog" aria-modal="true" aria-labelledby="nlm-detail-title"><header><div><h3 id="nlm-detail-title" tabindex="-1">${esc(r.name||'Unnamed lead')}</h3><p>${esc(sourceName(r))} · ${esc(dateLabel(stamp(r)))}</p></div><button class="nlm-close" data-nlm="close" aria-label="Close">×</button></header><div class="nlm-detail-scroll">
    <div class="nlm-primary-actions">${r.phone?`<a class="btn ghost" href="tel:${esc(String(r.phone).replace(/[^+\d]/g,''))}">Call customer</a>`:''}<button class="btn ghost" data-nlm="email" data-id="${esc(r.id)}">Compose email</button><button class="btn primary" data-nlm="quote" data-id="${esc(r.id)}">Build quote</button></div>
    <section class="nlm-record-section"><div class="nlm-section-heading"><h4>Customer &amp; property</h4><button class="nlm-clear" data-nlm="edit-contact" data-id="${esc(r.id)}">Edit details</button></div><dl class="nlm-fields"><dt>First opened</dt><dd data-lead-open-state="${esc(r.id)}">${esc(window.TK_LEAD_ENGAGEMENT?.get(r)?window.TK_LEAD_ENGAGEMENT.get(r).firstOpenedBy+' · '+dateLabel(Date.parse(window.TK_LEAD_ENGAGEMENT.get(r).firstOpenedAt)):'Opening time not yet recorded')}</dd><dt>Phone</dt><dd>${r.phone?esc(r.phone):'Not provided'}</dd><dt>Email</dt><dd>${r.email?esc(r.email):'Not provided'}</dd><dt>Property</dt><dd>${esc(r.address||r.suburb||'Not provided')}</dd>${amount?`<dt>Quote value</dt><dd><strong>${esc(money(amount))}</strong></dd>`:''}${bookingLabel(r)?`<dt>Booked</dt><dd>${esc(bookingLabel(r))}</dd>`:''}</dl></section>
    <section class="nlm-record-section"><h4>Customer request</h4><div class="nlm-service-list">${window.TK_LEAD_REQUEST?.render(r)||(!window.TK_SM8_PRICING?.snapshot(r)?serviceList(services(r)):'')}${window.TK_SM8_PRICING?.render(r,{compact:true})||''}</div>${answerList(r)}</section>
    <section class="nlm-record-section"><div class="nlm-section-heading"><h4>Manage this enquiry</h4><button type="button" class="nlm-read-toggle" data-nlm="toggle-read" data-id="${esc(r.id)}">Mark as ${isAlertRead(r)?'unread':'read'}</button></div><div class="nlm-manage-grid"><label class="nlm-stage-select"><span>Sales stage</span><select aria-label="Sales stage" data-nlm-stage="${esc(r.id)}" ${keyStage(r)==='completed'?'disabled':''}>${stages.filter(x=>x.key!=='completed'||keyStage(r)==='completed').map(x=>`<option value="${x.key}" ${keyStage(r)===x.key?'selected':''}>${x.label}</option>`).join('')}</select></label>${window.TK_SALES_PLATFORM?.salespersonControl?.(r)||''}</div><div class="nlm-followup-summary"><span>${window.TK_SALES_PLATFORM?.followupsOff?.(r)?'Follow-ups are off for this customer':r.nextFollowUpAt?`Follow up ${esc(dateLabel(Date.parse(r.nextFollowUpAt)))}`:'No follow-up scheduled'}</span>${window.TK_SALES_PLATFORM?.followupsOff?.(r)?'':`<button class="nlm-clear" data-nlm="follow" data-id="${esc(r.id)}">Set follow-up</button>`}</div>${window.TK_SALES_PLATFORM?.followupControl?.(r)||''}</section>
    <section class="nlm-record-section"><label class="nlm-note"><span>Sales notes</span><textarea data-nlm-notes="${esc(r.id)}" rows="3" placeholder="Useful context for the next conversation…">${esc(r.salesNotes||'')}</textarea></label><div class="nlm-note-actions"><button class="btn ghost" data-nlm="save-note" data-id="${esc(r.id)}">Save notes</button></div></section>
    <details class="nlm-record-extra"><summary>Lead fit &amp; extra tools</summary><div class="nlm-detail-grade">${gradeBadge(r)}<div><b>${esc(r.novaLeadManager?.gradeOverride?'Manual override':ac.why)}</b><small>${esc(z==='preferred'?'Preferred area':z==='outside'?'Outside preferred area':'Address needs review')} · A guide, not a conversion prediction</small></div><select aria-label="Lead fit grade" data-nlm-override="${esc(r.id)}"><option value="">Automatic grade (${ac.grade})</option>${['A','B','C'].map(x=>`<option value="${x}" ${r.novaLeadManager?.gradeOverride===x?'selected':''}>Set grade ${x}</option>`).join('')}</select></div><div class="nlm-detail-buttons">${r.address?`<button class="btn ghost" data-nlm="maps" data-id="${esc(r.id)}">Directions</button>`:''}<button class="btn ghost" data-nlm="copy-script" data-id="${esc(r.id)}">Copy call opener</button><button class="btn ghost" data-nlm="record" data-id="${esc(r.id)}">Full customer history</button></div></details></div></section></div>`;
  }
  function rerender(){const active=document.activeElement, selector=active?.dataset?.nlmFilter, start=active?.selectionStart,end=active?.selectionEnd;drawManager();if(selector){const next=document.querySelector(`[data-nlm-filter="${selector}"]`);next?.focus();if(selector==='query'&&start!=null)next?.setSelectionRange(start,end);}}
  async function persist(r){if(typeof syncRecordToSupabase!=='function')throw Error('TurnKey record saving is unavailable.');await syncRecordToSupabase(r);}
  function earth(r){if(!r.address){toast('Add a property address before opening Google Earth.');return;}if(window.TK_EARTH_QUOTES?.open){window.TK_EARTH_QUOTES.open(Number(r.id));return;}const url=`https://earth.google.com/web/search/${encodeURIComponent([r.address,r.suburb,'New Zealand'].filter(Boolean).join(', '))}`;window.open(url,'_blank','noopener');}
  function openEmail(r){if(!r.email){if(typeof openCustomerProfile==='function')openCustomerProfile(r.id);toast('Add an email address to this customer first.');return;}if(typeof openComposeModal==='function')openComposeModal({to:r.email,subject:`Your enquiry with ${bizName()}`,customerId:r.customerId,jobId:r.jobId,opportunityId:String(r.id)});else window.location.href=`mailto:${encodeURIComponent(r.email)}`;}
  function handleClick(e){const assignment=e.target.closest('[data-nlm-owner]');if(assignment){salesperson=assignment.dataset.nlmOwner;previewId=null;detailId=null;rerender();document.querySelector(`[data-nlm-owner="${salesperson}"]`)?.focus();return;}const row=e.target.closest('[data-nlm-record]');if(row){const lead=records.find(x=>String(x.id)===row.dataset.nlmRecord);if(lead)markAlertRead(lead);}const scopeButton=e.target.closest('[data-nlm-scope]');if(scopeButton){stage=scopeButton.dataset.nlmScope;rerender();document.querySelector(`[data-nlm-scope="${stage}"]`)?.focus();return;}const gradeButton=e.target.closest('[data-nlm-grade]');if(gradeButton){gradeFilter=gradeButton.dataset.nlmGrade;rerender();return;}const b=e.target.closest('[data-nlm]');if(!b){if(row&&!e.target.closest('a,button,input,select,textarea,summary,label,[contenteditable]')){selectLead(records.find(x=>String(x.id)===row.dataset.nlmRecord));}return;}const action=b.dataset.nlm,r=records.find(x=>String(x.id)===String(b.dataset.id));if(action==='select'){selectLead(r);return;}if(action==='notifications'){renderLeadAlerts();openModal('lead-alert-overlay');return;}if(action==='clear-alerts'){clearLeadAlerts();return;}if(action==='alert'){if(!r)return;markAlertRead(r);closeModal('lead-alert-overlay');query=source=gradeFilter=salesperson=zone='';stage='all';overdueOnly=false;detailId=String(r.id);switchView('leads');return;}if(action==='area'){areaOpen=true;rerender();return;}if(action==='cancel-area'||action==='dismiss-area'){if(action==='cancel-area'||e.target===b){areaOpen=false;rerender();}return;}if(action==='save-area'){const suburbs=document.querySelector('[data-nlm-area="suburbs"]')?.value||'',postcodes=document.querySelector('[data-nlm-area="postcodes"]')?.value||'';config={suburbs:suburbs.split(/[\n,]+/).map(x=>x.trim()).filter(Boolean),postcodes:postcodes.split(/[\n,]+/).map(x=>x.trim()).filter(Boolean)};areaOpen=false;saveConfig();rerender();toast('Service area saved.');return;}if(action==='clear'){query=source=gradeFilter=zone='';salesperson=viewer().id?'mine':'';stage='open';sort='newest';overdueOnly=false;rerender();return;}if(action==='close'){if(e.target===b||b.classList.contains('nlm-close')){detailId=null;rerender();}return;}if(action==='toggle-read'&&r){setLeadRead(r,!isAlertRead(r));rerender();document.querySelector('[data-nlm="toggle-read"]')?.focus();return;}if(action==='detail'){if(r)markAlertRead(r);detailId=String(r?.id);rerender();requestAnimationFrame(()=>document.getElementById('nlm-detail-title')?.focus({preventScroll:true}));return;}if(!r)return;if(action==='earth'){earth(r);return;}if(action==='maps'){window.open(`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent([r.address,r.suburb,'New Zealand'].filter(Boolean).join(', '))}`,'_blank','noopener');return;}if(action==='quote'){detailId=null;rerender();if(window.TK_EARTH_QUOTES?.open)window.TK_EARTH_QUOTES.open(Number(r.id));else if(typeof openQuoteModal==='function')openQuoteModal(r.id);return;}if(action==='record'){detailId=null;rerender();openDetail(r.id);return;}if(action==='edit-contact'){detailId=null;rerender();openCustomerProfile(r.id);return;}if(action==='email'){openEmail(r);return;}if(action==='follow'){detailId=null;rerender();openDetail(r.id);requestAnimationFrame(()=>{const input=document.getElementById('sale-followup');input?.scrollIntoView({block:'center',behavior:'smooth'});input?.focus({preventScroll:true});});toast('Set the follow-up date in the saved sales details.');return;}if(action==='save-note'){const note=document.querySelector(`[data-nlm-notes="${CSS.escape(String(r.id))}"]`)?.value||'';r.salesNotes=note;persist(r).then(()=>{render();toast('Sales notes saved.');}).catch(err=>toast(`Could not save notes: ${err.message}`));return;}if(action==='copy-script'){const sv=services(r);const text=`Hi ${r.name||'there'}, this is [your name] from ${bizName()}. Thanks for reaching out about ${sv.join(', ')||'your property'}. I’d love to confirm a few details before preparing your quote. Is now a good time to talk?`;navigator.clipboard?.writeText(text).then(()=>toast('Call opener copied.')).catch(()=>toast(text));}}
  function handleChange(e){if(e.target.matches('[data-nlm-filter]')){const k=e.target.dataset.nlmFilter;if(k==='query')return;({source:v=>source=v,salesperson:v=>salesperson=v,stage:v=>stage=v,zone:v=>zone=v,grade:v=>gradeFilter=v,sort:v=>sort=v,overdue:()=>overdueOnly=e.target.checked}[k]?.(e.target.value));rerender();return;}if(e.target.matches('[data-nlm-grade]')){gradeFilter=e.target.dataset.nlmGrade;rerender();return;}if(e.target.matches('[data-nlm-stage]')){const r=records.find(x=>String(x.id)===String(e.target.dataset.nlmStage));if(!r)return;if(keyStage(r)==='completed'){rerender();return;}const next=e.target.value;if(window.TK_SALES_PLATFORM?.moveStage){void window.TK_SALES_PLATFORM.moveStage(r.id,next).finally(()=>drawManager());}else{toast('TurnKey stage controls are still loading. Try again.');rerender();}return;}if(e.target.matches('[data-nlm-override]')){const r=records.find(x=>String(x.id)===String(e.target.dataset.nlmOverride));if(!r)return;r.novaLeadManager=r.novaLeadManager||{};r.novaLeadManager.gradeOverride=e.target.value||null;persist(r).then(()=>{render();toast('Lead grade saved.');}).catch(err=>toast(`Could not save grade: ${err.message}`));}}
  function handleInput(e){if(e.target.matches('[data-nlm-filter="query"]')){query=e.target.value;rerender();}}
  const baseRender=render, baseSwitch=switchView;
  render=function(){baseRender();updateMobileNav();expose();if(document.getElementById('view-leads')?.classList.contains('active'))drawManager();};
  switchView=function(v){baseSwitch(v);updateMobileNav();if(v==='leads'){if(window.TK_VIEW_STATE)window.TK_VIEW_STATE.visit('leads',drawManager);else drawManager();}};
  document.addEventListener('click',handleClick);
  document.addEventListener('keydown',e=>{if((e.key==='Enter'||e.key===' ')&&e.target.matches?.('[data-nlm-record]')){e.preventDefault();e.target.click();}});
  document.addEventListener('change',handleChange);
  document.addEventListener('input',handleInput);
  const nav=document.querySelector('#tabs [data-view="leads"]');if(nav){nav.classList.add('lead-manager-nav');nav.setAttribute('aria-label','Leads Manager');}
  // This script loads after the legacy Dashboard patch and calendar wrappers.
  // Keep the existing delegated navigation and More actions, with original SVGs.
  function updateMobileNav(){
    const bar=document.getElementById('bottom-nav');if(!bar)return;
    if(!bar.dataset.nlmNavigation){
      bar.dataset.nlmNavigation='true';bar.setAttribute('aria-label','Main navigation');
      bar.innerHTML=[['dashboard','Today'],['leads','Leads'],['pipeline','Pipeline'],['calendar','Calendar'],['ai','Radar AI'],['more','More']].map(([view,label])=>`<button type="button" ${view==='more'?'onclick="openMoreSheet()"':`data-view="${view}"`} aria-label="${label}"><span class="bn-ico" aria-hidden="true">${typeof NAV_ICONS!=='undefined'?NAV_ICONS[view]||'':''}</span><span>${label}</span>${view==='leads'?'<span class="nlm-nav-count" hidden></span>':''}</button>`).join('');
    }
    for(const button of bar.querySelectorAll('[data-view]')){
      const active=document.getElementById('view-'+button.dataset.view)?.classList.contains('active');
      button.classList.toggle('active',!!active);
      if(active)button.setAttribute('aria-current','page');else button.removeAttribute('aria-current');
      if(['leads','pipeline','ai'].includes(button.dataset.view))button.style.display=typeof currentUserRole!=='undefined'&&currentUserRole==='technician'?'none':'';
    }
  }
  updateMobileNav();
  window.TK_NOVA_LEAD_MANAGER={render:drawManager,pendingLeads,markAlertRead,isRead:isAlertRead,setRead:setLeadRead,services,formAnswers,reset(){query=source=gradeFilter=salesperson=zone='';stage='open';sort='newest';detailId=null;previewId=null;previewBusiness=null;overdueOnly=false;},grade:automaticGrade,getConfig(){return JSON.parse(JSON.stringify(config));},setConfig(value){if(Array.isArray(value?.suburbs)){config={suburbs:value.suburbs.slice(),postcodes:(value.postcodes||[]).slice()};try{const all=JSON.parse(localStorage.getItem(STORE)||'{}');all[String(currentBusinessId||'default')]=config;localStorage.setItem(STORE,JSON.stringify(all));}catch{}}}};
  const baseAuth=handleAuthedSession;handleAuthedSession=async function(...args){const out=await baseAuth.apply(this,args);if(document.getElementById('view-leads')?.classList.contains('active'))drawManager();return out;};
  function bellIcon(){return '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M10 21h4"/></svg>';}
  function expose(){const count=pendingLeads().length;const headerCount=document.querySelector('.nlm-alert-count');if(headerCount)headerCount.textContent=String(count);const mobileCount=document.querySelector('.nlm-nav-count');if(mobileCount){mobileCount.textContent=String(count);mobileCount.hidden=count===0;}for(const row of document.querySelectorAll?.('[data-nlm-record]')||[]){const r=records.find(x=>String(x.id)===row.dataset.nlmRecord);if(!r)continue;const read=isAlertRead(r);row.classList.toggle('read',read);row.classList.toggle('unread',!read);const label=row.querySelector('.nlm-new');if(label){label.hidden=read;label.textContent=unreadLabel(r);}row.setAttribute?.('aria-label',`${r.name||'Unnamed lead'}. ${read?'Read':'Unread'}. Select lead`);}for(const id of ['cnt-leads','lead-alert-count']){const el=document.getElementById(id);if(el){el.textContent=String(count);el.hidden=count===0;}}const bell=document.getElementById('lead-alert-button');if(bell)bell.setAttribute('aria-label',`${count} new leads awaiting a response`);if(document.getElementById('lead-alert-overlay')?.classList.contains('open'))renderLeadAlerts();}
  // Expire badges while the app remains open; arrival and stage updates use render().
  window.setInterval?.(()=>{expose();const count=document.querySelector('.nlm-alert-count');if(count)count.textContent=String(pendingLeads().length);},60000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)expose();});
  const LeadManager={render(){drawManager();expose();}};
  // Keep the workspace available from the mobile secondary-navigation sheet.
  const oldMore=openMoreSheet;openMoreSheet=function(){oldMore();const item=document.querySelector('#more-body [data-sale-action="nav"][data-id="leads"]');if(item)item.textContent='Leads Manager';};
})();
