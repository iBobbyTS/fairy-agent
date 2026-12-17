// The Desktop app owns its UI bundles. Adapt only the two known modules on the
// Access-protected device proxy; never modify the installed app or its APIs.
import {hasClientModule,adaptClientModule} from './client-module.ts';

const openModule = '@deepseek-ai/dsh-client-ui-open-in-app';
const cardsModule = '@deepseek-ai/dsh-client-ui-deliverables';
export const isFileMenuBundle=(path: string, search: string)=>[openModule,cardsModule].some(id=>hasClientModule(path,search,id));

// In Safari and standalone iOS web apps, do not assume that a synthetic
// download after an asynchronous iframe read has reached the browser. Put
// the ready file in the top-level shell and hand it off on an explicit tap.
// Keep browser code as source text: Wrangler can insert Worker-only helpers
// into functions, so Function#toString is not safe across this boundary.
const phoneSaveSource = String.raw`function createPhoneSave() {
  let dismissPrevious;
  return (bytes, name, chinese) => {
    let surface = window;
    try { if (window.top?.document.body) surface = window.top; } catch { /* cross-origin embed */ }
    const doc = surface.document;
    const types = {md:'text/markdown',txt:'text/plain',csv:'text/csv',pdf:'application/pdf',png:'image/png',
      jpg:'image/jpeg',jpeg:'image/jpeg',json:'application/json',zip:'application/zip',
      docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation'};
    const suffix = name.split('.').pop().toLowerCase();
    const file = new surface.File([bytes], name, {type:Object.hasOwn(types, suffix) ? types[suffix] : 'application/octet-stream'});
    const nav = surface.navigator;
    const shareData = {files:[file]};
    const canShare = typeof nav.share === 'function' && typeof nav.canShare === 'function' && nav.canShare(shareData);
    dismissPrevious?.();
    const sheet = doc.createElement('dialog');
    sheet.setAttribute('aria-label', chinese ? '文件已准备好' : 'File ready');
    sheet.style.cssText = 'color-scheme:light dark;width:min(360px,calc(100% - 32px));padding:20px;border:1px solid var(--agent-border-strong, ButtonBorder);border-radius:16px;background:var(--agent-raised, Canvas);color:var(--agent-text, CanvasText);font:16px system-ui;overflow-wrap:anywhere';
    const title = doc.createElement('strong');
    title.textContent = name;
    const status = doc.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = canShare
      ? (chinese ? '文件已就绪。请点下方按钮，再在系统菜单中选「存储到文件」。' : 'File ready. Open the share sheet and choose Save to Files.')
      : (chinese ? '系统分享不可用，请点下方的手动下载。' : 'System sharing is unavailable. Try the manual download.');
    const actions = doc.createElement('div');
    actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;align-items:center';
    const controlStyle = 'display:inline-block;padding:10px 12px;border:1px solid var(--agent-border-strong, ButtonBorder);border-radius:8px;background:var(--agent-subtle, ButtonFace);color:var(--agent-text, ButtonText);font:inherit;text-decoration:none';
    const link = doc.createElement('a');
    link.style.cssText = controlStyle;
    link.download = name;
    link.textContent = chinese ? '手动下载' : 'Download manually';
    const url = surface.URL.createObjectURL(new surface.Blob([file], {type:'application/octet-stream'}));
    link.href = url;
    const dismiss = () => {
      if (dismissPrevious !== dismiss) return;
      dismissPrevious = undefined;
      window.removeEventListener('pagehide', dismiss);
      sheet.remove();
      surface.URL.revokeObjectURL(url);
    };
    dismissPrevious = dismiss;
    sheet.addEventListener('close', dismiss);
    window.addEventListener('pagehide', dismiss, {once:true});
    if (canShare) {
      const share = doc.createElement('button');
      share.type = 'button';
      share.style.cssText = controlStyle;
      share.textContent = chinese ? '存储到「文件」或分享' : 'Save to Files or share';
      share.addEventListener('click', async () => {
        share.disabled = true;
        try {
          // No await before share(): this call needs the current tap.
          await nav.share(shareData);
          dismiss();
        } catch (error) {
          if (error?.name !== 'AbortError') status.textContent = chinese
            ? '未能打开系统分享，请试试手动下载。' : 'Could not share this file. Try the manual download.';
        } finally { share.disabled = false; }
      });
      actions.append(share);
    }
    const cancel = doc.createElement('button');
    cancel.type = 'button';
    cancel.style.cssText = controlStyle;
    cancel.textContent = chinese ? '关闭' : 'Close';
    cancel.addEventListener('click', dismiss);
    actions.append(link, cancel);
    sheet.append(title, status, actions);
    doc.body.append(sheet);
    try { sheet.showModal(); } catch (error) { dismiss(); throw error; }
  };
}`;

