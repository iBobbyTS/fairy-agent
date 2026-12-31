import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { request } from 'node:http';
import { Readable } from 'node:stream';
import { compile } from 'html-to-text';
import { ConnectorError, ProviderError, responseBody } from './graph.mjs';

export const mailReadActions = new Set(['list_recent_mail', 'search_mail', 'read_mails', 'read_mail_thread', 'read_mail_attachment']);
export const maxAttachment = 4 * 1024 * 1024;
const bodyPage = 2400;
const cursorKey = randomBytes(32);
const folders = {
  inbox: ['in:inbox', 'inbox'], sent: ['in:sent', 'sentitems'],
  drafts: ['in:drafts', 'drafts'],
};
const htmlText = compile({ wordwrap: false, limits: { maxInputLength: 512_000 }, selectors: [
  { selector: 'a', options: { ignoreHref: true } },
  ...['img', 'script', 'style', 'head'].map(selector => ({ selector, format: 'skip' })),
] });

export const plainMail = (value, format) => format === 'html' ? htmlText(value ?? '') : value ?? '';
export function mailBodyPage(body, offset = 0) {
  return { body: body.slice(offset, offset + bodyPage), nextBodyOffset: body.length > offset + bodyPage ? offset + bodyPage : null };
}
export function mailId(value) {
  if (typeof value !== 'string' || !/^[\w+=/-]{1,1024}$/.test(value)) throw new ConnectorError(400, 'Invalid mail identifier');
  return encodeURIComponent(value);
}

function field(value, label) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\r\n\0]/.test(value)) {
    throw new ConnectorError(400, 'Invalid ' + label);
  }
  return value.trim();
}

function instant(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/i.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new ConnectorError(400, 'Use an ISO 8601 date and time with an explicit UTC offset');
  }
  return new Date(value).toISOString();
}

function signature(payload) {
  return createHmac('sha256', cursorKey).update(payload).digest();
}
function readCursor(token, scope, query) {
  if (token === undefined) return undefined;
  try {
    if (typeof token !== 'string' || token.length > 24000) throw new Error();
    const [payload, mac, extra] = token.split('.');
    const actual = Buffer.from(mac, 'base64url');
    if (extra !== undefined || actual.length !== 32 || !timingSafeEqual(signature(payload), actual)) throw new Error();
    const cursor = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (cursor.scope !== scope || cursor.expires < Date.now()) throw new Error();
    return cursor.position;
  } catch {
    throw new ConnectorError(400, 'Invalid or expired cursor. Restart the original ' + query + '.');
  }
}
export function nextCursor(position, scope) {
  if (!position) return null;
  const payload = Buffer.from(JSON.stringify({ position, scope, expires: Date.now() + 30 * 60_000 })).toString('base64url');
  return payload + '.' + signature(payload).toString('base64url');
}

export function queryPage(input, client, account, fields, query) {
  const args = input.input ?? {};
  const filters = Object.entries(args).filter(([key]) => key !== 'cursor');
  if (filters.some(([key]) => !fields.includes(key))) {
    throw new ConnectorError(400, 'Unsupported ' + query + ' field');
  }
  const scope = JSON.stringify([client, account.id, account.generation, input.action, input.resourceId,
    filters.sort(([a], [b]) => a.localeCompare(b))]);
  return { cursor: readCursor(args.cursor, scope, query), scope };
}

