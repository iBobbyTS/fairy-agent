import { ConnectorError } from './graph.mjs';
import { attachmentBytes, mailBodyPage, mailId, maxAttachment, plainMail } from './mail-read.mjs';

const summaryFields = 'id,subject,receivedDateTime,from,bodyPreview,webLink,conversationId,hasAttachments,isRead,isDraft';
const attachmentFields = 'id,name,contentType,size,isInline';

const odata = value => "'" + value.replaceAll("'", "''") + "'";
function literal(value) {
  const text = value.replaceAll('\\', ' ').replaceAll('"', ' ').trim();
  return /^[\p{L}\p{N}_@.+-]+$/u.test(text) && !/^(AND|OR|NOT|NEAR|ONEAR|XRANK)$/.test(text)
    ? text : '"' + text + '"';
}

export function outlookMailReader(call, summary) {
  const path = id => 'me/messages/' + mailId(id);
  function project(value) {
    return { ...summary(value), ...(value.isDraft && { draftId: value.id }), threadId: value.conversationId, hasAttachments: value.hasAttachments === true, unread: value.isRead === false };
  }

  async function attachments(id) {
    const result = await call(path(id) + '/attachments?$select=' + attachmentFields);
    return { items: (result.value ?? []).map(value => ({
      id: value.id, name: value.name, mediaType: value.contentType, size: value.size, inline: value.isInline === true,
      type: value['@odata.type']?.split('.').at(-1),
    })), more: Boolean(result['@odata.nextLink']) };
  }

  function body(value, offset, files) {
    return { ...project(value), ...mailBodyPage(plainMail(value.body?.content, value.body?.contentType?.toLowerCase()), offset),
      bodyFormat: 'text', attachments: files.items, attachmentsTruncated: files.more };
  }

  return {
    async list({ query, from, subject, after, before, folder, unread, hasAttachment, size, cursor, legacyQuery }) {
      const target = folder ? 'me/mailFolders/' + folder[1] + '/messages' : 'me/messages';
      const params = new URLSearchParams({ $top: String(size), $select: summaryFields });
      if (folder?.[1] === 'drafts' && !legacyQuery && !query && !from && !subject && !after && !before &&
          unread === undefined && hasAttachment === undefined) {
        params.set('$orderby', 'lastModifiedDateTime desc');
      } else if (legacyQuery || query || from || subject) {
        const received = (time, operator, shift = 0) => 'received' + operator + new Date(Date.parse(time) + shift).toISOString().slice(0, 10);
        const search = legacyQuery || [
          query && literal(query), from && 'from:' + literal(from), subject && 'subject:' + literal(subject),
          after && received(after, '>=', -86400000), before && received(before, '<=', 86400000),
          hasAttachment !== undefined && 'hasAttachment:' + hasAttachment,
        ].filter(Boolean).join(' AND ');
        params.set('$search', '"' + search.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"');
      } else {
        const filters = [after ? 'receivedDateTime ge ' + after : 'receivedDateTime ge 1900-01-01T00:00:00Z',
          before && 'receivedDateTime lt ' + before, unread !== undefined && 'isRead eq ' + !unread,
          hasAttachment !== undefined && 'hasAttachments eq ' + hasAttachment];
        params.set('$filter', filters.filter(Boolean).join(' and '));
        params.set('$orderby', 'receivedDateTime desc');
      }
      const result = await call(cursor ?? target + '?' + params);
      return { messages: (result.value ?? []).filter(item => unread === undefined || item.isRead === !unread).map(project),
        next: result['@odata.nextLink'] };
    },
    async message(id, offset) {
      const value = await call(path(id) + '?$select=' + summaryFields + ',body');
      const files = offset === 0 && value.hasAttachments ? await attachments(id) : { items: [], more: false };
      return body(value, offset, files);
    },
    async thread(id, cursor) {
      const params = new URLSearchParams({ $select: summaryFields + ',body', $top: '4', $orderby: 'receivedDateTime desc',
        $filter: 'receivedDateTime ge 1900-01-01T00:00:00Z and conversationId eq ' + odata(id) });
      const result = await call(cursor ?? 'me/messages?' + params);
      return { messages: (result.value ?? []).map(item => ({ ...body(item, 0, { items: [], more: false }),
        attachments: undefined })).reverse(), next: result['@odata.nextLink'] };
    },
    async attachment(id, attachmentId) {
      const prefix = path(id) + '/attachments/' + mailId(attachmentId);
      const meta = await call(prefix + '?$select=' + attachmentFields);
      if (meta['@odata.type'] !== '#microsoft.graph.fileAttachment') {
        throw new ConnectorError(415, 'Only email file attachments can be read');
      }
      if (meta.size > maxAttachment) throw new ConnectorError(413, 'Mail attachment exceeds the 4 MiB read limit');
      const file = await call(prefix);
      return { name: file.name, mediaType: file.contentType, bytes: attachmentBytes(file.contentBytes) };
    },
  };
}
