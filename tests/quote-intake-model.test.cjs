const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const M = require('../quote-intake-model.js');
test('quote SMS uses exact requested wording, staff first name, company and selected edited totals',()=>{
  const lines=[{name:'House wash',price:100},{name:'Driveway Cleaning',price:390},{name:'Skip',price:999,selected:false}];
  const expected="Hey Ken,\n\nIt's Luca from Nova Exterior. Just getting in-touch about getting your place cleaned up.\n\nHere's what we're looking at:\nHouse wash: $100\nDriveway Cleaning: $390\nTotal: $490 INC GST\n\nWe'd love to get your place looking fresh for summer!\nHow does that sound? Happy to find a day that works for you.\n\nCheers,\nLuca";
  assert.equal(M.formatMessage({name:'Ken Zhen'},lines,{operator:'Luca Smith',company:'Nova Exterior'}),expected);
  assert.equal(M.formatMessage({name:'Ken',quoteIntake:{attemptedCall:true}},lines,{operator:'Amy Jones',company:'Fresh Co'}),expected.replaceAll('Luca','Amy').replace('Nova Exterior','Fresh Co').replace('Just getting in-touch','Just tried giving you a quick call'));
});
test('unanswered-call marker is the exact final line after reminder or custom details, never added to answered-contact stats',()=>{
  const r={name:'Ken',quoteIntake:{attemptedCall:true}},before=JSON.stringify(r);
  assert.match(M.formatDetails(r,[{name:'Deck',price:100}],{reminder:'Follow up later'}),/Follow up later\nDID NOT ANSWER PHONE$/);
  assert.equal(M.formatDetails(r,[],{template:'{{name}}'}),'Ken\nDID NOT ANSWER PHONE');
  assert.equal(M.formatDetails(r,[],{template:'{{name}}',attemptedCall:false}),'Ken');
  assert.equal(JSON.stringify(r),before);assert.equal(r.firstResponseAt,undefined);
});
test('selectable pricing catalogue matches patio independently and scoped windows without retired suggestions',()=>{
  const context={window:{}};vm.runInNewContext(fs.readFileSync(require.resolve('../pricing-engine.js'),'utf8'),context);
  const c=context.window.TK_PRICING.selectableServices();
  const matches=M.matchServices({requestedServices:['Patio cleaning','Exterior windows','Solar panels']},c);
  assert.deepEqual(matches.map(m=>m.serviceId),['patio','windows_exterior','solar']);
  assert.ok(matches.every(m=>!m.review));
});
const question = 'list_cleaning_services_below_(house,_roof,_windows_[outside_or_inside?],_driveway,_patio,_deck,_fence,_solar_panels';
const catalog = [
  {id:'housewash',name:'House wash'},
  {id:'roof',name:'Roof cleaning / treatment'},
  {id:'outside',name:'Outside windows'},
  {id:'inside',name:'Inside windows'},
  {id:'driveway',name:'Driveway'},
  {id:'deck',name:'Deck cleaning'},
  {id:'fence',name:'Fence cleaning'},
  {id:'gutter',name:'Gutter cleaning'},
];
const record = answer => ({formAnswers:[{label:'Select Services',answer}]});
const ids = (r, c = catalog) => M.matchServices(r,c).map(row => row.serviceId);

test('Wix original rows preserve exact labels, whitespace, punctuation, underscores, multiline and raw values', () => {
  const formAnswers = Object.freeze([
    Object.freeze({label:' Select Services ',answer:'  House_clean, outside_windows\n\n10:30 & <b>please</b>  '}),
    Object.freeze({label:'Consent',answer:false}),
    Object.freeze({label:'Zero',answer:0}),
  ]);
  const input = Object.freeze({formAnswers,notes:'services: A stale duplicate'});
  assert.deepEqual(M.originalAnswers(input),formAnswers);
  assert.equal(M.originalAnswers(input)[0].answer,formAnswers[0].answer);
  assert.notEqual(M.originalAnswers(input)[0],formAnswers[0]);
});

