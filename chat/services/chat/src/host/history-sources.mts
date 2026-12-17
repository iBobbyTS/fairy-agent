import { createHash } from 'node:crypto';

export interface HistorySource {
  id: string;
  title: string;
  threadId: string;
  branchId: string;
  messageId: number;
}

export function historySourceId(threadId: string, branchId: string, messageId: number) {
  return 'H-' + createHash('sha256').update(`${threadId}/${branchId}/${messageId}`).digest('hex').slice(0, 8);
}

export function historySources(value: unknown): HistorySource[] {
  if (!value || typeof value !== 'object' || !('kind' in value) || value.kind !== 'chat-history-sources' ||
      !('sources' in value) || !Array.isArray(value.sources)) return [];
  const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
  return value.sources.slice(0, 5).flatMap(source => {
    if (!source || typeof source.id !== 'string' || !/^H-[a-f0-9]{8}$/.test(source.id) ||
        typeof source.threadId !== 'string' || !uuid.test(source.threadId) ||
        typeof source.branchId !== 'string' || !uuid.test(source.branchId) ||
        typeof source.title !== 'string' || !Number.isSafeInteger(source.messageId) || source.messageId < 0) return [];
    const { id, title, threadId, branchId, messageId } = source;
    return [{ id, title, threadId, branchId, messageId }];
  });
}
