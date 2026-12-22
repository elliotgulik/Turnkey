const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path')
const { chromium }=require('playwright')
const root=path.resolve(__dirname,'..')
const source=name=>fs.readFileSync(path.join(root,name),'utf8')
const fixture=()=>{
 window.TK_READY_BUSINESS={id:'business-one',version:1};window.TK_CURRENT_SESSION={user:{id:'owner-one'}}
 window.calls=[];window.simulatedDelay=150;window.offline=false;window.mutationSuccess=false;window.toast=()=>{}
 const automations={global:{emergency_stop:false,shadow_mode:true},automations:[{key:'quote_generation',label:'Quote generation',enabled:true,mode:'draft',lastExecution:null,executions30d:1,successRate:100,autonomous_unlocked:false}]}
 const overview={current:{quotesGenerated:2,quotesApproved:1,quotesAccepted:1,jobsBooked:1,revenueBookedExGst:400},change:{},attention:{pendingApprovals:1,failures:0}}
 const approval={id:'one',kind:'email_draft',title:'Reply draft',status:'pending',created_at:'2026-12-15T09:00:00Z',payload:{to:'client@example.test',subject:'Your quote',bodyText:'Original draft'}}
 window.TK_SALES_PLATFORM={request:async(path,options={})=>{
  calls.push({path,method:options.method||'GET',at:performance.now()})
  await new Promise(r=>setTimeout(r,simulatedDelay))
  if(offline)throw Error('Connection lost')
  if(options.method){if(mutationSuccess)return {ok:true};throw Error('Simulated rejected write')}
  if(path==='/api/ai/automations')return structuredClone(automations)
  if(path.startsWith('/api/ai/overview'))return structuredClone(overview)
  if(path.startsWith('/api/ai/approvals'))return {items:path.includes('status=pending')?[structuredClone(approval)]:[]}
  if(path.startsWith('/api/ai/journeys'))return {items:[]}
  if(path.startsWith('/api/ai/activity'))return {items:[]}
  throw Error('Unexpected request: '+path)
 }}
}
async function mount(page){
 await page.setContent('<html><head></head><body style="margin:0;padding:16px"><div id="view-ai" class="active"></div></body></html>')
 await page.addStyleTag({content:source('tokens.css')+source('ai-dashboard.css')})
 await page.evaluate(fixture)
 await page.addScriptTag({content:source('radar-view-cache.js')})
 await page.addScriptTag({content:source('ai-dashboard.js')})
 await page.evaluate(()=>TK_AI_DASHBOARD.open('overview'))
}
test('phone quote reviews fit narrow screens and keep prices and actions usable',async()=>{
 const browser=await chromium.launch({headless:true})
 try{
  const page=await browser.newPage({viewport:{width:320,height:740}})
  await mount(page)
  await page.evaluate(()=>{
   const original=TK_SALES_PLATFORM.request
   TK_SALES_PLATFORM.request=(path,options={})=>path.startsWith('/api/ai/approvals')&&!options.method?Promise.resolve({items:[{
    id:'mobile-quote',kind:'quote',status:'pending',title:'House wash and exterior windows for a long customer name',
    created_at:'2026-12-16T01:00:00Z',payload:{to:'long.customer.address@example.test',address:'106 Example Street, An Extra Long Auckland Suburb, Auckland',
     quote:{totalInclGst:1580,lines:[{service:'house_wash',quantity:125,unit:'m',status:'estimated',priceInclGst:1200},{service:'windows',quantity:48,unit:'panes',priceInclGst:380}]}}
   }]}):original(path,options)
  })
  await page.getByRole('tab',{name:'Approvals',exact:true}).click()
  await page.locator('.ai-price').first().waitFor()
  for(const width of [320,390,430]){
   await page.setViewportSize({width,height:844})
   const layout=await page.evaluate(()=>({
    fits:document.documentElement.scrollWidth<=innerWidth,
    controls:[...document.querySelectorAll('.ai-price,.ai-approval>.ai-row-controls .btn')].map(el=>{
     const r=el.getBoundingClientRect();return {height:r.height,left:r.left,right:r.right,font:parseFloat(getComputedStyle(el).fontSize)}
    })
   }))
   assert.equal(layout.fits,true,`quote fits ${width}px phone`)
   for(const control of layout.controls){
    assert.ok(control.height>=44,'touch targets are at least 44px high')
    assert.ok(control.left>=0&&control.right<=width,'price and action fit the screen')
   }
   assert.ok(layout.controls.slice(0,2).every(c=>c.font>=16),'editing does not trigger iOS input zoom')
  }
  await page.locator('.ai-price').first().fill('1000')
  assert.match(await page.locator('[data-total]').innerText(),/1,380\.00/,'editing still recalculates the quote total')
  assert.equal(await page.getByRole('button',{name:'Send via ServiceM8',exact:true}).isEnabled(),true)
 }finally{await browser.close()}
})
test('Radar reuses panels, preserves edits, isolates account state and loads independent reads together',async()=>{
 const browser=await chromium.launch({headless:true})
 try{
  const page=await browser.newPage({viewport:{width:1280,height:900}})
  await mount(page)
  let calls=await page.evaluate(()=>calls)
  assert.equal(calls.length,2,'overview and settings are requested once each')
  assert.ok(Math.abs(calls[0].at-calls[1].at)<100,'settings no longer delay overview request')
  await page.getByRole('tab',{name:'Approvals',exact:true}).click()
  await page.getByRole('textbox',{name:'Message',exact:true}).fill('My unsaved changes')
  const before=await page.evaluate(()=>calls.length)
  await page.getByRole('tab',{name:'Overview',exact:true}).click()
  await page.getByRole('tab',{name:'Approvals',exact:true}).click()
  assert.equal(await page.getByRole('textbox',{name:'Message',exact:true}).inputValue(),'My unsaved changes')
  assert.equal(await page.evaluate(()=>calls.length),before,'returning tabs issue no network reads while fresh')
  page.once('dialog',dialog=>dialog.dismiss())
  await page.getByRole('combobox',{name:'Show',exact:true}).selectOption('executed')
  assert.equal(await page.getByRole('combobox',{name:'Show',exact:true}).inputValue(),'pending','cancelled filter change restores its label')
  assert.equal(await page.getByRole('textbox',{name:'Message',exact:true}).inputValue(),'My unsaved changes')

  await page.getByRole('button',{name:'Approve and send',exact:true}).click()
  await page.getByRole('button',{name:'Approve and send',exact:true}).waitFor({state:'visible'})
  await page.waitForFunction(()=>document.querySelector('[data-d="approve"]').disabled===false)
  assert.equal(await page.getByRole('textbox',{name:'Message',exact:true}).inputValue(),'My unsaved changes','failed writes retain edits')
  // A successful write started elsewhere must not clear this draft.
  await page.getByRole('tab',{name:'Overview',exact:true}).click()
  await page.evaluate(()=>mutationSuccess=true)
  await page.getByRole('checkbox').check({force:true})
  await page.getByRole('checkbox').uncheck()
  await page.getByRole('tab',{name:'Approvals',exact:true}).click()
  await page.getByRole('textbox',{name:'Message',exact:true}).fill('Keep this during the other tab save')
  await page.waitForTimeout(200)
  assert.equal(await page.getByRole('textbox',{name:'Message',exact:true}).inputValue(),'Keep this during the other tab save')
  await page.evaluate(()=>mutationSuccess=false)
  await page.evaluate(()=>{document.querySelector('.ai-more').open=true});await page.getByRole('tab',{name:'Quote check',exact:true}).click()
  await page.getByRole('spinbutton',{name:'Quantity',exact:true}).fill('87')
  await page.evaluate(()=>{document.querySelector('.ai-more').open=true});await page.getByRole('tab',{name:'Enquiries',exact:true}).click()
  await page.evaluate(()=>{document.querySelector('.ai-more').open=true});await page.getByRole('tab',{name:'Quote check',exact:true}).click()
  assert.equal(await page.getByRole('spinbutton',{name:'Quantity',exact:true}).inputValue(),'87')
  // A delayed view may finish after navigation, but cannot replace the active tab.
  await page.locator('#ai-more-label').click()
  await page.getByRole('tab',{name:'Activity',exact:true}).click()
  await page.evaluate(()=>{document.querySelector('.ai-more').open=true});await page.getByRole('tab',{name:'Quote check',exact:true}).click()
  await page.waitForTimeout(200)
  assert.equal(await page.getByRole('tabpanel').getAttribute('aria-labelledby'),'ai-tab-quote')
  await page.setViewportSize({width:390,height:844})
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'no phone horizontal overflow')
  await page.evaluate(()=>{TK_READY_BUSINESS={id:'business-two',version:2};TK_CURRENT_SESSION={user:{id:'owner-two'}};TK_AI_DASHBOARD.reset()})
  assert.equal(await page.locator('#view-ai').textContent(),'','sign-out/reset clears rendered private data')
  await page.evaluate(()=>{offline=true;return TK_AI_DASHBOARD.open('overview')})
  assert.equal(await page.getByRole('button',{name:'Try again',exact:true}).count(),1)
  await page.evaluate(()=>offline=false)
  await page.getByRole('button',{name:'Try again',exact:true}).click()
  await page.getByRole('button',{name:'Review approvals',exact:true}).waitFor()
 }finally{await browser.close()}
})

