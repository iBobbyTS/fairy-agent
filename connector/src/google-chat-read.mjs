import { ConnectorError, ProviderError } from './graph.mjs';
import { chatMessage } from './google-content.mjs';
import { maxAttachment, nextCursor, readAttachment, readCursor } from './mail-read.mjs';

export const chatSpacePattern = /^spaces\/[\w-]+$/;
export const chatMessagePattern = /^spaces\/[\w-]+\/messages\/(?!(?:\.{1,2})$)[\w.-]+$/;
const threadPattern = /^spaces\/[\w-]+\/threads\/[\w-]+$/;
const attachmentPattern = /^(?!\.{1,2}$)[\w.-]+$/;
const types = { direct: 'DIRECT_MESSAGE', group: 'GROUP_CHAT', channel: 'SPACE' };
const messageTypes = new Map(Object.entries(types).map(([type, providerType]) => [providerType, type]));

function resource(value, pattern, label) {
  if (typeof value !== 'string' || value.length > 1024 || !pattern.test(value)) throw new ConnectorError(400, 'Invalid ' + label);
  return value;
}

function number(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new ConnectorError(400, 'Invalid ' + label);
  return value;
}

function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
      !Number.isFinite(Date.parse(value))) throw new ConnectorError(400, 'Use an ISO 8601 timestamp with a UTC offset');
  return value;
}

function spaceOf(id) {
  return id.split('/').slice(0, 2).join('/');
}

function message(item, options = {}) {
  const conversationId = spaceOf(item.name);
  const summary = chatMessage(item, { name: conversationId, displayName: item.space?.displayName, spaceType: item.space?.spaceType });
  const offset = options.offset ?? 0;
  const size = options.size ?? 2400;
  const text = typeof item.text === 'string' && item.text.length ? item.text : item.fallbackText ?? '';
  const attachmentOffset = options.attachmentOffset ?? 0;
  const attachmentLimit = options.size === undefined ? 12 : 0;
  const attached = item.attachment ?? [];
  return { ...summary, senderName: item.sender?.displayName,
    text: text.slice(offset, offset + size), nextBodyOffset: text.length > offset + size ? offset + size : null,
    ...(attached.length && { attachmentCount: attached.length }),
    ...(attachmentLimit > 0 && attached.length > 0 && {
      attachments: attached.slice(attachmentOffset, attachmentOffset + attachmentLimit).map(file => ({
        id: file.name, name: file.contentName?.slice(0, 128), mediaType: file.contentType, source: file.source,
      })),
      nextAttachmentOffset: attached.length > attachmentOffset + attachmentLimit ? attachmentOffset + attachmentLimit : null,
    }),
    ...(item.space?.spaceUri && { conversationUrl: item.space.spaceUri }),
  };
}

function messages(items, options) {
  return (items ?? []).filter(item => chatMessagePattern.test(item.name ?? '')).map(item => message(item, options));
}

function conversationInfo(space) {
  return { id: space.name, name: space.displayName, type: messageTypes.get(space.spaceType),
    url: space.spaceUri, lastActiveAt: space.lastActiveTime };
}

async function driveAttachment(call, file, args, parseAttachment) {
  const driveFileId = resource(file.driveDataRef?.driveFileId, /^[\w-]+$/, 'Drive file ID');
  try {
    const path = 'drive/files/' + driveFileId;
    const meta = await call(path, { fields: 'name,mimeType,size,webViewLink', supportsAllDrives: true });
    const exports = {
      'application/vnd.google-apps.document': ['text/plain', '.txt'],
      'application/vnd.google-apps.spreadsheet': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
      'application/vnd.google-apps.presentation': ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],
    };
    const format = exports[meta.mimeType];
    if (Number(meta.size) > maxAttachment) throw new ConnectorError(413, 'Chat attachment exceeds the 4 MiB read limit');
    const bytes = format ? await call(path + '/export', { mimeType: format[0] }) : await call(path, { alt: 'media', supportsAllDrives: true });
    return readAttachment({ name: (meta.name ?? file.contentName ?? 'attachment') + (format?.[1] ?? ''),
      mediaType: format?.[0] ?? meta.mimeType, bytes }, args, parseAttachment, 'chat message');
  } catch (error) {
    if ((error instanceof ConnectorError || error instanceof ProviderError) && [403, 404].includes(error.status)) {
      return { status: 'drive_access_required', name: file.contentName, driveFileId };
    }
    throw error;
  }
}