// Inserted into the shared opener's factory. Use the same authorized byte
// reader as DSH's existing file context menu, not a new host-path endpoint.
const downloadSource = String.raw`function createDownload(ctx, saveOnPhone) {
  return async (sessionId, path) => {
    if (!sessionId || !path) return;
    const chinese = /^zh(?:-|$)/i.test(document.documentElement.lang || navigator.language);
    try {
      const result = await ctx.remote.workspaceFiles.readBytes(sessionId, path, {}, AbortSignal.timeout(60_000));
      if (!result.ok || !result.value.eof) throw new Error('Incomplete file read');
      const bytes = new Uint8Array(result.value.data);
      const name = path.split('/').pop().split(String.fromCharCode(92)).pop() || 'download';
      const nav = window.navigator;
      if (nav && (/iPhone|iPad|iPod/i.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1))) {
        try { saveOnPhone(bytes, name, chinese); } catch {
          ctx.contextMenus.notify(chinese ? '文件已读到，但无法打开保存界面' : 'File read, but the save dialog could not open', false);
        }
        return;
      }
      const blob = new Blob([bytes], {type:'application/octet-stream'});
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = name;
        document.body.append(anchor);
        try { anchor.click(); } finally { anchor.remove(); }
      } finally {
        // WebKit may consume the URL after the click handler returns.
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      ctx.contextMenus.notify(chinese ? '已请求下载' : 'Download requested', true);
    } catch {
      ctx.contextMenus.notify(chinese ? '无法下载：文件不可用或超过读取上限' : 'Download failed: file unavailable or too large', false);
    }
  };
}`;

const openerEdits: [string, string][] = [
  ['const pathInjected=()=>({hooks:', 'const downloadFile=(' + downloadSource + ')(ctx,(' + phoneSaveSource + ')());const pathInjected=()=>({downloadFile,hooks:'],
  ['const routeInjected=()=>({report:', 'const routeInjected=()=>({downloadFile,report:'],
  ['kind:`file`,applications:apps,defaultId:', 'kind:`file`,download:props.sessionId&&props.absolutePath?()=>props.downloadFile(props.sessionId,props.absolutePath):undefined,applications:apps,defaultId:'],
  ['kind:`file`,applications:association.apps,defaultId:', 'kind:`file`,download:props.downloadPath&&props.sessionId?()=>props.downloadFile(props.sessionId,props.downloadPath):undefined,applications:association.apps,defaultId:'],
  ['const hasMenu=props.loading===true', 'const hasMenu=props.download!==undefined||props.loading===true'],
  ['items:[...applications.map(app=>', 'items:[...(props.download?[{id:"dsh-cf-download",icon:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconDownloadOutlineRegular,{}),label:/^zh(?:-|$)/i.test(document.documentElement.lang||navigator.language)?"下载到此设备":"Download to this device"}]:[]),...applications.map(app=>'],
  ['onSelect:id=>{run(id===`reveal`', 'onSelect:id=>{if(id==="dsh-cf-download"){setMenuOpen(false);void props.download?.();return}run(id===`reveal`'],
];
const cardsEdits: [string, string][] = [
  ['renderSlot(`deliverables.file.actions`,{actionUrl:', 'renderSlot(`deliverables.file.actions`,{downloadPath:file.path,actionUrl:'],
  ['renderSlot(`deliverables.review.file.actions`,{actionUrl:', 'renderSlot(`deliverables.review.file.actions`,{downloadPath:file.path,actionUrl:'],
];

export function adaptFileMenuBundle(source: string) {
  return adaptClientModule(adaptClientModule(source,openModule,openerEdits),cardsModule,cardsEdits);
}