test('raw Meta field arrays and maps retain full question keys and each original array answer', () => {
  const values = ['  houes wash, outside_windows  ','Roof\nwith moss'];
  assert.deepEqual(M.originalAnswers({field_data:[{name:question,values}]}),values.map(answer => ({label:question,answer})));
  assert.deepEqual(M.originalAnswers({formAnswers:{[question]:values}}),values.map(answer => ({label:question,answer})));
});

test('legacy Meta notes preserve question text and answer continuation instead of presentation rewriting', () => {
  const answer = 'House, outside_windows\nPlease come at 10:30\n\nhttps://example.test/photo';
  assert.deepEqual(M.originalAnswers({notes:`${question}: ${answer}\nurgency: exploring_prices · Submitted via online quote tool`}),[
    {label:question,answer}, {label:'urgency',answer:'exploring_prices'}
  ]);
  assert.deepEqual(M.originalAnswers({notes:'Moss removal on roof please · Submitted via online quote tool'}),[
    {label:'Notes',answer:'Moss removal on roof please'}
  ]);
});

test('only actual answers match; question lists and metadata never select their examples', () => {
  assert.deepEqual(ids({notes:`${question}: House wash`}),['housewash']);
  assert.deepEqual(ids({field_data:[{name:question,values:['deck']}]}),['deck']);
  assert.deepEqual(ids({formAnswers:[{label:'Would you like a roof wash, house wash or driveway clean?',answer:'Call me'}]}),[]);
  assert.deepEqual(ids({notes:`${question}:\nurgency: soon`,services:[{name:'Roof cleaning'}],salesNotes:'house wash',name:'Roof Cleaning',address:'12 Roof Road'}),[]);
});

test('compact spellings, ordinary service aliases and conservative one-edit typos match catalog IDs', () => {
  const r = record('housewash, roof treatment, outside_windows, driveway, deck, fence, gutters');
  assert.deepEqual(ids(r),['housewash','roof','outside','driveway','deck','fence','gutter']);
  for (const answer of ['houes wash','hosue wash','housewsh']) {
    const matches = M.matchServices(record(answer),catalog);
    assert.equal(matches.length,1,answer); assert.equal(matches[0].serviceId,'housewash');
    assert.equal(matches[0].review,true); assert.ok(matches[0].confidence < .85);
    assert.equal(matches[0].matchedText,answer);
  }
  assert.deepEqual(ids(record('Completely unrelated request')),[]);
  assert.deepEqual(ids(record('Softwash special'),[{id:'special',name:'Premium service',aliases:['Softwash special']}]),['special']);
});

test('negated services and negated lists are excluded, positive clauses survive', () => {
  for (const answer of ['No roof or gutters','Do not wash the roof','Roof not needed','Roof already cleaned',"Don't clean the driveway",'Without windows','Exclude deck and fence']) {
    assert.deepEqual(ids(record(answer)),[],answer);
  }
  assert.deepEqual(ids(record('House wash, no roof or gutters')),['housewash']);
  assert.deepEqual(ids(record('No roof but house wash')),['housewash']);
  assert.deepEqual(ids(record('House wash and no roof')),['housewash']);
  assert.deepEqual(ids(record('No roof, please clean the deck')),['deck']);
  assert.deepEqual(ids({formAnswers:[{label:'Services',answer:'House wash, no roof'}],requestedServices:['Roof cleaning']}),['housewash']);
});

test('Outside requires review for generic service questions and never implies outside windows', () => {
  for (const r of [record('Outside'),{notes:`${question}: Outside`},{requestedServices:[{name:'Outside',service_id:'outside'}]}]) {
    const matches = M.matchServices(r,catalog);
    assert.equal(matches.length,1); assert.equal(matches[0].serviceId,null);
    assert.equal(matches[0].review,true); assert.equal(matches[0].matchedText,'Outside');
  }
  assert.deepEqual(ids({formAnswers:[{label:'Select Window Cleaning Type',answer:'Outside'}]}),['outside']);
  assert.deepEqual(ids({formAnswers:[{label:'Window Cleaning Type',answer:'Inside'}]}),['inside']);
  assert.deepEqual(ids({formAnswers:[{label:'Window Cleaning Type',answer:'Both'}]}),['outside','inside']);
  assert.deepEqual(ids(record('windows exteriorinterior')),['outside','inside']);
  assert.deepEqual(ids(record('windows inside and outside')),['outside','inside']);
  assert.deepEqual(ids(record('outside deck')),['deck']);
});

