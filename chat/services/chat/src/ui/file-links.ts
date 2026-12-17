export function chatFileUrl(apiBase: string, value: string): string | undefined {
  const base = new URL(apiBase + '/', location.href);
  let url: URL;
  try { url = new URL(value, location.href); } catch { return; }
  if (url.origin !== location.origin || !url.pathname.startsWith(base.pathname)) return;
  const relative = url.pathname.slice(base.pathname.length);
  const id = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
  if (!new RegExp('^(?:(?:files|collections/' + id + '/sources)/' + id + '|resource-revisions/' + id + '/content)$').test(relative)) return;
  const page = /^#page=[1-9]\d{0,4}$/.test(url.hash) ? url.hash : '';
  return url.pathname + (page || url.search === '?preview' ? '?preview' : '') + page;
}

export function chatFileText(apiBase: string, text: string) {
  const parts: { text: string; url?: string }[] = [];
  let offset = 0;
  for (const match of text.matchAll(/(?:https?:\/\/[^\s/]+)?\/[\w/-]+\/(?:files\/[a-f0-9-]{36}|collections\/[a-f0-9-]{36}\/sources\/[a-f0-9-]{36}|resource-revisions\/[a-f0-9-]{36}\/content)(?:\?preview)?(?:#page=[1-9]\d{0,4})?(?![\w/-])/g)) {
    const url = chatFileUrl(apiBase, match[0]);
    if (!url) continue;
    parts.push({ text: text.slice(offset, match.index) }, { text: match[0], url });
    offset = match.index + match[0].length;
  }
  parts.push({ text: text.slice(offset) });
  return parts;
}
