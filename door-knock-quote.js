/* Services-first quoting; no customer/job is created until Save is pressed. */
(function(root){
'use strict';
let active;
const fields=['name','phone','email','suburb','address','source','repeat','notes'];
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function open(options){
 if(active)return;
 const scope=options.scope(),key='turnkey:door-quote:'+(options.draftScope?.()||scope);
 let saved;try{saved=JSON.parse(sessionStorage.getItem(key)||'null')}catch{}
 if(saved&&(!Array.isArray(saved.lines)||saved.lines.some(l=>!l||typeof l.name!=='string'||typeof l.serviceId!=='string')))saved=null;
 const form=document.querySelector('#lead-overlay .modal-body');
 if(!form)throw Error('New lead form is unavailable.');
 const marker=document.createComment('New lead form');form.before(marker);
 const previousOverflow=document.body.style.overflow,previousFocus=document.activeElement;
 const el=document.createElement('section');el.className='qi-page dk-page';el.setAttribute('role','dialog');el.setAttribute('aria-modal','true');
 el.setAttribute('aria-labelledby','dk-title');
 const catalog=root.TK_PRICING.selectableServices();
 el.innerHTML=`<header class="qi-top"><div><button class="qi-back" data-dk-back>Back</button><h1 id="dk-title" tabindex="-1">Door knocking<small>Build a quote at the door</small></h1></div></header><div class="qi-body"><section class="qi-section"><div class="qi-heading"><h2>Services &amp; prices</h2><button class="qi-button" data-dk-reset>Start new</button></div><p class="qi-muted">Build the price first. Add their details below when they’re ready.</p><div data-dk-lines></div><div class="qi-add"><select data-dk-service aria-label="Service">${catalog.map(c=>`<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</select><button class="qi-button" data-dk-add>Add service</button></div><button class="qi-button" data-dk-custom>Add custom service</button><div class="qi-total"><span>Total <small data-dk-tax></small></span><strong data-dk-total>NZ$0.00</strong></div><button class="qi-button qi-primary qi-wide" data-dk-details>Happy with the quote? Add customer details ↓</button></section><section class="qi-section" data-dk-customer><h2>Customer details</h2><p class="qi-muted">Use an existing customer or enter a new one. Nothing is sent automatically.</p><div data-dk-form></div></section><section class="qi-section"><button class="qi-button qi-wide" data-dk-save>Save lead &amp; quote</button><button class="qi-button qi-primary qi-wide" data-dk-continue>Save &amp; continue to sending</button><p class="qi-muted">Continue opens this customer’s saved quote, ready for ServiceM8.</p></section><p data-dk-status role="status" aria-live="polite"></p></div>`;
 el.querySelector('[data-dk-form]').append(form);document.body.append(el);document.body.style.overflow='hidden';
 const restored=saved?.record&&typeof saved.record==='object'?saved.record:null;
 const s={el,options,key,scope,lines:saved?.lines||[],record:restored?options.create(Object.fromEntries(Object.entries(restored).filter(([key])=>key!=='id'))):null,busy:false};active=s;
 el.querySelector('[data-dk-tax]').textContent=options.gstRegistered===true?'incl. GST':options.gstRegistered===false?'no GST charged':'';
 const valid=()=>options.scope()===scope;
 const status=(text,error=false)=>{el.querySelector('[data-dk-status]').textContent=text;el.querySelector('[data-dk-status]').dataset.error=error};
 const input=name=>document.getElementById('l-'+name);
 if(saved){options.clearCustomer?.();if(saved.customerId)options.selectCustomer?.(saved.customerId);}
 if(saved?.fields)for(const name of fields)if(input(name))input(name).value=saved.fields[name]||'';
 input('source').value='Door knocking';
 const persist=()=>{if(!valid())return;try{sessionStorage.setItem(key,JSON.stringify({lines:s.lines,fields:Object.fromEntries(fields.map(f=>[f,input(f)?.value||''])),customerId:options.customerId()||saved?.customerId||null,record:s.record}))}catch{}};
 const cents=value=>Math.round(((Number(value)||0)+Number.EPSILON)*100);
 const total=()=>s.lines.reduce((n,l)=>n+cents(l.price),0)/100;
 function totals(){el.querySelector('[data-dk-total]').textContent='NZ$'+total().toFixed(2);persist()}
 function paint(){el.querySelector('[data-dk-lines]').innerHTML=s.lines.map((l,i)=>`<div class="qi-line dk-line"><label><span class="qi-sr">Service name</span><input data-line="${i}" data-field="name" value="${esc(l.name)}" placeholder="Service name"></label><label><span class="qi-sr">Service price in NZD</span><input type="number" inputmode="decimal" min="0" step="0.01" data-line="${i}" data-field="price" value="${esc(l.price)}" placeholder="0.00"></label><button class="qi-remove" data-remove="${i}" aria-label="Remove ${esc(l.name||'service')}">×</button></div>`).join('')||'<p class="qi-muted">Add a service to start your quote.</p>';totals()}
 function close(keep=true){if(s.busy&&valid())return;if(keep)persist();s.disabled?.forEach(([n,value])=>n.disabled=value);marker.replaceWith(form);el.remove();document.body.style.overflow=previousOverflow;active=null;root.removeEventListener('turnkey:business-ready',checkScope);root.removeEventListener('beforeunload',persist);form.removeEventListener('click',captureCustomer);if(valid()){if(keep)options.closed?.();if(previousFocus?.isConnected)previousFocus.focus({preventScroll:true});}else{for(const name of fields)if(input(name))input(name).value='';options.clearCustomer?.();}}
 function checkScope(){if(!valid())close(false)}
 async function save(continueQuote){
  if(s.busy||!valid())return;
  if(saved?.customerId&&!s.record?.customerId&&!options.customerId()){status('Choose the saved customer again, or choose Start new for a different customer.',true);return;}
  el.querySelectorAll('[aria-invalid]').forEach(n=>n.removeAttribute('aria-invalid'));
  const invalid=s.lines.findIndex(l=>!l.name.trim()||l.price===''||!Number.isFinite(Number(l.price))||Number(l.price)<0||!Number.isSafeInteger(cents(l.price)));
  if(!s.lines.length||invalid>=0||total()<=0||!Number.isSafeInteger(Math.round(total()*100))){status('Add a service name and valid price. The total must be above zero.',true);const field=invalid>=0?el.querySelector(`[data-line="${invalid}"][data-field="${s.lines[invalid].name.trim()?'price':'name'}"]`):el.querySelector('[data-dk-service]');field?.setAttribute('aria-invalid','true');field?.focus();return;}
  if(!input('name').value.trim()){status('Add the customer’s name below to save this quote.',true);input('name').setAttribute('aria-invalid','true');input('name').focus();return;}
  if(input('email').value&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input('email').value.trim())){status('Check the email address.',true);input('email').setAttribute('aria-invalid','true');input('email').focus();return;}
  if(s.record?.customerId&&options.customerId()&&s.record.customerId!==options.customerId()){status('This quote was already partly saved for another customer. Choose Start new for a different customer; the original quote is kept.',true);return;}
  const data=Object.fromEntries(fields.map(f=>[f,input(f).value.trim()]));data.jobNotes=data.notes;data.customerId=options.customerId()||s.record?.customerId||null;data.source='Door knocking';data.repeat=options.customerId()?'yes':'no';
  data.services=s.lines.map(l=>{const line={svc:l.serviceId,label:l.name.trim(),qty:1,unit:'item',pricingMode:'fixed',fixedPrice:cents(l.price)/100,unitPrice:cents(l.price)/100,priceSnapshot:cents(l.price)/100};return l.serviceId==='custom'?{...line,customCost:null}:root.TK_PRICING.lineFromSelection(l.serviceId,line)});
  if(data.services.some(line=>!line)){status('A saved service is no longer available. Remove it and choose a current service or add it as custom.',true);return;}
  data.total=total();data.requestedServices=s.lines.map(l=>l.name.trim());data.stage='quoting';
  s.busy=true;const disabled=[...el.querySelectorAll('button,input,select,textarea')].map(n=>[n,n.disabled]);s.disabled=disabled;disabled.forEach(([n])=>n.disabled=true);status('Saving customer and quote…');
  try{
   if(!s.record)s.record=options.create(data);else Object.assign(s.record,data);persist();
   await options.save(s.record);
   if(!valid())return;
   try{sessionStorage.removeItem(key)}catch{}s.busy=false;close(false);try{options.complete(s.record,continueQuote)}catch{root.toast?.('Quote saved. Reopen it from Leads Manager to continue.');}
  }catch(error){persist();status('Could not save: '+error.message+'. Your prices and details are kept.',true)}
  finally{s.busy=false;if(active===s){if(!valid())close(false);else disabled.forEach(([n,value])=>n.disabled=value)}}
 }
 el.addEventListener('input',e=>{const n=e.target;if(n.dataset.line!==undefined)s.lines[+n.dataset.line][n.dataset.field]=n.value;totals()});
 el.addEventListener('change',persist);
 form.addEventListener('click',captureCustomer);
 function captureCustomer(){queueMicrotask(()=>{if(active===s&&valid())persist()})}
 el.addEventListener('click',e=>{const b=e.target.closest('button');if(!b||s.busy||!valid())return;if(b.hasAttribute('data-dk-back'))close();if(b.hasAttribute('data-dk-reset')){if(!root.confirm('Start a new doorstep quote? This clears the prices and customer details on this screen. Saved customer records are kept.'))return;s.lines=[];s.record=null;saved=null;options.clearCustomer?.();for(const name of fields)input(name).value=name==='source'?'Door knocking':name==='repeat'?'no':'';paint();status('New quote ready.');}if(b.hasAttribute('data-dk-details')){el.querySelector('[data-dk-customer]').scrollIntoView({behavior:'smooth'});input('name').focus({preventScroll:true})}if(b.hasAttribute('data-dk-add')){const c=catalog.find(c=>c.id===el.querySelector('[data-dk-service]').value);if(c){s.lines.push({serviceId:c.id,name:c.name,price:''});paint();el.querySelector('[data-dk-lines] .dk-line:last-child [data-field=price]').focus()}}if(b.hasAttribute('data-dk-custom')){s.lines.push({serviceId:'custom',name:'',price:''});paint();el.querySelector('[data-dk-lines] .dk-line:last-child input').focus()}if(b.dataset.remove!==undefined){s.lines.splice(+b.dataset.remove,1);paint()}if(b.hasAttribute('data-dk-save'))void save(false);if(b.hasAttribute('data-dk-continue'))void save(true)});
 el.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();close()}if(e.key==='Tab'){const nodes=[...el.querySelectorAll('button,input,select,textarea,a[href]')].filter(n=>!n.disabled&&n.getClientRects().length);if(e.shiftKey&&document.activeElement===nodes[0]){e.preventDefault();nodes.at(-1)?.focus()}else if(!e.shiftKey&&document.activeElement===nodes.at(-1)){e.preventDefault();nodes[0]?.focus()}}});
 root.addEventListener('turnkey:business-ready',checkScope);root.addEventListener('beforeunload',persist);paint();el.querySelector('#dk-title').focus();
}
root.TK_DOOR_QUOTE={open};
})(window);
