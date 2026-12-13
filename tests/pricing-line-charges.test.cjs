// Per-service per-visit base charge and minimum (Settings → Pricing →
// "Per-visit base" / "Minimum"): base + qty × rate, floored at min, carried
// through pricing_config.lineCharges and the booking page's estimate.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');

const plain=o=>JSON.parse(JSON.stringify(o));
function pricing(){const c=vm.createContext({window:{}});vm.runInContext(fs.readFileSync('pricing-engine.js','utf8'),c);return c.window.TK_PRICING;}

test('a service with no charges configured prices exactly as before: qty × rate',()=>{
 const p=pricing();
 assert.deepEqual(plain(p.lineCharges('housewash')),{base:0,min:0});
 assert.equal(p.lineTotal({svc:'housewash',qty:60}),300);
 assert.equal(p.lineTotal({svc:'housewash',qty:60,storeys:2}),360);
 assert.equal(p.lineTotal({svc:'housewash',qty:0}),0);
});

test('base is added once per measured line and the minimum floors it',()=>{
 const p=pricing();
 p.applyLineChargeOverrides({housewash:{base:400,min:450},rooftreatment:{base:230,min:280}});
 assert.equal(p.lineTotal({svc:'housewash',qty:60}),400+60*5);
 assert.equal(p.lineTotal({svc:'housewash',qty:60,storeys:2}),400+60*5*1.2); // storey multiplier on the rate only
 assert.equal(p.lineTotal({svc:'housewash',qty:8}),450); // 400+40 lifted to the minimum
 assert.equal(p.lineTotal({svc:'rooftreatment',qty:100}),230+350);
 assert.equal(p.lineTotal({svc:'rooftreatment',qty:10}),280);
 assert.equal(p.lineTotal({svc:'driveway',qty:50}),200,'untouched services keep qty × rate');
});

test('charges never apply to unmeasured lines or operator fixed prices',()=>{
 const p=pricing();
 p.applyLineChargeOverrides({housewash:{base:400,min:450}});
 assert.equal(p.lineTotal({svc:'housewash',qty:0}),0);
 assert.equal(p.lineTotal({svc:'housewash',qty:''}),0);
 assert.equal(p.lineTotal({svc:'housewash',qty:60,fixedPrice:380}),380);
 assert.equal(p.quoteTotal([{svc:'housewash',qty:60}],{access:'hard'}),Math.round(700*1.15),'access multiplier applies to the whole line');
});

test('overrides ignore unknown services and invalid values, and 0 or blank clears a charge',()=>{
 const p=pricing();
 p.applyLineChargeOverrides({housewash:{base:'400',min:-5},mystery:{base:99},driveway:'nope',gutter:null});
 assert.deepEqual(plain(p.lineCharges('housewash')),{base:400,min:0});
 assert.deepEqual(plain(p.lineCharges('driveway')),{base:0,min:0});
 assert.deepEqual(plain(p.lineCharges('mystery')),{base:0,min:0});
 p.applyLineChargeOverrides({housewash:{base:0,min:''}});
 assert.deepEqual(plain(p.lineCharges('housewash')),{base:0,min:0});
 p.applyLineChargeOverrides(null); p.applyLineChargeOverrides('x'); // no throw
});

test('the Pricing tab saves lineCharges and restores them from pricing_config',()=>{
 const html=fs.readFileSync('index.html','utf8');
 const c=vm.createContext({window:{},console});
 for(const f of ['pricing-engine.js','cost-engine.js'])vm.runInContext(fs.readFileSync(f,'utf8'),c);
 vm.runInContext(`const TK_PRICING=window.TK_PRICING,TK_COST=window.TK_COST;const SERVICES=TK_PRICING.SERVICES,COST_INPUTS=TK_COST.COST_INPUTS;let salesSourceSpend={};`,c);
 function add(name){const a=html.indexOf('function '+name+'('),b=html.indexOf('\nfunction ',a+1);assert.ok(a>0,name);vm.runInContext(html.slice(a,b<0?html.length:b),c);}
 add('applyPricingConfig');
 vm.runInContext(`applyPricingConfig({rates:{housewash:8.5},lineCharges:{housewash:{base:400,min:450},rooftreatment:{base:230}}})`,c);
 assert.equal(c.window.TK_PRICING.lineTotal({svc:'housewash',qty:60}),400+60*8.5);
 assert.deepEqual(JSON.parse(JSON.stringify(c.window.TK_PRICING.lineCharges('rooftreatment'))),{base:230,min:0});
 // savePricingConfig snapshots every service's charges next to its rate.
 const save=html.slice(html.indexOf('async function savePricingConfig('),html.indexOf('\nfunction ',html.indexOf('async function savePricingConfig(')));
 assert.match(save,/lineCharges:Object\.fromEntries\(Object\.entries\(SERVICES\)\.map\(\(\[k,v\]\)=>\[k,\{base:Math\.max\(0,Number\(v\.base\)\|\|0\),min:Math\.max\(0,Number\(v\.min\)\|\|0\)\}\]\)\)/);
 // The tab exposes both fields for every service.
 const render=html.slice(html.indexOf('function renderPricing('),html.indexOf('function renderPricingStats('));
 assert.match(render,/setLineCharge\('\$\{k\}','base',this\.value\)/);
 assert.match(render,/setLineCharge\('\$\{k\}','min',this\.value\)/);
});

test('booking page prices mapped areas with the same base + size × rate shape',()=>{
 const html=fs.readFileSync('booking.html','utf8');
 const c=vm.createContext({window:{}});
 vm.runInContext(fs.readFileSync('pricing-engine.js','utf8'),c);
 vm.runInContext(`const TK_PRICING=window.TK_PRICING;const STOREY_TYPES=TK_PRICING.STOREY_TYPES;const SERVICES={housewash:{rate:TK_PRICING.SERVICES.housewash.rate}};`,c);
 for(const name of ['effectiveRate','areaPrice']){const a=html.indexOf('function '+name+'('),b=html.indexOf('\n}',a)+2;vm.runInContext(html.slice(a,b),c);}
 assert.equal(vm.runInContext(`areaPrice({svc:'housewash',size:60})`,c),300);
 c.window.TK_PRICING.applyLineChargeOverrides({housewash:{base:400,min:450}});
 assert.equal(vm.runInContext(`areaPrice({svc:'housewash',size:60,storeys:2})`,c),400+60*5*1.2);
 assert.equal(vm.runInContext(`areaPrice({svc:'housewash',size:5})`,c),450);
 assert.match(html,/'lineCharges'|biz\.lineCharges/);
 assert.match(fs.readFileSync('supabase/migrations/20261215090000_public_line_charges.sql','utf8'),/'lineCharges',pricing_config->'lineCharges'/);
});
