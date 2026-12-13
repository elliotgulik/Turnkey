// First-open evidence is server timed and stored separately from commercial quotes.
export function installLeadEngagement(app,{db,requireBusiness}){
 const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
 const read=async query=>{const {data,error}=await query;if(error)throw error;return data};
 const wrap=fn=>async(req,res)=>{try{await fn(req,res)}catch(error){console.error('[Lead engagement]',error.code||error.name);res.status(error.status||503).json({error:error.publicMessage||'Could not save lead opening. Your quote is unaffected.'})}};
 const fail=(message,status)=>Object.assign(new Error(message),{status,publicMessage:message});
 const member=async req=>{const user=await read(db.from('users').select('id,name,role').eq('business_id',req.businessId).eq('id',req.userId).maybeSingle());if(!user||!['owner','manager'].includes(user.role))throw fail('Lead access is required.',403);return user};
 app.post('/api/lead-engagement/open',requireBusiness,wrap(async(req,res)=>{
  const user=await member(req),jobId=req.body?.jobId;
  if(!uuid(jobId))throw fail('Save this opportunity before recording its opening.',400);
  const job=await read(db.from('jobs').select('id').eq('business_id',req.businessId).eq('id',jobId).maybeSingle());
  if(!job)throw fail('Opportunity not found.',404);
  const rows=await read(db.from('lead_open_events').upsert({business_id:req.businessId,job_id:jobId,user_id:req.userId,employee_name:user.name||'Team member'},{onConflict:'business_id,job_id,user_id',ignoreDuplicates:true}).select('job_id,user_id,employee_name,opened_at'));
  const event=rows?.[0]||await read(db.from('lead_open_events').select('job_id,user_id,employee_name,opened_at').eq('business_id',req.businessId).eq('job_id',jobId).eq('user_id',req.userId).single());
  res.json({event});
 }));
 app.get('/api/lead-engagement',requireBusiness,wrap(async(req,res)=>{
  await member(req);const offset=Number(req.query?.offset||0);
  if(!Number.isSafeInteger(offset)||offset<0)throw fail('Invalid page.',400);
  const rows=await read(db.from('lead_open_events').select('job_id,user_id,employee_name,opened_at').eq('business_id',req.businessId).order('opened_at',{ascending:true}).range(offset,offset+499));
  res.json({events:rows||[],nextOffset:rows?.length===500?offset+500:null});
 }));
}
