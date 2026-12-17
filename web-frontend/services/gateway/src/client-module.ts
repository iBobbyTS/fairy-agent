// A Desktop plugin may be requested individually or as part of a versioned combo.
export function hasClientModule(path: string, search: string, id: string){
  if(path==='/plugins/'+id+'/client.js')return true;
  if(path!=='/plugins/'||!search.startsWith('??'))return false;
  const entries=search.slice(2).split('&',1)[0].split(',');
  return entries.includes(id+'/client.js')||entries.includes(encodeURIComponent(id)+'/client.js');
}

export function adaptClientModule(source: string, id: string, edits: readonly (readonly [string, string])[]){
  const tag='window.__ModuleLoader__.load({id:`'+id+'`,';
  const start=source.indexOf(tag);
  if(start<0||source.indexOf(tag,start+tag.length)!==-1)return source;
  const next=source.indexOf('window.__ModuleLoader__.load(',start+tag.length);
  const end=next<0?source.length:next;
  const original=source.slice(start,end);
  // Apply all seams together or leave the original module untouched on build drift.
  if(!edits.every(([before])=>original.includes(before)&&original.indexOf(before)===original.lastIndexOf(before)))return source;
  let patched=original;
  for(const [before,after] of edits)patched=patched.replace(before,()=>after);
  return source.slice(0,start)+patched+source.slice(end);
}
