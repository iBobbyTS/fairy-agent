import {hasClientModule,adaptClientModule} from './client-module.ts';

const workspaceModule='@deepseek-ai/dsh-client-ui-workspace';
const restore='async restoreSelection(workspaces,sessions){';
// DSH calls this after both lists are ready, before restoring its last view.
// Use its own navigation service; missing or archived sessions restore normally.
const linkedSession=String.raw`const linked=new URLSearchParams(location.search).get('dshSession');if(linked&&/^[A-Za-z0-9_-]{1,200}$/.test(linked)&&Object.hasOwn(sessions.byId,linked)&&!workspaces.archivedSessionIds.includes(linked)){this.openSession(linked);return}`;

export function completionUrl(deviceId: string, sessionId: string){
  const device='/#code/'+deviceId;
  return typeof sessionId==='string'&&/^[A-Za-z0-9_-]{1,200}$/.test(sessionId)?device+'/'+sessionId:device;
}
export const isSessionBundle=(path: string, search: string)=>hasClientModule(path,search,workspaceModule);
export const adaptSessionBundle=(source: string)=>adaptClientModule(source,workspaceModule,[[restore+'const saved=',restore+linkedSession+'const saved=']]);
