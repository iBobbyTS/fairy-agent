// In-page chat locations. A delegation result and a memory source both open a branch, with or without a message.
export type ChatLocation =
  | { kind: 'threads' }
  | { kind: 'project'; projectId: string }
  | { kind: 'thread'; threadId: string; branchId?: string; messageId?: number };

const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const projectPattern = new RegExp('^#chat/project/(' + uuid + ')$');
const threadPattern = new RegExp('^#chat/(' + uuid + ')(?:/(' + uuid + ')(?:/(\\d+))?)?$');

export function parseChatLocation(hash: string): ChatLocation | undefined {
  if (hash === '#chat') return { kind: 'threads' };
  const project = projectPattern.exec(hash);
  if (project) return { kind: 'project', projectId: project[1] };
  const thread = threadPattern.exec(hash);
  if (!thread) return undefined;
  const message = thread[3] === undefined ? undefined : Number(thread[3]);
  return { kind: 'thread', threadId: thread[1], ...(thread[2] ? { branchId: thread[2] } : {}),
    ...(message !== undefined && Number.isSafeInteger(message) ? { messageId: message } : {}) };
}

export type ThreadAnchor = { branchId: string; messageId?: number; order: string[]; record: boolean };

// A link that names a branch opens that branch even without a message. A located branch becomes the chat's default,
// which is what an unbranched delegation or scheduled run resolves later. The caller keeps any message anchor.
export function anchoredBranch(thread: { id: string; branches: { id: string }[] }, order: string[],
  location: { threadId: string; branchId?: string; messageId?: number }): ThreadAnchor | undefined {
  const branchId = location.branchId;
  if (thread.id !== location.threadId || !branchId || !thread.branches.some(branch => branch.id === branchId)) return undefined;
  // Restoring a chat without a recorded preference already records its first branch.
  const recorded = order.length ? order[0] === branchId : thread.branches[0]?.id === branchId;
  return { branchId, ...(location.messageId !== undefined ? { messageId: location.messageId } : {}),
    order: [branchId, ...order.filter(id => id !== branchId)], record: !recorded };
}

// One preference write per navigation, made after the branch the user actually landed on is known. An invalid
// branch keeps the stored preference: the restored branch is what the user sees, so nothing is rerouted.
export function recordsLanding(order: string[], anchor: ThreadAnchor | undefined): boolean {
  return order.length === 0 || Boolean(anchor?.record);
}
