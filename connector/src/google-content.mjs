const clip = (value, size) => typeof value === 'string' ? value.slice(0, size) : '';
const header = (value, key) => value.payload?.headers?.find(item => item.name.toLowerCase() === key)?.value ?? '';

function mailText(part, type) {
  if (!part || part.filename) return '';
  if (part.mimeType === type && part.body?.data) {
    return Buffer.from(part.body.data.slice(0, 48_000), 'base64url').toString('utf8');
  }
  if (!part.mimeType?.startsWith('multipart/')) return '';
  return (part.parts ?? []).map(item => mailText(item, type)).filter(Boolean).join('\n').slice(0, 12_000);
}

function mailBody(value) {
  const plain = mailText(value.payload, 'text/plain');
  if (plain) return { body: clip(plain, 12_000), bodyFormat: 'text' };
  const html = mailText(value.payload, 'text/html');
  if (html) return { body: clip(html, 12_000), bodyFormat: 'html' };
  return { body: clip(value.snippet, 12_000), bodyFormat: 'snippet' };
}

export function gmailMessage(value, contents = false) {
  const time = Number(value.internalDate);
  return {
    id: value.id, threadId: value.threadId, subject: clip(header(value, 'subject'), 512),
    from: clip(header(value, 'from'), 320), preview: clip(value.snippet, 512),
    receivedDateTime: Number.isFinite(time) && time > 0 && time <= 8.64e15 ? new Date(time).toISOString() : null,
    ...(contents && mailBody(value)),
  };
}

export function chatMessage(value, space) {
  return {
    id: value.name, messageId: value.name, space: space.name, conversationId: space.name, spaceName: clip(space.displayName, 256), spaceType: space.spaceType,
    thread: value.thread?.name, threadId: value.thread?.name, sender: value.sender?.name, senderType: value.sender?.type,
    createdAt: value.createTime, text: clip(value.text, 16_000),
  };
}
