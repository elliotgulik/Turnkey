const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
function engines(){const context={window:{}};for(const file of ['pricing-engine.js','cost-engine.js'])vm.runInNewContext(fs.readFileSync(require.resolve('../'+file),'utf8'),context);return context.window;}
test('new selection catalogue separates driveway, patio, window sides and solar while retaining historical pricing',()=>{
  const {TK_PRICING:p}=engines(),items=p.selectableServices();
  assert.equal(items.find(s=>s.id==='driveway').name,'Driveway Cleaning');
  assert.equal(items.find(s=>s.id==='patio').name,'Patio Cleaning');
  assert.equal(items.find(s=>s.id==='solar').svc,'custom');
  assert.equal(items.find(s=>s.id==='solar').price,null);
  assert.equal(items.some(s=>['windows','roof'].includes(s.id)),false);
  assert.ok(Math.abs(p.lineTotal({svc:'roof',qty:100,roofType:'metal'})-510)<1e-9);
  assert.equal(p.lineTotal({svc:'windows',qty:10}),40);
  assert.equal(p.lineLabel({svc:'roof'}),'Roof Wash');
  assert.equal(p.lineLabel({svc:'windows'}),'Window Cleaning');
  assert.equal(p.lineFromSelection('roof'),null);
  assert.equal(p.lineLabel({svc:'driveway',label:'Historical driveway / patio'}),'Historical driveway / patio');
});
test('separate windows persist shared pricing/cost identity and retain side-specific labels on every renderer',()=>{
  const {TK_PRICING:p,TK_COST:c}=engines();
  p.applyRateOverrides({windows:7.5});
  for(const side of ['exterior','interior']){
    const selected=p.selectableServices().find(s=>s.id==='windows_'+side);
    assert.equal(selected.price,7.5);
    const line=p.lineFromSelection(selected.id,{qty:10});
    assert.equal(line.svc,'windows');assert.equal(line.windowSide,side);
    assert.equal(p.selectionId(line),selected.id);
    assert.equal(p.lineTotal(line),75);
    assert.equal(c.lineCleanMin(line),30);
    assert.equal(p.lineLabel(line),selected.name);
    const saved=JSON.parse(JSON.stringify(line));delete saved.label;
    assert.equal(p.lineLabel(saved),selected.name);
    assert.equal(p.lineTotal({...saved,fixedPrice:123.45}),123.45);
  }
  const solar=p.lineFromSelection('solar',{qty:1,unitPrice:115,fixedPrice:115});
  assert.equal(solar.pricingMode,'fixed');assert.equal(solar.customCost,null);
  assert.equal(p.selectionId(solar),'solar');assert.equal(p.lineTotal(solar),115);
});
