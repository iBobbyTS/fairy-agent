import type { ArtifactCard } from './attached-artifacts.mjs';

// A message of one branch that carries a file or a document.
export interface ArtifactUse {
  messageId: number;
  at: number;
}

// A chat that carries a file or a document, at the message of it that comes last.
export type ChatUse = ArtifactUse & { threadId: string; title: string; archived: boolean; branchId: string };
// What the Chat threads are searched by: the chats that carry a document, or any version of a file.
export type ChatsUsing = (target: { kind: 'document' | 'file'; id: string }, signal: AbortSignal) => Promise<ChatUse[]>;

type CarryingRow = { id: number; role: string; fileIds?: string[]; artifacts?: ArtifactCard[]; artifact?: ArtifactCard };

export const fileKey = (id: string) => 'file:' + id;
export const documentKey = (id: string) => 'document:' + id;

// What the transcript of a branch carries, each file and document at the message that carries it last. A file is carried
// by the user message it is attached to, and a document by the user message it is attached to and by the card an answer
// delivers. A file an answer delivers is shown with that answer, and has no message of its own to be found by.
export function lastUses(rows: readonly CarryingRow[], time: (id: number) => number | undefined): Map<string, ArtifactUse> {
  const uses = new Map<string, ArtifactUse>();
  const carried = (key: string, row: CarryingRow) => uses.set(key, { messageId: row.id, at: time(row.id) ?? 0 });
  for (const row of rows) {
    const card = row.artifact;
    if (row.role === 'user') {
      for (const id of row.fileIds ?? []) carried(fileKey(id), row);
      for (const attached of row.artifacts ?? []) if (attached.kind === 'document') carried(documentKey(attached.id), row);
    } else if (card?.kind === 'document') carried(documentKey(card.id), row);
  }
  return uses;
}

// The use that comes last. Of two at one time, as a message that several branches of a chat inherited, the one given last.
export function newest(uses: readonly (ArtifactUse | undefined)[]): ArtifactUse | undefined {
  let last: ArtifactUse | undefined;
  for (const use of uses) if (use && (!last || use.at >= last.at)) last = use;
  return last;
}