test('unqualified windows and roof variants remain review suggestions, with uncertainty flagged', () => {
  assert.ok(M.matchServices(record('windows'),catalog).every(row => row.review));
  const roofCatalog = [{id:'clean',name:'Roof cleaning'},{id:'treat',name:'Roof treatment'}];
  assert.ok(M.matchServices(record('Roof'),roofCatalog).every(row => row.review));
  assert.deepEqual(ids(record('Roof treatment'),roofCatalog),['treat']);
  assert.deepEqual(ids(record('Roof clean'),roofCatalog),['clean']);
  assert.deepEqual(ids(record('House wash and roof treatment'),[catalog[0],...roofCatalog]),['housewash','treat']);
  assert.equal(M.matchServices(record('Maybe clean the deck'),catalog)[0].review,true);
});

test('requestedServices and parsed legacy job notes work without trusting saved inferred IDs', () => {
  assert.deepEqual(ids({requestedServices:['House wash',{name:'Deck',service_id:'roof'}]}),['housewash','deck']);
  assert.deepEqual(ids({jobNotes:`${question}: Driveway\nurgency: roof`}),['driveway']);
  assert.deepEqual(ids({formAnswers:[{label:'Message',answer:'Please call after 5'}],notes:'services: Gutter cleaning'}),['gutter']);
});

test('default copy matches the supplied final format exactly and totals edited selected prices', () => {
  const r = {name:'Ken',phone:'+642102847031',email:'ken-zhen@hotmail.com',address:'16 Jennifer Place',
    requestSubmittedAt:'2026-11-14T06:33:00Z',createdAt:'2026-11-20T01:00:00Z',
    formAnswers:[{label:'Property type',answer:'Residential'},{label:'Urgency',answer:'Exploring prices'},{label:'Select Services',answer:'DO NOT COPY ORIGINALS'}]};
  const lines = [{name:'House wash',price:450},{name:'Roof cleaning / treatment',price:300},
    {name:'Outside windows',price:200},{name:'Driveway',price:'430.00'},{name:'Not selected',price:999,selected:false}];
  const before = JSON.stringify({r,lines});
  assert.equal(M.formatDetails(r,lines,{reminder:'Set reminder for Jan 3rd to follow up'}),
    'Name: Ken\nPhone: +642102847031\nEmail: ken-zhen@hotmail.com\nAddress: 16 Jennifer Place\nProperty type: Residential\nUrgency: Exploring prices\nReceived: 14 nov 2026, 7:33 pm\n\nServices & prices (incl. GST):\n- House wash: $450.00\n- Roof cleaning / treatment: $300.00\n- Outside windows: $200.00\n- Driveway: $430.00\nTotal (incl. GST): $1,380.00\nSet reminder for Jan 3rd to follow up');
  assert.equal(JSON.stringify({r,lines}),before);
  assert.doesNotMatch(M.formatDetails(r,lines),/reminder|DO NOT COPY ORIGINALS/);
});

test('NZ receipt date respects standard time, daylight saving and date rollover', () => {
  for (const [submittedAt,expected] of [
    ['2026-06-14T08:33:00Z','14 jun 2026, 8:33 pm'],
    ['2026-11-14T12:33:00Z','15 nov 2026, 1:33 am']
  ]) assert.equal(M.formatDetails({submittedAt},[],{template:'{{received}}'}),expected);
  assert.equal(M.formatDetails({submittedAt:'invalid'},[],{template:'{{received}}'}),'');
});

