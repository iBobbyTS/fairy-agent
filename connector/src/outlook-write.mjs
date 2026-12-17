import { createHash } from 'node:crypto';
import { draftBodyLimit, inlinePreview } from './draft-fields.mjs';
import { ConnectorError, ProviderError } from './graph.mjs';
import { mailId } from './mail-read.mjs';

const recipients = addresses => addresses.map(address => ({ emailAddress: { address } }));
function payload(fields) {
  const result = {};
  for (const [key, field] of [['to', 'toRecipients'], ['cc', 'ccRecipients'], ['bcc', 'bccRecipients']]) {
    if (fields[key] !== undefined) result[field] = recipients(fields[key]);
  }
  if (fields.subject !== undefined) result.subject = fields.subject;
  if (fields.text !== undefined) result.body = { contentType: 'text', content: fields.text };
  if (fields.html !== undefined) result.body = { contentType: 'html', content: fields.html };
  return result;
}

function draftResult(value) {
  return { status: 'drafted', id: value.id, draftId: value.id, threadId: value.conversationId, webLink: value.webLink,
    ...(typeof value.subject === 'string' && { subject: value.subject }) };
}

function isReply(value) {
  return Boolean(value.conversationIndex && Buffer.from(value.conversationIndex, 'base64').length > 22 ||
    value.internetMessageHeaders?.some(item => item.name.toLowerCase() === 'in-reply-to'));
}

export async function getOutlookDraft(call, path, id, email, includeInline = true) {
  const value = await call(path + '?$select=id,isDraft,from,toRecipients,ccRecipients,bccRecipients,subject,body,webLink,changeKey,conversationId,conversationIndex,internetMessageHeaders',
    { html: true });
  if (!value.isDraft) throw new ConnectorError(404, 'This Outlook draft is no longer in the drafts folder');
  let next = path + '/attachments?$select=id,name,contentType,size,isInline,contentId';
  const items = [];
  for (let page = 0; next && page < 8; page++) {
    const result = await call(next);
    items.push(...(result.value ?? []));
    next = result['@odata.nextLink'];
  }
  const addresses = list => (list ?? []).map(item => item?.emailAddress?.address).filter(Boolean);
  const body = { format: value.body?.contentType?.toLowerCase() === 'html' ? 'html' : 'text', content: value.body?.content ?? '' };
  let remaining = 512 * 1024;
  const attachments = [];
  for (const item of items) {
    const file = { id: item.id, name: item.name, mediaType: item.contentType, bytes: item.size,
      inline: item.isInline === true, contentId: item.contentId };
    if (includeInline && file.inline && file.contentId && file.bytes <= Math.min(128 * 1024, remaining) &&
        /^image\/(?:png|jpeg|gif|webp)$/i.test(file.mediaType)) {
      try {
        const value = await call(path + '/attachments/' + mailId(file.id));
        const bytes = Buffer.from(value.contentBytes ?? '', 'base64');
        if (bytes.length <= Math.min(128 * 1024, remaining)) {
          file.previewDataUrl = inlinePreview(file.mediaType, bytes);
          remaining -= bytes.length;
        }
      } catch (error) {
        if (!(error instanceof ProviderError) || error.status !== 404) throw error;
      }
    }
    attachments.push(file);
  }
  const etag = value['@odata.etag'];
  const protectedContent = items.some(item => /^application\/(?:x-)?pkcs7-/i.test(item.contentType ?? ''));
  const version = 'outlook:' + createHash('sha256').update(JSON.stringify([value.changeKey, etag, value.subject, body,
    value.toRecipients, value.ccRecipients, value.bccRecipients, items.map(item => item.id).sort()])).digest('base64url');
  return { provider: 'outlook', draftId: id, from: value.from?.emailAddress?.address ?? email, etag, body, version,
    to: addresses(value.toRecipients), cc: addresses(value.ccRecipients), bcc: addresses(value.bccRecipients),
    subject: value.subject ?? '', threadId: value.conversationId, webLink: value.webLink, attachments,
    bodyEditable: !protectedContent && body.content.length <= draftBodyLimit, canEdit: true, isReply: isReply(value) };
}

export async function updateOutlookDraft(call, upload, path, existing, fields, add, remove) {
  if (!existing.bodyEditable && (fields.text !== undefined || fields.html !== undefined)) {
    throw new ConnectorError(422, 'Open this draft in Outlook to edit its protected formatting');
  }
  if (existing.isReply && fields.subject !== undefined && fields.subject !== existing.subject) {
    throw new ConnectorError(400, 'Keep the original subject to preserve the Outlook reply thread');
  }
  const patch = payload(fields);
  if (Object.keys(patch).length) await call(path, { method: 'PATCH', body: patch, etag: existing.etag, html: true });
  for (const file of add) {
    if (file.content.length < 3_000_000) {
      await call(path + '/attachments', { method: 'POST', body: { '@odata.type': '#microsoft.graph.fileAttachment',
        name: file.name, contentType: file.mediaType, contentBytes: file.content.toString('base64') } });
    } else {
      const session = await call(path + '/attachments/createUploadSession', { method: 'POST', body: { AttachmentItem: {
        attachmentType: 'file', name: file.name, contentType: file.mediaType, size: file.content.length,
      } } });
      await upload(session.uploadUrl, file.content);
    }
  }
  for (const id of remove) await call(path + '/attachments/' + mailId(id), { method: 'DELETE' });
}

export function outlookSendPreparation(call, path, existing) {
  return { marker: existing.draftId, threadId: existing.threadId,
    async invoke() {
      await call(path + '/send', { method: 'POST', etag: existing.etag });
      return { status: 'accepted', threadId: existing.threadId };
    } };
}

export async function writeOutlook({ action, path, fields, call }) {
  if (action === 'send_mail_draft') {
    await call(path + '/send', { method: 'POST' });
    return { status: 'accepted' };
  }
  if (action === 'update_mail_draft') {
    const draft = await call(path + '?$select=isDraft,subject,conversationIndex,internetMessageHeaders');
    if (!draft.isDraft) throw new ConnectorError(422, 'This Outlook message is not an unsent draft');
    if (isReply(draft) && fields.subject !== undefined && fields.subject !== draft.subject) {
      throw new ConnectorError(400, 'Keep the original subject to preserve the Outlook reply thread');
    }
    return draftResult(await call(path, { method: 'PATCH', body: payload(fields) }));
  }
  const send = action === 'send_mail';
  if (fields.mode === 'new') {
    const message = payload(fields);
    if (send) {
      await call('me/sendMail', { body: { message } });
      return { status: 'accepted' };
    }
    return draftResult(await call('me/messages', { body: message }));
  }
  const operation = { reply: 'reply', reply_all: 'replyAll', forward: 'forward' }[fields.mode];
  const endpoint = send ? operation : 'create' + operation[0].toUpperCase() + operation.slice(1);
  const body = fields.mode === 'forward' ? {
    ...(fields.cc?.length || fields.bcc?.length
      ? { message: payload({ to: fields.to, cc: fields.cc, bcc: fields.bcc }) }
      : { toRecipients: recipients(fields.to) }),
    ...(fields.html !== undefined ? { message: { ...payload({ to: fields.to, cc: fields.cc, bcc: fields.bcc }), body: payload(fields).body } }
      : { comment: fields.text ?? '' }),
  } : fields.html !== undefined ? { message: { body: payload(fields).body } } : { comment: fields.text };
  const result = await call(path + '/' + endpoint, { body });
  return send ? { status: 'accepted' } : draftResult(result);
}