test('activity shows job context, safely expands messages and keeps filters working',async()=>{
 const browser=await chromium.launch({headless:true})
 try{
  const page=await browser.newPage({viewport:{width:390,height:844}})
  await mount(page)
  await page.evaluate(()=>{
   const original=TK_SALES_PLATFORM.request
   window.confirm=()=>{throw Error('Activity filters must not prompt to discard drafts')}
   TK_SALES_PLATFORM.request=(path,options={})=>{
    if(!path.startsWith('/api/ai/activity/feed'))return original(path,options)
    calls.push({path,method:'GET'})
    return Promise.resolve({total:1,counts:{email:1},sources:{text:'unavailable'},items:[{
     id:'sample-email',at:'2026-12-20T22:00:00Z',type:'email',direction:'inbound',actor:'<img src=x onerror=alert(1)>',
     title:'Customer asked about a booking',text:'A longer customer message. '.repeat(10),source:'servicem8',
     job:{uuid:'sample-job',number:'42',customer:'Sample customer',address:'12 Example Road, Auckland'}
    }]})
   }
  })
  await page.getByRole('tab',{name:'Activity',exact:true}).click()
  await page.getByRole('heading',{name:'Customer asked about a booking',exact:true}).waitFor()
  assert.equal(await page.locator('.ai-feed-row img').count(),0,'actor text cannot inject markup')
  assert.match(await page.locator('.ai-feed-customer').innerText(),/Sample customer.*Job #42/)
  assert.match(await page.getByRole('link',{name:'Open ServiceM8 job 42'}).getAttribute('href'),/OpenJob\/sample-job$/)
  assert.equal(await page.locator('.ai-feed-message').getAttribute('open'),null)
  await page.getByText('Read message',{exact:true}).click()
  assert.equal(await page.locator('.ai-feed-message .ai-feed-text').isVisible(),true)
  await page.getByRole('button',{name:'Bookings 0',exact:true}).click()
  await page.getByRole('button',{name:'Bookings 0',exact:true}).getAttribute('aria-pressed').then(v=>assert.equal(v,'true'))
  assert.ok(await page.evaluate(()=>calls.some(c=>c.path.includes('type=booking'))))
  await page.getByRole('searchbox',{name:'Search activity'}).fill('Sample customer')
  await page.getByRole('button',{name:'Search',exact:true}).click()
  await page.getByRole('status').filter({hasText:'activity record'}).waitFor()
  assert.ok(await page.evaluate(()=>calls.some(c=>c.path.includes('q=Sample+customer'))))
  for(const width of [320,390,1280]){
   await page.setViewportSize({width,height:844})
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,`activity fits ${width}px`)
  }
 }finally{await browser.close()}
})

