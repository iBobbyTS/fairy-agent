export type ArtifactDirective = { id: string; open: boolean };

const directiveLine = /^\s*([A-Za-z][\w-]*)\s*:\s*(.*?)\s*$/;
const fenceStart = /^ {0,3}(`{3,}|~{3,})/;

/** Reads the `key: value` body of an `artifact` fenced block. */
export function parseArtifactDirective(text: string): ArtifactDirective | undefined {
  let id = '';
  let open = false;
  for (const line of text.split(/\r?\n/)) {
    const match = directiveLine.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    if (key === 'id' && match[2]) id = match[2];
    else if (key === 'open') open = match[2] === 'true';
  }
  return id ? { id, open } : undefined;
}

/**
 * Tells a finished fence from a streaming one. Markdown parsers end an
 * unterminated fence at the end of the source, so the raw block itself is the
 * only signal: it closes only when its last line repeats the opening marker.
 */
export function closedFence(raw: string): boolean {
  const marker = fenceStart.exec(raw)?.[1];
  if (!marker) return false;
  const end = raw.replace(/\n$/, '').split('\n').at(-1)?.trim() ?? '';
  return end.length >= marker.length && end === marker[0].repeat(end.length);
}
