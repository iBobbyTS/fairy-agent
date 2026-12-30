const clip = (value, size) => typeof value === 'string' ? value.slice(0, size) : '';
const header = (value, key) => value.payload?.headers?.find(item => item.name.toLowerCase() === key)?.value ?? '';

export function gmailMessage(value) {
  const time = Number(value.internalDate);
  return {
    id: value.id, threadId: value.threadId, subject: clip(header(value, 'subject'), 512),
    from: clip(header(value, 'from'), 320), preview: clip(value.snippet, 512),
    receivedDateTime: Number.isFinite(time) && time > 0 && time <= 8.64e15 ? new Date(time).toISOString() : null,
  };
}

export function chatMessage(value, space) {
  return {
    messageId: value.name, conversationId: space.name, spaceName: clip(space.displayName, 256), spaceType: space.spaceType,
    threadId: value.thread?.name, sender: value.sender?.name, senderType: value.sender?.type,
    createdAt: value.createTime, text: clip(value.text, 16_000),
  };
}