test('Ask Radar is the first tab; Enquiries and Quote check sit under More; chat sends one message per tap',async()=>{
 const browser=await chromium.launch({headless:true})
 try{
  const page=await browser.newPage({viewport:{width:390,height:800}})
  await page.setContent('<html><head></head><body style="margin:0;padding:16px"><div id="view-ai" class="active"></div></body></html>')
  await page.addStyleTag({content:source('tokens.css')+source('ai-dashboard.css')+source('radar-chat.css')})
  await page.evaluate(fixture)
  await page.evaluate(()=>{
   window.posted=[]
   const original=TK_SALES_PLATFORM.request
   TK_SALES_PLATFORM.request=(path,options={})=>{
    if(path==='/api/ai/chat/status')return Promise.resolve({model:true,sendsNow:false,held:'email replies are in Draft mode in Radar settings'})
    if(path==='/api/ai/chat/conversations')return Promise.resolve({conversations:[]})
    if(path==='/api/ai/chat/messages'){const b=JSON.parse(options.body);posted.push(b);return Promise.resolve({conversationId:'c1',message:{id:'m1',role:'user',text:b.text,created_at:new Date().toISOString()},task:{id:'t1',status:'queued'}})}
    if(path.startsWith('/api/ai/chat/conversations/c1'))return Promise.resolve({conversation:{id:'c1',title:'Check bookings'},messages:[{id:'m1',role:'user',text:"Check tomorrow's bookings",created_at:'2026-12-21T00:00:00Z'},{id:'m2',role:'assistant',text:'Two jobs **tomorrow**.<script>x</script>',receipts:[],created_at:'2026-12-21T00:00:05Z'}],tasks:[{id:'t1',message_id:'m1',status:'completed'}]})
    return original(path,options)
   }
  })
  await page.addScriptTag({content:source('radar-view-cache.js')})
  await page.addScriptTag({content:source('radar-chat.js')})
  await page.addScriptTag({content:source('ai-dashboard.js')})
  await page.evaluate(()=>TK_AI_DASHBOARD.render())
  const tabs=await page.locator('.ai-tabs > [data-ai-tab]').evaluateAll(b=>b.map(x=>x.dataset.aiTab))
  assert.deepEqual(tabs,['chat','overview','approvals','activity','automations'])
  const more=await page.locator('.ai-more-menu [data-ai-tab]').evaluateAll(b=>b.map(x=>x.dataset.aiTab))
  assert.ok(more.includes('journeys')&&more.includes('quote'))
  await page.getByText('Draft mode',{exact:false}).waitFor()
  await page.getByRole('button',{name:'Check bookings'}).click()
  await page.getByRole('button',{name:'Send',exact:true}).click()
  await page.getByText('Two jobs').waitFor()
  assert.equal(await page.evaluate(()=>posted.length),1)
  assert.equal(await page.locator('.rc-bot strong').innerText(),'tomorrow')
  assert.equal(await page.locator('.rc-bot script').count(),0,'assistant text is escaped')
  assert.match(await page.locator('.rc-state').first().innerText(),/Completed/)
  const width=await page.evaluate(()=>document.documentElement.scrollWidth)
  assert.ok(width<=390,'no sideways scrolling at 390px')
  await page.waitForTimeout(100)
  const send=await page.locator('#rc-send').boundingBox()
  assert.ok(send.y+send.height<=800,'the message box and Send stay on screen on a phone')
 }finally{await browser.close()}
})

