import { artifactLinkTarget as parse, artifactLinks as scan, pasteArtifactLinks, type ArtifactLinkTarget } from '@agent/ui/artifact-links.ts';
export { artifactKey, withoutArtifactLinks, type ArtifactLink, type ArtifactLinkTarget } from '@agent/ui/artifact-links.ts';

export function artifactLinkTarget(href: string, origin = location.origin) {
  return parse(href, origin);
}

export function artifactLinks(text: string, origin = location.origin) {
  return scan(text, origin);
}

// Chat limits linked artifacts separately from uploaded files.
export function pasteChatArtifacts(text: string, attached: readonly ArtifactLinkTarget[], origin = location.origin) {
  return pasteArtifactLinks(text, origin, attached, 8 - attached.length);
}
