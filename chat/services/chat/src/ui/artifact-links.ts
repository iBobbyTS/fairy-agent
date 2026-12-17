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

export function artifactLinkTarget(href: string, origin: string = location.origin): ArtifactLinkTarget | undefined {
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

function decodeDraftId(value: string) {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0)));
  } catch {
    return '';
  }
}

export interface ArtifactLink {
  target: ArtifactLinkTarget;
  start: number;
  end: number;
}

// Every internal link of a pasted text, in order.
export function artifactLinks(text: string, origin: string = location.origin): ArtifactLink[] {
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