test('allowlisted templates substitute values once as plaintext and reject arbitrary fields', () => {
  assert.equal(M.formatDetails({name:'{{total}} <b>Ken</b>',notes:`${question}: House wash`},[{name:'Edited',total:12.5}],
    {template:'{{name}}\n{{items}}\n{{total}}\n{{reminder}}',reminder:'Call when ready'}),
    '{{total}} <b>Ken</b>\n- Edited: $12.50\n$12.50\nCall when ready');
  for (const template of ['{{constructor}}','{{__proto__}}','{{requests}}','{{notes}}']) assert.throws(()=>M.formatDetails({},[],{template}),/Unknown template field/);
  assert.throws(()=>M.formatDetails({},[],{template:()=>''}),/plain text/);
});

test('edited totals sum in cents, preserve free lines and never use catalog or record totals', () => {
  const result = M.formatDetails({total:1000},[{name:'A',price:.1},{name:'B',price:.2},{name:'Free',price:0},
    {name:'Qty',unitPrice:2.5,qty:2},{name:'Skip invalid',price:NaN,selected:false}],{template:'{{items}}\n{{total}}'});
  assert.equal(result,'- A: $0.10\n- B: $0.20\n- Free: $0.00\n- Qty: $5.00\n$5.30');
  for (const price of [undefined,null,'',NaN,Infinity,-1,{}]) assert.throws(()=>M.formatDetails({},[{name:'A',price}]),/edited price/);
});

test('model is pure with frozen inputs and loads standalone in browser and CommonJS', () => {
  const r = Object.freeze({formAnswers:Object.freeze([Object.freeze({label:'Services',answer:'House wash'})])});
  const c = Object.freeze(catalog.map(s=>Object.freeze({...s})));
  assert.deepEqual(ids(r,c),['housewash']);
  const context = {window:{}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../quote-intake-model.js'),'utf8'),context);
  assert.deepEqual(Object.keys(context.window.TK_QUOTE_INTAKE),['originalAnswers','enquiry','matchServices','formatDetails','formatMessage']);
  assert.equal(context.window.TK_QUOTE_INTAKE.originalAnswers(r)[0].answer,'House wash');
  assert.deepEqual(M.originalAnswers(null),[]);
  assert.deepEqual(M.matchServices(null,c),[]);
});

test('real pricing catalog generic keywords never invent roof washing from house washing',()=>{
 const context={window:{}};vm.runInNewContext(fs.readFileSync('pricing-engine.js','utf8'),context);
 const real=Object.entries(context.window.TK_PRICING.SERVICES).map(([id,s])=>({id,name:s.label,aliases:s.kw}));
 const matches=M.matchServices({formAnswers:[{label:'Services',answer:'Hous wash, roof treatment and outside windos.'}]},real);
 assert.ok(matches.some(m=>m.serviceId==='housewash'));
 assert.ok(matches.some(m=>m.serviceId==='rooftreatment'));
 assert.equal(matches.some(m=>m.serviceId==='roof'),false);
});
test('enquiry summary recovers Meta answers and humanizes urgency without changing raw input',()=>{
 const r={formAnswers:[{label:'residential_or_commercial',answer:'residential'},{label:'urgency',answer:'just_exploring_prices_for_now'}]};
 assert.deepEqual(M.enquiry(r),{propertyType:'Residential',urgency:'Just exploring prices for now'});
 assert.equal(M.originalAnswers(r)[1].answer,'just_exploring_prices_for_now');
 assert.match(M.formatDetails(r,[]),/Urgency: Just exploring prices for now/);
});
test('partial structured answers do not hide property and urgency in legacy notes',()=>{
 const r={propertyType:'Not provided',formAnswers:[{label:'Select Services',answer:'House Clean'}],notes:'residential_or_commercial: commercial\nurgency: within_the_next_2_weeks'};
 assert.deepEqual(M.enquiry(r),{propertyType:'Commercial',urgency:'Within the next 2 weeks'});
 assert.equal(M.enquiry({...r,urgency:'as_soon_as_possible'}).urgency,'As soon as possible');
 assert.deepEqual(M.enquiry({}),{propertyType:'',urgency:''});
});
