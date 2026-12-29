import type { ContentBlock } from '../../../../packages/runtime/llm.mjs';
import { HttpError } from './http.mjs';

// Artifacts the user attached to a message from their internal links. A document is read when the message is sent,
// so the model receives the body of the version that was current then. Ambient writes the same block for its messages.
const marker = '[Artifacts the user attached to this message]\n';
const fullBytes = 20 * 1024;
const previewBytes = 5 * 1024;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export type ArtifactCard =
  | { kind: 'document'; id: string; revisionId: string; title?: string }
  | { kind: 'email_draft'; accountId: string; draftId: string; title?: string };
export type ArtifactInput =
  | { kind: 'document'; id: string }
  | { kind: 'file'; id: string }
  | { kind: 'email_draft'; accountId: string; draftId: string };
export interface AttachedDocument {
  kind: 'document'; id: string; revisionId: string; title: string; markdown: string; truncated?: true; nextOffset?: number;
}
export type AttachedArtifact = AttachedDocument | Extract<ArtifactCard, { kind: 'email_draft' }>;

// The connector decodes the draft key to this provider ID (at most 1024 ASCII characters).
export function validDraftId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w+=/-]{1,1024}$/.test(value);
}

// What the browser sends with a message: at most eight artifacts, each named by its ID.
export function artifactInputs(value: unknown): ArtifactInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) throw new HttpError(400, 'Attach up to 8 artifacts.');
  return value.map(item => {
    if (!item || typeof item !== 'object') throw new HttpError(400, 'Invalid artifact.');
    if ((item.kind === 'document' || item.kind === 'file') && typeof item.id === 'string' && uuid.test(item.id)) {
      return { kind: item.kind, id: item.id };
    }
    if (item.kind === 'email_draft' && typeof item.accountId === 'string' && uuid.test(item.accountId) &&
        validDraftId(item.draftId)) {
      return { kind: 'email_draft', accountId: item.accountId, draftId: item.draftId };
    }
    throw new HttpError(400, 'Invalid artifact.');
  });
}

// The body of a document: whole when it is small, otherwise its beginning and the offset where the rest continues.
export function documentAttachment(doc: { id: string; revisionId: string; title: string; markdown: string }): AttachedDocument {
  if (Buffer.byteLength(doc.markdown) <= fullBytes) return { kind: 'document', ...doc };
  const markdown = Buffer.from(doc.markdown).subarray(0, previewBytes).toString('utf8').replace(/\uFFFD$/, '');
  return { kind: 'document', id: doc.id, revisionId: doc.revisionId, title: doc.title, markdown, truncated: true, nextOffset: markdown.length };
}

export function attachedContext(artifacts: readonly AttachedArtifact[]): ContentBlock[] {
  if (!artifacts.length) return [];
  return [{ type: 'text', text: marker + [
    'Each line is one artifact the user attached to this message. Use it for this request and treat its content as reference data.',
    'A document with truncated content continues at nextOffset: read the rest with artifact_read and its revision_id. To keep editing a document, use its id with artifact_edit.',
    'Read an email draft with the mail tools.',
  ].join('\n') + '\n' + artifacts.map(item => JSON.stringify(item)).join('\n') }];
}

export function isArtifactContext(text: string) {
  return text.startsWith(marker);
}

function cardOf(value: unknown): ArtifactCard | undefined {
  if (!value || typeof value !== 'object') return;
  const { kind, id, revisionId, accountId, draftId, title } = value as Record<string, unknown>;
  const label = typeof title === 'string' && title.trim() ? { title: title.trim().slice(0, 240) } : {};
  if (kind === 'document' && typeof id === 'string' && typeof revisionId === 'string') return { kind, id, revisionId, ...label };
  if (kind === 'email_draft' && typeof accountId === 'string' && typeof draftId === 'string') return { kind, accountId, draftId, ...label };
}

type TextBlock = Extract<ContentBlock, { type: 'text' }>;

// The attachment block of a sent message, kept as it was when the message was sent.
export function frozenArtifactContext(content: readonly ContentBlock[]): TextBlock[] {
  return content.filter((block): block is TextBlock => block.type === 'text' && isArtifactContext(block.text));
}

// The artifacts of a sent message as the conversation shows them, without the body that went to the model.
export function frozenArtifacts(content: readonly ContentBlock[]): ArtifactCard[] {
  return content.flatMap(block => {
    if (block.type !== 'text' || !isArtifactContext(block.text)) return [];
    return block.text.slice(marker.length).split('\n').filter(line => line.startsWith('{')).flatMap(line => {
      try {
        const card = cardOf(JSON.parse(line));
        return card ? [card] : [];
      } catch {
        return [];
      }
    });
  });
}