test('Automations lists Radar, Claude and ServiceM8 automations; a Claude switch is saved as a request and shown as waiting',async()=>{
 const browser=await chromium.launch({headless:true})
 try{
  const page=await browser.newPage({viewport:{width:1280,height:900}})
  await page.setContent('<html><head></head><body style="margin:0;padding:16px"><div id="view-ai" class="active"></div></body></html>')
  await page.addStyleTag({content:source('tokens.css')+source('ai-dashboard.css')+source('radar-chat.css')+source('radar-automations.css')})
  await page.evaluate(fixture)
  await page.evaluate(()=>{
   window.sent=[]
   const tasks=[
    {source:'claude_cloud',id:'trig_1',name:'Nightly email recap <img src=x onerror=window.hacked=1>',schedule:'CRON_TZ=Pacific/Auckland 0 18 * * *',enabled:true,status:'Active',last_run_at:'2026-12-21T05:00:00Z',last_result:'Succeeded',next_run_at:'2026-12-22T05:00:00Z',prompt:'Summarise today\'s emails for the owners.',editable:true,desired:{},pending:false,synced_at:'2026-12-22T01:00:00Z'},
    {source:'claude_cloud',id:'trig_2',name:'Commercial cold outreach',schedule:'CRON_TZ=Pacific/Auckland 37 9 * * 1-5',enabled:false,status:'Paused',prompt:'Send the outreach sequence to the next fifty contacts.',editable:true,desired:{},pending:false,synced_at:'2026-12-22T01:00:00Z'},
    {source:'servicem8',id:'booking-reminder',name:'Booking reminder text',description:'Texts the customer 20 hours before a booking.',enabled:true,editable:false,desired:{},pending:false,synced_at:'2026-12-22T01:00:00Z'},
   ]
   const radar=[['quote_generation','AI Quote Generation'],['quote_followups','Quote Follow-ups']].map(([key,label])=>({key,label,enabled:true,mode:'autonomous',autonomous_unlocked:true,lastExecution:'2026-12-22T00:00:00Z',executions30d:12,errors30d:0,rules:{}}))
   const original=TK_SALES_PLATFORM.request
   TK_SALES_PLATFORM.request=(path,options={})=>{
    if(path==='/api/ai/automations'&&!options.method)return Promise.resolve({global:{emergency_stop:false},automations:radar})
    if(path==='/api/ai/quote-followups/settings'&&!options.method)return Promise.resolve({enabled:true,steps:[{step:1,days:1,enabled:true,subject:'Your Quote',body:'Hi {{first_name}}'}]})
    if(path==='/api/ai/automations/external')return Promise.resolve({tables:true,items:tasks})
    if(options.method==='PUT'){const b=JSON.parse(options.body);sent.push({path,b});
     const t=tasks.find(x=>path.endsWith('/'+x.source+'/'+x.id));if(t){t.desired=b.cancel?{}:{...t.desired,...b};t.pending=Object.keys(t.desired).length>0;return Promise.resolve({ok:true,pending:t.pending,desired:t.desired})}
     const a=radar.find(x=>path.endsWith('/'+x.key));if(a)Object.assign(a,b);return Promise.resolve({ok:true})}
    return original(path,options)
   }
  })
  await page.addScriptTag({content:source('radar-view-cache.js')})
  await page.addScriptTag({content:source('radar-chat.js')})
  await page.addScriptTag({content:source('radar-automations.js')})
  await page.addScriptTag({content:source('ai-dashboard.js')})
  await page.evaluate(()=>TK_AI_DASHBOARD.render())
  await page.getByRole('tab',{name:'Automations'}).click()
  await page.getByText('Commercial cold outreach').waitFor()
  assert.equal(await page.evaluate(()=>window.hacked),undefined,'task names are escaped')
  assert.match(await page.locator('.ra-summary').innerText(),/4 of 5 on/)
  assert.match(await page.locator('[data-ra-ext="claude_cloud|trig_1"]').innerText(),/6pm, every day/)
  assert.match(await page.locator('[data-ra-ext="claude_cloud|trig_2"]').innerText(),/9:37am, weekdays/)
  assert.equal(await page.locator('[data-ra-ext="servicem8|booking-reminder"] input').count(),0,'ServiceM8 rows have no switch')
  // Switching a Claude task records a request and says it is waiting; undo withdraws it.
  await page.locator('[data-ra-ext="claude_cloud|trig_2"] [data-ra-act=toggle]').check()
  await page.getByText('Waiting for Claude: switch on').waitFor()
  assert.deepEqual(await page.evaluate(()=>sent[0]),{path:'/api/ai/automations/external/claude_cloud/trig_2',b:{enabled:true}})
  await page.locator('[data-ra-ext="claude_cloud|trig_2"] [data-ra-act=undo]').click()
  await page.getByText('Waiting for Claude').waitFor({state:'detached'})
  // Editing instructions sends only what changed.
  await page.locator('[data-ra-ext="claude_cloud|trig_1"] [data-ra-act=edit]').click()
  await page.locator('.ra-dialog textarea[name=prompt]').fill('Summarise today\'s emails in five lines.')
  await page.locator('.ra-dialog button[value=save]').click()
  await page.getByText('Waiting for Claude: new instructions').waitFor()
  assert.deepEqual(await page.evaluate(()=>sent[sent.length-1].b),{prompt:'Summarise today\'s emails in five lines.'})
  // A Radar switch saves straight away.
  await page.locator('[data-ra-radar="quote_generation"] [data-ra-act=toggle]').uncheck()
  await page.locator('[data-ra-radar="quote_generation"] .ai-switch span').filter({hasText:'Off'}).waitFor()
  assert.deepEqual(await page.evaluate(()=>sent[sent.length-1]),{path:'/api/ai/automations/quote_generation',b:{enabled:false}})
  await page.locator('[data-ra-radar="quote_followups"] [data-ra-act=messages]').click()
  await page.locator('.ra-dialog textarea[name=body1]').waitFor()
  await page.locator('.ra-dialog button[value=cancel]').click()
  if(process.env.RA_SHOTS)await page.screenshot({path:process.env.RA_SHOTS+'/automations-1280.png',fullPage:true})
  for(const width of [320,390,1280]){
   await page.setViewportSize({width,height:844})
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,`automations fits ${width}px`)
   if(process.env.RA_SHOTS&&width===390)await page.screenshot({path:process.env.RA_SHOTS+'/automations-390.png',fullPage:true})
  }
 }finally{await browser.close()}
})