export function createMailReader({ list, message, thread, attachment, parseAttachment }) {
  return async function read(input, client, account) {
    const args = input.input ?? {};
    const { action } = input;
    if (action === 'search_mail' || action === 'list_recent_mail') {
      const { cursor, scope } = queryPage(input, client, account,
        ['query', 'from', 'subject', 'after', 'before', 'folder', 'unread', 'has_attachment', 'limit'], 'mail query');
      const folder = args.folder ?? (action === 'list_recent_mail' ? 'inbox' : 'all');
      if (folder !== 'all' && !Object.hasOwn(folders, folder)) throw new ConnectorError(400, 'Unsupported mail folder');
      const from = field(args.from, 'sender'), subject = field(args.subject, 'subject');
      const query = field(args.query, 'search query');
      const after = instant(args.after), before = instant(args.before);
      if (after && before && after >= before) throw new ConnectorError(400, 'Invalid date range');
      for (const key of ['unread', 'has_attachment']) {
        if (args[key] !== undefined && typeof args[key] !== 'boolean') throw new ConnectorError(400, 'Invalid ' + key);
      }
      if (action === 'search_mail' && !query && !from && !subject && !after && !before &&
          args.unread === undefined && args.has_attachment === undefined && args.folder === undefined) {
        throw new ConnectorError(400, 'Provide a search term or filter, or list recent mail');
      }
      const size = args.limit ?? 10;
      if (!Number.isInteger(size) || size < 1 || size > 20) throw new ConnectorError(400, 'Use a page size between 1 and 20');
      const page = await list({ query, from, subject, after, before, folder: folders[folder], unread: args.unread,
        hasAttachment: args.has_attachment, size, cursor });
      return { messages: page.messages.filter(item => (!after && !before) || (item.receivedDateTime &&
        (!after || Date.parse(item.receivedDateTime) >= Date.parse(after)) && (!before || Date.parse(item.receivedDateTime) < Date.parse(before)))),
        next_cursor: nextCursor(page.next, scope) };
    }
    if (action === 'read_mails') {
      const ids = args.message_ids ?? (input.resourceId ? [input.resourceId] : []);
      const offset = args.body_offset ?? 0;
      if (!Array.isArray(ids) || !ids.length || ids.length > 4 || !Number.isSafeInteger(offset) || offset < 0 ||
          (offset > 0 && ids.length !== 1)) {
        throw new ConnectorError(400, 'Provide one to four message IDs; a body offset applies to a single message');
      }
      ids.forEach(mailId);
      const messages = await Promise.all([...new Set(ids)].map(async id => {
        try { return await message(id, offset); }
        catch (error) {
          if (error instanceof ProviderError && error.status === 404) return { id, error: 'message_not_found' };
          throw error;
        }
      }));
      return { messages };
    }
    if (action === 'read_mail_thread') {
      const id = args.thread_id;
      mailId(id);
      const { cursor, scope } = queryPage(input, client, account, ['thread_id'], 'mail query');
      const page = await thread(id, cursor);
      return { threadId: id, messages: page.messages, next_cursor: nextCursor(page.next, scope) };
    }
    if (action === 'read_mail_attachment') {
      mailId(input.resourceId);
      mailId(args.attachment_id);
      const offset = args.offset ?? 0;
      const page = args.page ?? 1;
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(page) || page < 1 || page > 1000 ||
          (args.ocr !== undefined && typeof args.ocr !== 'boolean')) {
        throw new ConnectorError(400, 'Invalid attachment page, offset or OCR option');
      }
      try {
        const file = await attachment(input.resourceId, args.attachment_id);
        return readAttachment(file, { ...args, offset, page }, parseAttachment);
      } catch (error) {
        if (error instanceof ProviderError && error.status === 404) throw new ConnectorError(404, 'Mail message or attachment was not found');
        throw error;
      }
    }
    throw new ConnectorError(400, 'Unsupported mail read action');
  };
}

export function attachmentBytes(data, size) {
  if (size > maxAttachment || (typeof data === 'string' && data.length > Math.ceil(maxAttachment / 3) * 4)) {
    throw new ConnectorError(413, 'Mail attachment exceeds the 4 MiB read limit');
  }
  if (typeof data !== 'string' || !/^[\w+/-]*={0,2}$/.test(data)) throw new ConnectorError(422, 'Mail attachment content is unavailable');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > maxAttachment) throw new ConnectorError(413, 'Mail attachment exceeds the 4 MiB read limit');
  if (Number.isInteger(size) && bytes.length !== size) throw new ConnectorError(422, 'Mail attachment content is incomplete');
  return bytes;
}

export async function readAttachment({ name, mediaType, bytes }, args, parse, original = 'email') {
  const { offset, page } = args;
  const metadata = { name, mediaType, size: bytes.length };
  if (/\.(pdf|docx|xlsx|pptx)$/i.test(name)) {
    if (!parse) throw new ConnectorError(503, 'The isolated document parser is not configured');
    const sheet = field(args.sheet, 'sheet'), range = field(args.range, 'range');
    const result = await parse(bytes, { action: 'read', page, offset, sheet, range, ocr: args.ocr === true });
    const { image, ...text } = result;
    return { ...metadata, ...text };
  }
  if (mediaType?.startsWith('text/') || /\.(txt|csv|tsv|md|json|xml|log)$/i.test(name)) {
    const body = plainMail(bytes.toString('utf8'), mediaType === 'text/html' ? 'html' : 'text');
    if (body.includes('\0')) throw new ConnectorError(415, 'Unsupported text attachment encoding');
    return { ...metadata, ...mailBodyPage(body, offset) };
  }
  throw new ConnectorError(415, 'Reading this attachment format is unsupported. Open the original ' + original + ' to view it.');
}

export function createMailDocumentParser(socketPath) {
  if (!socketPath) return undefined;
  // Match Chat: allow the VM to start before the parser and relay spend their own budgets.
  const documentTimeout = 240_000 + 55_000 + 3000;
  return (bytes, options) => new Promise((resolve, reject) => {
    const failure = () => reject(new ConnectorError(503, 'The isolated mail document parser is unavailable'));
    const req = request({ socketPath, path: '/document', method: 'POST', signal: AbortSignal.timeout(documentTimeout),
      headers: { 'content-length': bytes.length, 'x-document-options': Buffer.from(JSON.stringify(options)).toString('base64url') } }, async res => {
      try {
        const result = await responseBody({ body: Readable.toWeb(res) }, 96 * 1024);
        if (res.statusCode === 503) return failure();
        if (res.statusCode !== 200 || result.error) return reject(new ConnectorError(422, 'Could not read the requested document range'));
        resolve(result);
      } catch { failure(); }
    });
    req.once('error', failure);
    req.end(bytes);
  });
}
