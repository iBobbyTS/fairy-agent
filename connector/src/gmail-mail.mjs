import { ConnectorError } from './graph.mjs';
import { attachmentBytes, mailBodyPage, mailId, maxAttachment, plainMail } from './mail-read.mjs';
import { gmailMessage } from './google-content.mjs';

const messagePath = id => 'messages/' + mailId(id);
const literal = value => '"' + value.replaceAll('"', ' ').replaceAll('\\', ' ') + '"';

function fileParts(value, parts = []) {
  if (!value) return parts;
  if (value.filename && (value.body?.attachmentId || value.body?.data !== undefined)) parts.push(value);
  for (const child of value.parts ?? []) fileParts(child, parts);
  return parts;
}
const attachmentId = (part, index) => part.body.attachmentId || 'inline-' + index;

async function content(part, mime, fetchPart) {
  if (!part || part.filename) return '';
  if (part.mimeType === mime && part.body) {
    const { attachmentId } = part.body;
    const data = part.body.data || (attachmentId ? (await fetchPart(attachmentId))?.data : undefined);
    if (attachmentId && typeof data !== 'string') {
      throw new ConnectorError(422, 'Gmail did not return the requested body part');
    }
    return data ? Buffer.from(data, 'base64url').toString('utf8') : '';
  }
  if (!part.mimeType?.startsWith('multipart/')) return '';
  const segments = [];
  for (const child of part.parts ?? []) {
    const text = await content(child, mime, fetchPart);
    if (text) segments.push(text);
  }
  return segments.join('\n');
}

function summary(value) {
  const item = gmailMessage(value);
  return { ...item, unread: value.labelIds?.includes('UNREAD') === true,
    webLink: 'https://mail.google.com/mail/?authuser=' + encodeURIComponent(value.accountEmail) + '#all/' + encodeURIComponent(item.id) };
}

export function gmailMailReader(call, email) {
  const project = value => summary({ ...value, accountEmail: email });
  async function list({ query, from, subject, after, before, folder, unread, hasAttachment, size, cursor, legacyToken, legacyQuery }) {
    const drafts = folder?.[1] === 'drafts';
    const q = legacyQuery || [query && literal(query), from && 'from:' + literal(from), subject && 'subject:' + literal(subject),
      !drafts && folder?.[0], after && 'after:' + (Math.floor(Date.parse(after) / 1000) - 1),
      before && 'before:' + Math.ceil(Date.parse(before) / 1000),
      unread !== undefined && (unread ? 'is:unread' : 'is:read'),
      hasAttachment !== undefined && (hasAttachment ? 'has:attachment' : '-has:attachment')].filter(Boolean).join(' ');
    const params = { q, maxResults: size, pageToken: cursor ?? legacyToken };
    if (drafts) {
      const result = await call('drafts', params);
      const messages = await Promise.all((result.drafts ?? []).map(async item => {
        try {
          const draft = await call('drafts/' + mailId(item.id), { format: 'metadata' });
          return { ...project(draft.message), draftId: draft.id ?? item.id,
            webLink: 'https://mail.google.com/mail/?authuser=' + encodeURIComponent(email) + '#drafts' };
        } catch (error) {
          if (error.status !== 404) throw error;
          return null;
        }
      }));
      return { messages: messages.filter(Boolean), next: result.nextPageToken };
    }
    const result = await call('messages', params);
    const messages = await Promise.all((result.messages ?? []).map(async item => {
      try { return project(await call(messagePath(item.id), { format: 'metadata' })); }
      catch (error) { if (error.status !== 404) throw error; return null; }
    }));
    return { messages: messages.filter(Boolean), next: result.nextPageToken };
  }

  async function message(id, offset) {
    const value = await call(messagePath(id), { format: 'full' });
    const fetchPart = key => call(messagePath(id) + '/attachments/' + mailId(key));
    const plain = await content(value.payload, 'text/plain', fetchPart);
    const html = plain ? '' : await content(value.payload, 'text/html', fetchPart);
    const body = plain || plainMail(html, 'html') || value.snippet || '';
    const files = offset === 0 ? fileParts(value.payload) : [];
    return { ...project(value), ...mailBodyPage(body, offset), bodyFormat: plain || html ? 'text' : 'snippet',
      attachments: files.slice(0, 25).map((part, i) => ({ id: attachmentId(part, i), name: part.filename,
        mediaType: part.mimeType, size: part.body.size,
        inline: part.headers?.some(header => header.name.toLowerCase() === 'content-disposition' && /^inline/i.test(header.value)) ?? false })),
      attachmentsTruncated: files.length > 25 };
  }

  return {
    list, message,
    async thread(id, cursor) {
      const result = await call('threads/' + mailId(id), { format: 'minimal', fields: 'messages(id,internalDate)' });
      const ids = (result.messages ?? []).sort((a, b) => Number(a.internalDate) - Number(b.internalDate)).map(item => item.id);
      const end = cursor ? ids.indexOf(cursor) : ids.length;
      if (end < 0) throw new ConnectorError(409, 'The thread changed. Restart the thread read.');
      const start = Math.max(0, end - 4);
      return { messages: await Promise.all(ids.slice(start, end).map(async id => {
        const { attachments, attachmentsTruncated, ...item } = await message(id, 0);
        return item;
      })), next: start ? ids[start] : null };
    },
    async attachment(id, key) {
      const value = await call(messagePath(id), { format: 'full' });
      const part = fileParts(value.payload).find((part, index) => attachmentId(part, index) === key);
      if (!part) throw new ConnectorError(404, 'Attachment not found in this Gmail message');
      if (part.body.size > maxAttachment) throw new ConnectorError(413, 'Mail attachment exceeds the 4 MiB read limit');
      const response = part.body.attachmentId ? await call(messagePath(id) + '/attachments/' + mailId(key)) : part.body;
      return { name: part.filename, mediaType: part.mimeType, bytes: attachmentBytes(response.data, part.body.size) };
    },
  };
}
