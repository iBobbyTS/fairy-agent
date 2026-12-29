const reference = /#\[([^\]\r\n]+)\]\(#chat\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\/([a-f0-9-]{36})(?:\/(\d+))?)?\)/g;

// A body hit names its branch and message; a title hit names the branch it means so a later branch cannot take its place.
export function chatReference(title: string, id: string, branchId?: string, messageId?: number) {
  const label = title.replace(/[\[\]\r\n]+/g, ' ').trim() || 'Chat';
  const branch = branchId ? '/' + branchId + (messageId === undefined ? '' : '/' + messageId) : '';
  return '#[' + label + '](#chat/' + id + branch + ')';
}

// A body hit names its own branch and message. A title hit names the chat's default branch: the branch the user
// opened last, else the original. This matches the Host's ThreadStore.defaultBranch contract.
export function referencePoint(thread: { branches: { id: string }[]; visitedBranches?: string[];
  hit?: { branchId?: string; messageId?: number } }) {
  if (thread.hit?.branchId) return { branchId: thread.hit.branchId, messageId: thread.hit.messageId };
  const visited = thread.visitedBranches?.[0];
  return { branchId: thread.branches.find(branch => branch.id === visited)?.id ?? thread.branches[0]?.id,
    messageId: undefined };
}

export function splitChatReferences(text: string) {
  const result: { text: string; threadId?: string; branchId?: string; messageId?: string }[] = [];
  let start = 0;
  for (const match of text.matchAll(reference)) {
    result.push({ text: text.slice(start, match.index) }, { text: '#' + match[1], threadId: match[2], branchId: match[3], messageId: match[4] });
    start = match.index + match[0].length;
  }
  result.push({ text: text.slice(start) });
  return result;
}

export function referenceQuery(text: string, cursor: number) {
  const prefix = text.slice(0, cursor);
  const found = /(?:^|\s)#(?!\s)([^#[\]\r\n()]{0,120})$/.exec(prefix);
  if (!found) return;
  return { start: cursor - found[1].length - 1, end: cursor, query: found[1].trim() };
}

export function referenceHref(reference: { threadId?: string; branchId?: string; messageId?: string },
  frozen: { threadId: string; branchId: string; messageId: number }[] = []) {
  const match = frozen.find(item => item.threadId === reference.threadId &&
    (!reference.branchId || item.branchId === reference.branchId) &&
    (reference.messageId === undefined || item.messageId === Number(reference.messageId)));
  const target = match ?? reference;
  return '#chat/' + target.threadId + (target.branchId
    ? '/' + target.branchId + (target.messageId !== undefined ? '/' + target.messageId : '') : '');
}
