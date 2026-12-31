import type { SessionEvent } from '../../../../packages/runtime/session.mjs';
import type { AssistantMessage } from '../../../../packages/runtime/llm.mjs';
import type { DreamEvent } from './dream-client.mjs';
import type { DreamJournal } from './dream-journal.mjs';
import { callsTools, CONTINUE_SOURCE, PREFERENCES_TOOL, STEER_SOURCE, textOf } from './projection.mjs';
import { PublishedAnswer } from './published-answer.mjs';

import { hasCredential, memoryControl, safeProse, topicRequest } from '../../../../packages/runtime/memory.mjs';
export { hasCredential, isTopicText, memoryChange, memoryGuide, preferenceRequest, safeDreamText, safeProse, topicRequest } from '../../../../packages/runtime/memory.mjs';

function ingestionText(prose: string) {
  return Array.from(prose.slice(0, 2 * 65_536)).slice(0, 65_536).join('').toWellFormed();
}

export function memoryText(text: string) {
  return ingestionText(safeProse(text));
}

export const answerSummaryLimit = 320;

export function isSafeAnswer(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.isWellFormed() && !value.includes('\0') && safeProse(value) === value;
}

// String.length counts UTF-16 code units. Reject rather than truncate a qualification.
export function isAnswerSummary(value: unknown): boolean {
  return typeof value === 'string' && value.length <= answerSummaryLimit && isSafeAnswer(value);
}

// Only the exact filtered Final may exceed the generated-summary limit.
export function isSummaryResult(value: unknown, answer: string): value is string {
  return isAnswerSummary(value) || (value === answer && isSafeAnswer(answer));
}

// Sanitize before clipping so a credential near the end excludes the entire question.
export function memoryQuery(text: string) {
  if (memoryControl(text)) return;
  const prose = safeProse(text).toWellFormed();
  return Array.from(prose).slice(0, 800).join('').trim() || undefined;
}

// Listen only during this submitted turn. No transcript replay, injected headers, attachments,
// tool messages, reasoning, stream drafts or unfinished answers can enter the journal.
export function captureTurn(journal: Pick<DreamJournal, 'user' | 'ingest'>, threadId: string, branchId: string,
  message: string, scheduled: boolean,
  summarize?: (input: DreamEvent, message: AssistantMessage, scheduled: boolean,
    finish?: (summary?: string) => void) => void) {
  const events: DreamEvent[] = [];
  let answer = '';
  let privateTurn = false;
  let managingMemory = false;
  let final: AssistantMessage | undefined;
  let published = new PublishedAnswer();
  return (event: SessionEvent) => {
    const { type, data, seq, time } = event;
    if (type === 'tool/call' && data.name === PREFERENCES_TOOL) managingMemory = true;
    if (managingMemory) return;
    if (events.length) published.observe(event);
    if (type === 'user/message') {
      const source = data.source.kind;
      if (source !== STEER_SOURCE && (data.id !== message || (source !== 'user' && source !== CONTINUE_SOURCE))) return;
      const raw = source === CONTINUE_SOURCE ? '' : textOf(data);
      // Never reintroduce forgotten data via recency, summaries or an echoed tool result.
      if (memoryControl(raw) || topicRequest(raw)) {
        managingMemory = true;
        return;
      }
      const prose = safeProse(raw);
      // A reply may repeat a submitted credential without the identifying label.
      if (!prose && hasCredential(raw)) privateTurn = true;
      const user = ingestionText(prose);
      const input = { threadId, branchId, eventId: data.id, messageId: Number(seq), at: time, user, assistant: '' };
      events.push(input);
      answer = '';
      published = new PublishedAnswer();
      final = undefined;
      // The local recent excerpt needs the true tail even beyond the separate ingestion limit.
      if (!scheduled && user) journal.user({ ...input, user: prose });
    } else if (type === 'assistant/message' && events.length) {
      answer = privateTurn || data.interrupted || callsTools(data.message) ? '' : safeProse(published.merge(textOf(data.message)).text);
      final = data.message;
    } else if (type === 'turn/end' && events.length) {
      const last = events.pop()!;
      for (const input of events.splice(0)) if (input.user) journal.ingest(input);
      if (!last.user) return;
      if (data.reason.kind !== 'completed' || !final || !answer) {
        journal.ingest(last);
        return;
      }
      if (isAnswerSummary(answer)) last.assistant = answer;
      // Persist just the question while generation is pending; keep the fallback in memory.
      const finish = journal.ingest(last, summarize && !last.assistant ? answer : undefined);
      if (!scheduled || !last.assistant) summarize?.({ ...last, assistant: answer }, final, scheduled, finish);
    }
  };
}
