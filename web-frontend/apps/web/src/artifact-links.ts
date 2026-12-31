import type {ArtifactTarget} from './artifact-api.ts';
import {artifactHash, artifactLinkTarget as parse, artifactLinks as scan} from '@agent/ui/artifact-links.ts';
export {artifactHash, encodeDraftId, pasteArtifactLinks, withoutArtifactLinks, type ArtifactLink} from '@agent/ui/artifact-links.ts';

// Where Chat opens one of its conversations at one of its messages, as its own links to a message are written. Only
// what has the shape Chat gives a conversation, a branch and a message opens one.
const chatId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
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
  return parse(href, origin);
}

export function artifactLinks(text: string, origin = location.origin) {
  return scan(text, origin);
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
