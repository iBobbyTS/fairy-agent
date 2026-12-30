import type {UploadedFile} from './artifact-api.ts';
import {requestJson, type AssistantArtifact} from './ambient-api.ts';

// The Ambient service accepts at most this many artifacts on one message.
export const maxAmbientAttachments = 8;
// The Chat file store asks before it accepts a file over 100 MiB. Asking before the request starts keeps a large body
// off the wire until the user has confirmed it; a service that still answers 428 is handled the same way.
export const confirmUploadBytes = 100 * 1024 ** 2;

export type AmbientAttachmentPayload =
  | {kind: 'document' | 'file'; id: string}
  | {kind: 'email_draft'; accountId: string; draftId: string};

// A file is named by the version that was uploaded. The name the file keeps through versions is only for opening it
// in the library; the message must carry the revision that was just uploaded, not whichever one is current when it is read.
export function uploadedArtifact(file: Pick<UploadedFile, 'revisionId'>): {kind: 'file'; id: string} {
  if (typeof file.revisionId !== 'string' || !file.revisionId.trim()) throw Error('Missing file revision');
  return {kind: 'file', id: file.revisionId};
}

export function uploadedTarget(file: Pick<UploadedFile, 'revisionId' | 'name' | 'mediaType'>): AssistantArtifact {
  return {kind: 'file', id: uploadedArtifact(file).id, ...(file.name ? {title: file.name} : {}),
    ...(file.mediaType ? {mediaType: file.mediaType} : {})};
}

// What a message sends: the artifact is named by its own fields only, so a name shown in the composer never travels as
// part of the attachment. An email draft carries the account and draft that identify it.
export function attachmentPayload(target: AssistantArtifact): AmbientAttachmentPayload {
  if (target.kind === 'email_draft') return {kind: 'email_draft', accountId: target.accountId, draftId: target.draftId};
  return {kind: target.kind, id: target.id};
}

export function remainingAttachmentSlots(attached: number, pending: number, confirming = 0) {
  return Math.max(0, maxAmbientAttachments - attached - pending - confirming);
}

// The Ambient service reads what an attachment names before it stores the message (a document may take time to
// prepare). A message with attachments gets its own longer request deadline, so a slow read is not reported as a failed
// send after the service has already accepted it. Messages without attachments keep the usual short request.
export const attachmentMessageTimeoutMs = 120_000;

export async function postAttachmentMessage<T>(path: string,
  body: {text: string; replyTo?: string; artifacts: AmbientAttachmentPayload[]}): Promise<T> {
  return requestJson<T>(path, 'POST', body, attachmentMessageTimeoutMs);
}

// A browser can offer a pasted screenshot or copied file as a file or as a file item, depending on the platform.
export function clipboardFiles(data: DataTransfer | null | undefined): File[] {
  const files = Array.from(data?.files ?? []);
  if (files.length) return files;
  return Array.from(data?.items ?? [])
    .filter(item => item.kind === 'file')
    .map(item => item.getAsFile())
    .filter((file): file is File => file !== null);
}