export async function readGoogleChat(call, account, client, input, parseAttachment) {
  const args = input.input ?? {};
  const { action, resourceId } = input;
  if (action === 'list_chat_spaces') {
    const page = await call('spaces', { pageSize: 25, pageToken: args.pageToken });
    return { spaces: (page.spaces ?? []).map(({ name, displayName, spaceType }) => ({ name, displayName, spaceType })),
      nextPageToken: page.nextPageToken };
  }
  if (action === 'read_chat_message') {
    const id = resource(resourceId, chatMessagePattern, 'message ID');
    return chatMessage(await call(id), { name: spaceOf(id) });
  }

  const scope = JSON.stringify([client, account.id, account.generation, action, resourceId,
    Object.entries(args).filter(([key]) => key !== 'cursor').sort(([a], [b]) => a.localeCompare(b))]);
  const cursor = readCursor(args.cursor, scope, 'chat query');
  const pageSize = number(args.limit ?? 15, 1, 25, 'page size');
  if (action === 'list_conversations') {
    const type = args.type === undefined ? undefined : Object.hasOwn(types, args.type) && types[args.type];
    if (type === false) throw new ConnectorError(400, 'Invalid conversation type');
    if (args.participant !== undefined) {
      if ((type && type !== types.direct) || cursor) throw new ConnectorError(400, 'Participant lookup only accepts a direct message without a cursor');
      const participant = resource(args.participant, /^(?:users\/)?[\w.+-]+(?:@[\w.-]+)?$/, 'participant ID or email');
      const user = participant.startsWith('users/') ? participant : 'users/' + participant;
      try {
        const space = await call('spaces:findDirectMessage', { name: user });
        return { conversations: [{ ...conversationInfo(space), name: space.displayName || participant, participants: [{ id: user }] }], next_cursor: null };
      } catch (error) {
        if (error instanceof ProviderError && error.status === 404) return { conversations: [], next_cursor: null };
        throw error;
      }
    }
    const page = await call('spaces', { pageSize, pageToken: cursor, filter: type && 'spaceType = "' + type + '"' });
    return { conversations: (page.spaces ?? []).filter(space => chatSpacePattern.test(space.name ?? '')).map(conversationInfo), next_cursor: nextCursor(page.nextPageToken, scope) };
  }

  if (action === 'list_chat_messages' || action === 'search_chat_messages' || action === 'read_chat_thread') {
    const thread = action === 'read_chat_thread' ? resource(args.thread_id, threadPattern, 'thread ID') : undefined;
    const conversation = thread ? spaceOf(thread) : args.conversation_id ?? (action === 'list_chat_messages' ? resourceId : undefined);
    if (conversation !== undefined) resource(conversation, chatSpacePattern, 'conversation ID');
    const after = args.after === undefined ? undefined : date(args.after);
    const before = args.before === undefined ? undefined : date(args.before);
    if (after && before && Date.parse(after) > Date.parse(before)) throw new ConnectorError(400, 'Invalid date range');
    const search = action === 'search_chat_messages';
    const filters = [after && 'createTime ' + (search ? '>=' : '>') + ' "' + after + '"', before && 'createTime < "' + before + '"',
      thread && 'thread.name = ' + thread];
    if (search) {
      const query = args.query;
      if (query !== undefined && (typeof query !== 'string' || !query.trim() || query.length > 512 || /[\x00-\x1f]/.test(query))) {
        throw new ConnectorError(400, 'Invalid search query');
      }
      // Quote each keyword so provider operators cannot change the structured filters.
      if (query) filters.unshift(...query.trim().split(/\s+/).map(word => JSON.stringify(word)));
      if (conversation) filters.push('space.name = "' + conversation + '"');
      if (args.sender !== undefined) {
        const sender = resource(args.sender, /^users\/[\w@.+-]+$/, 'sender ID');
        filters.push('sender.name = "' + sender + '"');
      }
      const filter = filters.filter(Boolean).join(' AND ');
      if (!filter) throw new ConnectorError(400, 'Provide a keyword or filter to search messages');
      const page = await call('spaces/-/messages:search', {}, { filter, pageSize, pageToken: cursor });
      return { messages: messages(page.results?.map(result => result.message).filter(Boolean), { size: 600 }),
        next_cursor: nextCursor(page.nextPageToken, scope),
        coverage: 'Google Chat search excludes muted spaces and some app, private, and blocked-user messages. List the conversation directly for additional coverage.' };
    }
    resource(conversation, chatSpacePattern, 'conversation ID');
    const page = await call(conversation + '/messages', { pageSize, pageToken: cursor ?? args.pageToken,
      orderBy: thread ? 'createTime ASC' : 'createTime DESC', filter: filters.filter(Boolean).join(' AND ') });
    return { messages: messages(page.messages, { size: thread ? 2400 : 600 }), next_cursor: nextCursor(page.nextPageToken, scope),
      ...(thread ? { threadId: thread } : { nextPageToken: page.nextPageToken }) };
  }

  if (action === 'read_chat_messages') {
    const anchorId = resourceId ?? args.message_id;
    const ids = args.message_ids ?? (anchorId ? [anchorId] : []);
    const offset = number(args.body_offset ?? 0, 0, Number.MAX_SAFE_INTEGER, 'body offset');
    const attachmentOffset = number(args.attachment_offset ?? 0, 0, Number.MAX_SAFE_INTEGER, 'attachment offset');
    const context = number(args.context ?? 0, 0, 5, 'context size');
    if (!Array.isArray(ids) || !ids.length || ids.length > 4 || ((offset || attachmentOffset || context) && ids.length !== 1)) {
      throw new ConnectorError(400, 'Provide one to four message IDs; context and offsets apply to a single message');
    }
    ids.forEach(id => resource(id, chatMessagePattern, 'message ID'));
    const found = await Promise.all([...new Set(ids)].map(async id => {
      try { return await call(id); }
      catch (error) {
        if (error instanceof ProviderError && error.status === 404) return { missing: id };
        throw error;
      }
    }));
    const result = { messages: found.map(item => item.missing ? { id: item.missing, error: 'message_not_found' } : message(item, { offset, attachmentOffset })) };
    if (context && !found[0].missing) {
      const anchor = found[0];
      const time = date(anchor.createTime);
      const path = spaceOf(anchor.name) + '/messages';
      const [before, after] = await Promise.all([
        call(path, { pageSize: context, orderBy: 'createTime DESC', filter: 'createTime < "' + time + '"' }),
        call(path, { pageSize: context, orderBy: 'createTime ASC', filter: 'createTime > "' + time + '"' }),
      ]);
      result.context = { before: messages(before.messages, { size: 600 }).reverse(), after: messages(after.messages, { size: 600 }) };
    }
    return result;
  }

  if (action === 'read_chat_attachment') {
    const id = resource(resourceId ?? args.message_id, chatMessagePattern, 'message ID');
    const prefix = id + '/attachments/';
    const ref = args.attachment_id;
    if (typeof ref !== 'string' || !ref.startsWith(prefix)) throw new ConnectorError(400, 'The attachment must belong to the requested message');
    resource(ref.slice(prefix.length), attachmentPattern, 'attachment ID');
    const offset = number(args.offset ?? 0, 0, Number.MAX_SAFE_INTEGER, 'attachment offset');
    const page = number(args.page ?? 1, 1, 1000, 'attachment page');
    if (args.ocr !== undefined && typeof args.ocr !== 'boolean') throw new ConnectorError(400, 'Invalid attachment OCR option');
    // User OAuth obtains metadata from the message. attachments.get requires a Chat app token.
    const parent = await call(id);
    const file = parent.attachment?.find(item => item.name === ref);
    if (!file) throw new ConnectorError(404, 'Chat attachment was not found on this message');
    if (file.driveDataRef || file.source === 'DRIVE_FILE') {
      return driveAttachment(call, file, { ...args, offset, page }, parseAttachment);
    }
    const media = resource(file.attachmentDataRef?.resourceName, /^[\w.+=-]+(?:\/[\w.+=-]+)*$/, 'attachment media reference');
    if (media.split('/').some(part => part === '.' || part === '..')) throw new ConnectorError(422, 'Invalid provider media reference');
    const mediaPath = media.split('/').map(encodeURIComponent).join('/');
    const bytes = await call('media/' + mediaPath, { alt: 'media' });
    if (!Buffer.isBuffer(bytes) || bytes.length > maxAttachment) throw new ConnectorError(413, 'Chat attachment exceeds the 4 MiB read limit');
    return readAttachment({ name: file.contentName ?? 'attachment', mediaType: file.contentType, bytes },
      { ...args, offset, page }, parseAttachment, 'chat message');
  }
  throw new ConnectorError(403, 'Unsupported Google Chat read action');
}
