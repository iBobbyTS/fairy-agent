import type {ArtifactTarget} from './artifact-api.ts';

// An internal link addresses one artifact of this Fairy: #artifacts/<kind>/<id>, or, for an email draft,
// #artifacts/email_draft/<connector account>/<draft ID>.
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const libraryLink = new RegExp('^#artifacts/(document|file)/(' + uuid + ')$');
const draftLink = new RegExp('^#artifacts/email_draft/(' + uuid + ')/([A-Za-z0-9_-]{1,1366})$');
const address = /https?:\/\/[^\s<>"'`]+/g;
// The text after a pasted address belongs to the sentence, not to the address.
const closing = /[.,;:!?)\]}"'*>。，；：！？）】》」』]+$/;

// A mailbox draft ID is arbitrary text, so the link carries it as base64 for the address.
export function encodeDraftId(id: string) {
  return btoa(Array.from(new TextEncoder().encode(id), byte => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decodeDraftId(value: string) {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0)));
  } catch {
    return '';
  }
}

export function artifactHash(target: ArtifactTarget) {
  if (target.kind === 'email_draft') {
    return '#artifacts/email_draft/' + target.accountId + '/' + encodeDraftId(target.draftId);
  }
  return '#artifacts/' + target.kind + '/' + target.id;
}

// Where Chat opens one of its conversations at one of its messages, as its own links to a message are written. Only
// what has the shape Chat gives a conversation, a branch and a message opens one.
const chatId = new RegExp('^' + uuid + '$');
export function chatMessageHash(target: { threadId: string; branchId: string; messageId: number }) {
  return chatId.test(target.threadId) && chatId.test(target.branchId) && Number.isSafeInteger(target.messageId) && target.messageId >= 0
    ? '#chat/' + target.threadId + '/' + target.branchId + '/' + target.messageId : undefined;
}

// The page address without its query, so the link keeps working wherever the Portal is served from.
export function artifactHref(target: ArtifactTarget, page: string = location.href) {
  const url = new URL(page);
  url.search = '';
  url.hash = artifactHash(target);
  return url.href;
}

export function artifactLinkTarget(href: string, origin: string = location.origin): ArtifactTarget | undefined {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return;
  }
  // Another site's address is not a link of this Fairy, even when it has the same shape.
  if (url.origin !== origin) return;
  const library = libraryLink.exec(url.hash);
  if (library) return {kind: library[1] as 'document' | 'file', id: library[2]};
  const draft = draftLink.exec(url.hash);
  const draftId = draft ? decodeDraftId(draft[2]) : '';
  if (draft && draftId) return {kind: 'email_draft', accountId: draft[1], draftId};
}

export interface ArtifactLink {
  target: ArtifactTarget;
  start: number;
  end: number;
}

// Every internal link of a pasted text, in order.
export function artifactLinks(text: string, origin: string = location.origin): ArtifactLink[] {
  const links: ArtifactLink[] = [];
  for (const match of text.matchAll(address)) {
    const href = match[0].replace(closing, '');
    const target = artifactLinkTarget(href, origin);
    if (target) links.push({target, start: match.index!, end: match.index! + href.length});
  }
  return links;
}

// A pasted text without its internal links.
export function withoutArtifactLinks(text: string, links: readonly ArtifactLink[]) {
  let rest = '';
  let at = 0;
  for (const link of links) {
    rest += text.slice(at, link.start);
    at = link.end;
  }
  return rest + text.slice(at);
}

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // A page that is not a secure context has no clipboard API. Copying a selection still works there.
    const field = document.createElement('textarea');
    field.value = text;
    field.readOnly = true;
    field.style.cssText = 'position:fixed;opacity:0';
    document.body.append(field);
    field.select();
    const copied = document.execCommand('copy');
    field.remove();
    return copied;
  }
}
