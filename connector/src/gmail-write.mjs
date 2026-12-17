import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import addressparser from 'nodemailer/lib/addressparser/index.js';
import { simpleParser } from 'mailparser';
import { createHash, randomUUID } from 'node:crypto';
import { convert } from 'html-to-text';
import { ConnectorError } from './graph.mjs';
import { address } from './mail-write.mjs';
import { draftBodyLimit, inlinePreview } from './draft-fields.mjs';

const header = (message, key) => message.payload?.headers?.find(item => item.name.toLowerCase() === key)?.value ?? '';
const ids = value => typeof value === 'string' ? value.match(/<[^\s<>@]+@[^\s<>@]+>/g) ?? [] : [];
const safeHeader = value => (value ?? '').replace(/[\r\n]+[ \t]*/g, ' ').trim();
const addresses = value => addressparser(safeHeader(value), { flatten: true }).map(item => item.address).filter(address);

function replyRecipients(original, ownAddress, all) {
  const seen = new Set([ownAddress.toLowerCase()]);
  function unique(items) {
    return items.filter(item => {
      const key = item.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  const replyTo = addresses(header(original, 'reply-to'));
  const sender = replyTo.length ? replyTo : addresses(header(original, 'from'));
  const to = unique(all ? [...sender, ...addresses(header(original, 'to'))] : sender);
  const cc = all ? unique(addresses(header(original, 'cc'))) : [];
  if (!to.length && cc.length) to.push(cc.shift());
  if (!to.length) throw new ConnectorError(422, 'Gmail could not determine a reply recipient');
  return { to, cc };
}

async function mime(fields, threadId) {
  const compiled = new MailComposer({ disableFileAccess: true, disableUrlAccess: true, ...fields }).compile();
  // Gmail submits the MIME envelope, including Bcc. Gmail strips it from recipients' copies.
  compiled.keepBcc = true;
  const raw = await compiled.build();
  return { raw: raw.toString('base64url'), ...(threadId && { threadId }) };
}

async function parseRaw(message) {
  if (!message?.raw) throw new ConnectorError(422, 'Gmail did not return the full MIME message');
  return simpleParser(Buffer.from(message.raw, 'base64url'), { skipHtmlToText: false, skipTextToHtml: true, skipImageLinks: true });
}

function attachmentsOf(parsed) {
  return parsed.attachments.map(item => ({ filename: item.filename, contentType: item.contentType, content: item.content,
    contentDisposition: item.contentDisposition, cid: item.cid }));
}

function draftResult(value, email, subject) {
  return { status: 'drafted', id: value.id, draftId: value.id, threadId: value.message?.threadId,
    ...(typeof subject === 'string' && { subject }),
    webLink: 'https://mail.google.com/mail/?authuser=' + encodeURIComponent(email) + '#drafts' };
}

function headerText(value) {
  return Array.isArray(value) ? value.map(part => part.text).join(', ') : value?.text;
}

export async function getGmailDraft(call, id, email, includeInline = false) {
  const draft = await call('drafts/' + id, { format: 'raw' });
  const parsed = await parseRaw(draft.message);
  const raw = Buffer.from(draft.message.raw, 'base64url');
  const protectedContent = /^Content-Type:[\t \r\n]*(?:multipart\/(?:signed|encrypted|report|digest)|application\/(?:x-)?pkcs7-|application\/pgp-|text\/calendar)/im.test(raw.toString());
  const mapped = attachmentsOf(parsed);
  let previewBudget = 512 * 1024;
  const attachments = mapped.map((file, index) => {
    const inline = Boolean(file.cid);
    const previewDataUrl = includeInline && inline && file.content.length <= previewBudget && inlinePreview(file.contentType, file.content);
    if (previewDataUrl) previewBudget -= file.content.length;
    return { id: String(index), name: file.filename ?? 'Attachment', mediaType: file.contentType,
      bytes: file.content.length, inline, contentId: file.cid, ...(previewDataUrl && { previewDataUrl }) };
  });
  const body = typeof parsed.html === 'string' ? { format: 'html', content: parsed.html }
    : { format: 'text', content: parsed.text ?? '' };
  const version = draft.message.id ? `gmail:${draft.message.id}`
    : 'gmail:' + createHash('sha256').update(draft.message.raw).digest('base64url');
  return { provider: 'gmail', draftId: id, from: parsed.from?.value[0]?.address ?? email,
    to: addresses(headerText(parsed.to)), cc: addresses(headerText(parsed.cc)), bcc: addresses(headerText(parsed.bcc)),
    subject: parsed.subject ?? '', body, attachments, version, threadId: draft.message.threadId,
    webLink: draftResult(draft, email).webLink,
    bodyEditable: !protectedContent && !parsed.headers?.has('dkim-signature') && body.content.length <= draftBodyLimit,
    isReply: Boolean(ids(parsed.inReplyTo)[0]),
    canEdit: true, raw: draft.message.raw, parsed, mapped };
}

export async function updateGmailDraft(call, existing, fields, add = [], remove = []) {
  const { parsed, mapped, draftId, threadId } = existing;
  if (!existing.bodyEditable) throw new ConnectorError(422, 'Open this draft in Gmail to edit its protected formatting');
  if (existing.isReply && fields.subject !== undefined && fields.subject !== existing.subject) {
    throw new ConnectorError(400, 'Keep the original subject to preserve the Gmail reply thread');
  }
  const message = await mime({
    from: parsed.from?.value.find(item => item.address) ?? existing.from,
    to: fields.to ?? headerText(parsed.to), cc: fields.cc ?? headerText(parsed.cc), bcc: fields.bcc ?? headerText(parsed.bcc),
    subject: fields.subject ?? parsed.subject,
    text: fields.text ?? (fields.html === undefined ? parsed.text : convert(fields.html, { wordwrap: false })),
    html: fields.html ?? (fields.text === undefined ? parsed.html || undefined : undefined),
    messageId: parsed.messageId, date: parsed.date,
    inReplyTo: ids(parsed.inReplyTo)[0], references: parsed.references,
    attachments: [...mapped.filter((_item, index) => !remove.includes(String(index))),
      ...add.map(file => ({ filename: file.name, contentType: file.mediaType, content: file.content }))],
    replyTo: headerText(parsed.replyTo),
  }, threadId);
  const saved = await call('drafts/' + draftId, {}, { message }, 'PUT');
  return draftResult({ ...saved, id: saved.id ?? draftId, message: { threadId: saved.message?.threadId ?? threadId } },
    existing.from, fields.subject ?? existing.subject);
}

export function gmailSendPreparation(call, existing) {
  const raw = Buffer.from(existing.raw, 'base64url');
  const priorId = ids(existing.parsed.messageId)[0];
  const messageId = priorId ?? '<' + randomUUID() + '@fairy.invalid>';
  const payload = priorId ? existing.raw : Buffer.concat([Buffer.from('Message-ID: ' + messageId + '\r\n'), raw]).toString('base64url');
  return { marker: gmailMessageMarker(messageId), threadId: existing.threadId,
    async invoke() {
      const result = await call('drafts/send', {}, { id: existing.draftId, message: { raw: payload, threadId: existing.threadId } });
      return { status: 'sent', id: result.id, threadId: result.threadId ?? existing.threadId };
    } };
}

export function gmailMessageMarker(messageId) {
  const id = ids(messageId)[0]?.slice(1, -1);
  return /^[a-z0-9_.+%=-]+@[a-z0-9.-]+$/i.test(id ?? '') ? id : undefined;
}

export async function writeGmail({ action, resourceId, fields, ownAddress, call }) {
  if (action === 'send_mail_draft') {
    const result = await call('drafts/send', {}, { id: resourceId });
    return { status: 'accepted', id: result.id, threadId: result.threadId };
  }
  if (action === 'update_mail_draft') {
    const existing = await getGmailDraft(call, resourceId, ownAddress);
    return updateGmailDraft(call, existing, fields);
  }

  const { mode, ...content } = fields;
  let draftSubject = content.subject;
  let message;
  if (mode === 'new') {
    message = await mime({ from: ownAddress, ...content });
  } else if (mode === 'forward') {
    const parsed = await parseRaw(await call('messages/' + resourceId, { format: 'raw' }));
    const quote = ['---------- Forwarded message ----------', 'From: ' + (parsed.from?.text ?? ''),
      'Date: ' + (parsed.date?.toISOString() ?? ''), 'Subject: ' + (parsed.subject ?? ''),
      'To: ' + (parsed.to?.text ?? ''), '', parsed.text ?? ''].join('\n');
    const subject = safeHeader(parsed.subject);
    draftSubject = /^(fw|fwd):/i.test(subject) ? subject : 'Fwd: ' + subject;
    message = await mime({ from: ownAddress, ...content, subject: draftSubject,
      text: [content.text, quote].filter(Boolean).join('\n\n'),
      html: content.html && content.html + '<pre>' + quote.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</pre>',
      attachments: attachmentsOf(parsed) });
  } else {
    const original = await call('messages/' + resourceId, { format: 'metadata' });
    const inReplyTo = ids(header(original, 'message-id'))[0];
    if (!inReplyTo || !original.threadId) throw new ConnectorError(422, 'Gmail could not identify the thread for this reply');
    const subject = safeHeader(header(original, 'subject'));
    draftSubject = /^re:/i.test(subject) ? subject : 'Re: ' + subject;
    const chain = ids(header(original, 'references'));
    const references = [...new Set([...(chain.length ? chain : ids(header(original, 'in-reply-to'))).filter(id => id !== inReplyTo), inReplyTo])];
    message = await mime({ from: ownAddress, ...replyRecipients(original, ownAddress, mode === 'reply_all'),
      subject: draftSubject, text: content.text, html: content.html, inReplyTo, references }, original.threadId);
  }
  if (action === 'send_mail') {
    const result = await call('messages/send', {}, message);
    return { status: 'accepted', id: result.id, threadId: result.threadId ?? message.threadId };
  }
  const result = await call('drafts', {}, { message });
  return draftResult({ ...result, message: { threadId: result.message?.threadId ?? message.threadId } }, ownAddress, draftSubject);
}
