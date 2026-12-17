import { ConnectorError } from './graph.mjs';
import { readMailFields } from './mail-write.mjs';

const MiB = 1024 * 1024;
export const draftUploadLimit = 15 * MiB;
export const draftJsonLimit = 21 * MiB;
export const draftBodyLimit = 128_000;

export function inlinePreview(type, bytes) {
  if (!/^(image\/(?:png|jpeg|gif|webp))$/i.test(type) || !bytes?.length || bytes.length > 256 * 1024) return;
  return `data:${type.toLowerCase()};base64,${bytes.toString('base64')}`;
}

export function draftKey(id) {
  return Buffer.from(id, 'utf8').toString('base64url');
}

export function draftId(key) {
  if (typeof key !== 'string' || !/^[\w-]{1,1366}$/.test(key)) throw new ConnectorError(400, 'Invalid draft reference');
  const id = Buffer.from(key, 'base64url').toString('utf8');
  if (!/^[\w+=/-]{1,1024}$/.test(id) || draftKey(id) !== key) throw new ConnectorError(400, 'Invalid draft reference');
  return id;
}

export function checkDraftVersion(version, existing) {
  if (typeof version !== 'string' || version.length > 512 || !version) {
    throw new ConnectorError(400, 'Open the current draft before making changes');
  }
  if (version !== existing.version) throw new ConnectorError(409, 'The draft changed in the mailbox. Review its latest version first.');
}

export function draftChanges(input) {
  const fields = readMailFields(input);
  const { body, addAttachments = [], removeAttachmentIds = [] } = input;
  if (body !== undefined) {
    if (!body || !['html', 'text'].includes(body.format) || typeof body.content !== 'string' || body.content.length > draftBodyLimit) {
      throw new ConnectorError(400, 'Provide HTML or plain text up to 128,000 characters');
    }
    fields[body.format] = body.content;
  }
  if (!Array.isArray(addAttachments) || addAttachments.length > 12 || !Array.isArray(removeAttachmentIds) ||
      removeAttachmentIds.length > 50 || removeAttachmentIds.some(item => typeof item !== 'string' || !item || item.length > 1024)) {
    throw new ConnectorError(400, 'Invalid draft attachments');
  }
  let total = 0;
  const add = addAttachments.map(file => {
    if (!file || typeof file.name !== 'string' || !file.name.trim() || file.name.length > 255 || /[\\/\x00-\x1f\x7f]/.test(file.name) ||
        typeof file.contentBase64 !== 'string' || file.contentBase64.length > Math.ceil(draftUploadLimit / 3) * 4 ||
        file.contentBase64.length % 4 !== 0 || !/^[a-z0-9+/]*={0,2}$/i.test(file.contentBase64)) {
      throw new ConnectorError(400, 'Invalid attachment name or contents');
    }
    const content = Buffer.from(file.contentBase64, 'base64');
    if (!content.length || content.toString('base64') !== file.contentBase64) throw new ConnectorError(400, 'Invalid attachment contents');
    total += content.length;
    if (total > draftUploadLimit) throw new ConnectorError(413, 'Select up to 15 MiB of new attachments at once');
    const mediaType = typeof file.mediaType === 'string' && file.mediaType.length <= 127 && /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(file.mediaType)
      ? file.mediaType : 'application/octet-stream';
    return { name: file.name, mediaType, content };
  });
  return { fields, add, remove: [...new Set(removeAttachmentIds)] };
}

export function publicDraft(value, accountId, capabilities) {
  const { provider, draftId: id, from, to, cc, bcc, subject, body, attachments, version, threadId, webLink, bodyEditable, isReply } = value;
  return { accountId, draftId: id, draftKey: draftKey(id), provider, from, to, cc, bcc, subject, body, attachments,
    version, threadId, webLink, bodyEditable, isReply, ...capabilities };
}

export function agentDraft(value, accountId, capabilities, position = 0) {
  const draft = publicDraft(value, accountId, capabilities);
  const content = draft.body.content;
  if (!Number.isSafeInteger(position) || position < 0 || position > content.length) {
    throw new ConnectorError(400, 'Use a valid email draft body offset');
  }
  let end = Math.min(content.length, position + 16_000);
  if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1])) end--;
  return { ...draft, body: { ...draft.body, content: content.slice(position, end) },
    nextBodyOffset: end < content.length ? end : null,
    attachments: draft.attachments.slice(0, 30).map(({ previewDataUrl, ...metadata }) => metadata),
    attachmentsOmitted: Math.max(draft.attachments.length - 30, 0) };
}
