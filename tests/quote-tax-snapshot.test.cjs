const{test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync(require('node:path').join(__dirname,'../index.html'),'utf8');
const start=html.indexOf('async function persistRecordToSupabase(r){'),code=html.slice(start,html.indexOf('/* ===== Supabase Storage:',start));
function fixture({gst,setting=true,accepted=false}={}){
 const r={name:'Customer',customerId:'customer',jobId:'job',quoteId:'quote',stage:accepted?'won':'quoting',total:450,services:[{svc:'housewash',qty:123,fixedPrice:450}],...(gst===undefined?{}:{gstRegistered:gst})},writes=[];
 const saved={...r,gstRegistered:gst};
 const scope={currentBusinessId:'A',businessSessionVersion:1,recordBusinesses:new WeakMap([[r,'A']]),COST_INPUTS:{gstRegistered:setting},structuredClone,isWon:x=>x.stage==='won',isLost:()=>false,sb:{from(table){let op='select',payload;const q={select(){return q},update(p){op='update';payload=p;return q},eq(){return q},neq(){return q},single(){return q},maybeSingle(){return q},then(resolve){if(op==='update')writes.push({table,payload});return Promise.resolve({data:table==='quotes'?{id:'quote',amount:450,status:accepted?'accepted':'draft',public_token:'public'}:table==='jobs'?{id:'job',customer_id:'customer',quote_id:'quote',status:accepted?'won':'quoting',details:saved}:null,error:null}).then(resolve)}};return q}}};
 vm.createContext(scope);vm.runInContext(code,scope);return{r,writes,save:()=>scope.persistRecordToSupabase(r)};
}
test('editable quotes snapshot the configured GST without changing prices',async()=>{for(const setting of [true,false]){const f=fixture({setting});await f.save();assert.equal(f.r.gstRegistered,setting);assert.equal(f.writes.find(w=>w.table==='jobs').payload.details.gstRegistered,setting);assert.equal(f.r.total,450);assert.equal(f.r.services[0].fixedPrice,450);}});
test('existing saved tax treatment is preserved when business settings differ',async()=>{const f=fixture({gst:false,setting:true});await f.save();assert.equal(f.r.gstRegistered,false);});
test('accepted historical quotes never get a guessed GST snapshot',async()=>{const f=fixture({accepted:true,setting:true});await f.save();assert.equal(f.r.gstRegistered,undefined);assert.equal(f.writes.filter(w=>w.table==='quotes').length,0);});
