import {stableUuid, uuid as validUuid} from './salesTransfer.js';
export function quoteJobDescription(snapshot, lines) {
  let notes=String(snapshot.details?.jobNotes||'').trim();
  // Old pasted handoff blocks duplicate contact and pricing fields. Keep ordinary site notes.
  if (/^(?:Name|Phone|Email|Services & prices)\s*:/im.test(notes)) {
    notes=notes.split(/\r?\n/).filter(line=>!/^\s*(?:Name|Phone|Email|Address|Property type|Urgency|Received|Total(?:\s*\([^)]*\))?|Services & prices(?:\s*\([^)]*\))?)\s*:/i.test(line)&&!/^\s*[-•]?.+:\s*(?:NZ\$|\$)\s*[\d,.]+\s*(?:INC GST|incl\.? GST)?\s*$/i.test(line)).join('\n').trim();
  }
  return [...new Set(lines.map(line=>String(line.name).trim()))].concat(notes||[]).join('\n');
}
export async function applyLeadBadges({request,listBadges,jobUuid,generation,source}) {
  const names=['TurnKey'];
  const value=String(source||'').trim().replace(/_/g,' ').replace(/\s+/g,' ');
  if(value&&!/^turnkey$/i.test(value)) names.push(('Lead source: '+value).slice(0,50));
  const catalog=await listBadges();
  if(!Array.isArray(catalog)) throw new Error('ServiceM8 badge list is unavailable. Retry the transfer.');
  const ids=[];
  for(const name of names){
    const match=catalog.find(b=>b.name?.toLowerCase()===name.toLowerCase()&&Number(b.active??1)!==0);
    let id=match?.uuid;
    if(!id){
      id=stableUuid('turnkey',generation,'lead-badge',name.toLowerCase());
      let badge;
      try{badge=(await request(`/badge/${id}.json`)).data;}catch(e){if(e.status!==404)throw e;}
      if(!badge){
        try{await request('/badge.json',{method:'POST',body:{uuid:id,name}});}
        catch(e){if(e.status!==409)throw e;badge=(await request(`/badge/${id}.json`)).data;}
      }
      if(badge&&(badge.name!==name||Number(badge.active??1)===0))throw new Error('The TurnKey lead badge is inactive or changed. Review badges in ServiceM8.');
    }
    if(!validUuid(id))throw new Error('ServiceM8 returned an invalid badge identifier.');
    ids.push(id);
  }
  const path=`/job/${jobUuid}.json`,job=(await request(path)).data;
  let previous=job.badges||[];
  if(typeof previous==='string'){try{previous=JSON.parse(previous);}catch{throw new Error('ServiceM8 job badges could not be read safely.');}}
  if(!Array.isArray(previous)||previous.some(id=>!validUuid(id)))throw new Error('ServiceM8 job badges could not be read safely.');
  const merged=[...new Set([...previous,...ids])];
  if(merged.length!==previous.length)await request(path,{method:'POST',body:{badges:JSON.stringify(merged)}});
}
