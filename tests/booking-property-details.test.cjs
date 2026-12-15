const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs');
const html=fs.readFileSync('booking.html','utf8');
test('booking form collects unit, storeys, rear lower level, access and detached buildings as customer-reported details',()=>{
  for(const id of ['c-unit','c-property-field','c-storeys','c-rear','c-detached'])assert.ok(html.includes(`id="${id}"`),id);
  assert.ok(html.includes('class="c-access" value="steep_driveway"'));
  assert.ok(/option value="split">Split level/.test(html),'split level is an explicit choice');
  assert.ok(/option value="unsure">Not sure/.test(html),'unsure is allowed, never defaulted');
  assert.ok(html.includes("reported_by:'customer'"),'details are tagged customer-reported');
  assert.ok(html.includes('propertyDetails:propertyDetailsPayload()'),'payload carries the details');
  assert.ok(html.includes("STOREY_SENSITIVE=new Set(['housewash','gutter','spider','windows','roof'])"),'questions only for height-priced services');
  assert.ok(html.includes("Please include the street number in the address"),'a street number is required');
});
test('clarification page is deployed with the other public pages',()=>{
  assert.ok(fs.existsSync('clarify.html'));
  assert.ok(fs.readFileSync('scripts/build-static.js','utf8').includes('"clarify.html"'));
  const page=fs.readFileSync('clarify.html','utf8');
  assert.ok(page.includes('name="robots" content="noindex"'));
  assert.ok(page.includes("/api/ai/clarify/"));
});
