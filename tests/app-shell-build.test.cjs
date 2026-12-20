const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {prepareAppShell}=require('../scripts/prepare-app-shell.js');
const original=fs.readFileSync(require('path').join(__dirname,'../index.html'),'utf8');
test('published shell keeps application code identical and ordered while making it cacheable',()=>{
 const emitted=new Map(),built=prepareAppShell(original,(name,code)=>emitted.set(name,code));assert.equal(emitted.size,1);
 const [name,code]=[...emitted][0];new vm.Script(code);assert.match(name,/assets\/generated\/app-core\.[a-f0-9]{16}\.js/);
 const source=[...original.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].find(m=>m[2].length>10000)[2];assert.equal(code,source);
 assert.ok(Buffer.byteLength(built.html)<Buffer.byteLength(original)*.25,'HTML is at least 75% smaller');
 const before=[...original.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map(m=>m[1]);const after=[...built.html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map(m=>m[1]).filter(x=>!x.startsWith('/assets/generated/'));assert.deepEqual(after,before);
 for(const script of built.html.matchAll(/<script\b([^>]*\bsrc=[^>]*)>/g))assert.match(script[1],/\b(defer|async)\b|type="module"/);
 assert.ok(built.html.indexOf('recoveryHash')<built.html.indexOf('src='),'password recovery stays immediate');
});
test('a changed core script gets a new cache URL and unchanged code reuses its URL',()=>{
 const a=prepareAppShell(original,()=>{}),b=prepareAppShell(original,()=>{}),c=prepareAppShell(original.replace('function switchView(v){','function switchView(v){\n/* revised */'),()=>{});
 assert.deepEqual(a.bundles,b.bundles);assert.notDeepEqual(a.bundles,c.bundles);
});
test('PDF and calendar libraries are optional, authentication stays available locally',()=>{
 assert.ok(!original.includes('<script src="https://cdnjs.cloudflare.com/ajax/libs/jspdf/'));
 assert.ok(!original.includes('<script src="https://cdn.jsdelivr.net/npm/fullcalendar@'));
 assert.match(original,/src="assets\/vendor\/supabase-2\.110\.6\.min\.js"/);
});
test('every changed local script and stylesheet gets a fresh service-worker cache key',()=>{
 const {versionLocalAssets}=require('../scripts/prepare-app-shell.js');
 const sample='<script src="conversations-bridge.js?v=old"></script><link rel="stylesheet" href="tokens.css?v=old"><script src="https://example.test/sdk.js"></script>';
 const files={'conversations-bridge.js':'old bridge','tokens.css':'old styles'};
 const old=versionLocalAssets(sample,name=>files[name]);files['conversations-bridge.js']='new lazy PDF support';
 const next=versionLocalAssets(sample,name=>files[name]);
 assert.notEqual(old,next);assert.match(next,/<script src="conversations-bridge\.js\?v=[a-f0-9]{16}"/);assert.match(next,/href="tokens\.css\?v=[a-f0-9]{16}"/);assert.ok(next.includes('https://example.test/sdk.js'));
});
