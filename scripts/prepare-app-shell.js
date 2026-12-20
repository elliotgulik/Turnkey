/* Keep the editable source page plain HTML; publish a small, cacheable shell. */
const {createHash}=require('node:crypto');
function prepareAppShell(html,emit){
 const bundles=[];
 html=html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi,(tag,attributes,code)=>{
  if(/\bsrc\s*=/.test(attributes)||code.length<10000)return tag;
  const version=createHash('sha256').update(code).digest('hex').slice(0,16);
  const name='assets/generated/app-core.'+version+'.js';emit(name,code);bundles.push(name);
  return '<script defer src="/'+name+'"></script>';
 });
 html=html.replace(/<script\b([^>]*\bsrc\s*=[^>]*)>/gi,(tag,attributes)=>/\b(?:defer|async)\b|\btype\s*=\s*["']module["']/i.test(attributes)?tag:'<script defer'+attributes+'>');
 return {html,bundles};
}
function versionLocalAssets(html,read){
 return html.replace(/<(?:script|link)\b[^>]*>/gi,tag=>tag.replace(/\b(src|href)="([^"]+)"/g,(attribute,key,url)=>{
  if(/^(?:https?:|data:|\/\/)/.test(url)||url.startsWith('/assets/generated/'))return attribute;
  const file=url.split('?')[0].replace(/^\//,'');if(!/\.(?:js|css)$/.test(file))return attribute;
  const content=read(file);if(content==null)return attribute;
  const version=createHash('sha256').update(content).digest('hex').slice(0,16);
  return key+'="'+url.split('?')[0]+'?v='+version+'"';
 }));
}
module.exports={prepareAppShell,versionLocalAssets};
