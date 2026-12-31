// An internal link addresses one artifact of the Fairy the user is signed in to: #artifacts/<kind>/<id>, or, for an
// email draft, #artifacts/email_draft/<connector account>/<draft ID>.
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const libraryLink = new RegExp('^#artifacts/(document|file)/(' + uuid + ')$');
const draftLink = new RegExp('^#artifacts/email_draft/(' + uuid + ')/([A-Za-z0-9_-]{1,1366})$');
const address = /https?:\/\/[^\s<>"'`]+/g;
// The text after a pasted address belongs to the sentence, not to the address.
const closing = /[.,;:!?)\]}"'*>。，；：！？）】》」』]+$/;

export type ArtifactLinkTarget =
  | { kind: 'document' | 'file'; id: string }
  | { kind: 'email_draft'; accountId: string; draftId: string };

export function artifactKey(target: ArtifactLinkTarget) {
  if (target.kind === 'email_draft') return 'email_draft:' + target.accountId + ':' + target.draftId;
  return target.kind + ':' + target.id;
}

// A connector draft key is the canonical base64url encoding of its ASCII provider ID.
export function encodeDraftId(id: string) {
  return btoa(Array.from(new TextEncoder().encode(id), byte => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decodeDraftId(value: string) {
  try {
    const id = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
    if (/^[\w+=/-]{1,1024}$/.test(id) && encodeDraftId(id) === value) return id;
  } catch {
    // Invalid base64url is not an attachment.
  }
}

export function artifactHash(target: ArtifactLinkTarget) {
  if (target.kind === 'email_draft') {
    return '#artifacts/email_draft/' + target.accountId + '/' + encodeDraftId(target.draftId);
  }
  return '#artifacts/' + target.kind + '/' + target.id;
}

export function artifactLinkTarget(href: string, origin: string): ArtifactLinkTarget | undefined {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return;
  }
  // Another site's address is not a link of this Fairy, even when it has the same shape.
  if (url.origin !== origin) return;
  const library = libraryLink.exec(url.hash);
  if (library) return { kind: library[1] as 'document' | 'file', id: library[2] };
  const draft = draftLink.exec(url.hash);
  const draftId = draft ? decodeDraftId(draft[2]) : '';
  if (draft && draftId) return { kind: 'email_draft', accountId: draft[1], draftId };
}

export interface ArtifactLink {
  target: ArtifactLinkTarget;
  start: number;
  end: number;
}

// Every internal link of a pasted text, in order.
export function artifactLinks(text: string, origin: string): ArtifactLink[] {
  const links: ArtifactLink[] = [];
  for (const match of text.matchAll(address)) {
    const href = match[0].replace(closing, '');
    const target = artifactLinkTarget(href, origin);
    if (target) links.push({ target, start: match.index!, end: match.index! + href.length });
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

// Already attached links are represented by their existing chip, without using another slot.
export function pasteArtifactLinks(text: string, origin: string, attached: readonly ArtifactLinkTarget[], slots: number) {
  const seen = new Set(attached.map(artifactKey));
  const consumed: ArtifactLink[] = [];
  const targets: ArtifactLinkTarget[] = [];
  let overflow = false;
  for (const link of artifactLinks(text, origin)) {
    const key = artifactKey(link.target);
    if (!seen.has(key)) {
      if (targets.length >= slots) {
        overflow = true;
        continue;
      }
      seen.add(key);
      targets.push(link.target);
    }
    consumed.push(link);
  }
  return {targets, rest: withoutArtifactLinks(text, consumed), overflow};
}
