import type { SessionEvent } from '../../../../packages/runtime/session.mjs';
import { answerParts } from './answer-parts.mjs';
import { buildTranscript, callsTools, STEER_SOURCE, textOf } from './projection.mjs';
import { PUBLISH_PART } from './published-answer.mjs';

export type Highlight = { text: string; match?: true };
export interface SearchHit {
  title?: Highlight[];
  excerpt?: Highlight[][];
  branchId?: string;
  messageId?: number;
}

export function searchPattern(query: string) {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
}

export function windowAround(text: string, pattern: RegExp, context: number, before = context): Highlight[] {
  const matches = text.matchAll(pattern);
  const first = matches.next().value;
  if (!first) return [{ text: text.length > context * 2 ? text.slice(0, context * 2) + '…' : text }];
  const start = Math.max(0, first.index - before);
  const end = Math.min(text.length, first.index + first[0].length + context);
  const parts: Highlight[] = [];
  let index = start;
  if (start) parts.push({ text: '…' });
  function append(match: RegExpMatchArray & { index: number }) {
    if (match.index > index) parts.push({ text: text.slice(index, match.index) });
    index = Math.min(end, match.index + match[0].length);
    parts.push({ text: text.slice(match.index, index), match: true });
  }
  append(first);
  for (const match of matches) {
    if (match.index >= end) break;
    append(match);
  }
  if (index < end) parts.push({ text: text.slice(index, end) });
  if (end < text.length) parts.push({ text: '…' });
  return parts;
}

export function searchableMessages(events: readonly SessionEvent[]): { id: number; time: number; role: 'user' | 'assistant'; text: string }[] {
  // Use the visible answer, including any committed prefix on stopped turns.
  const published = new Map<number, string>();
  if (events.some(event => event.type === 'tool/call' && event.data.name === PUBLISH_PART)) {
    for (const row of buildTranscript(events, { busy: true }).rows) {
      if (row.role === 'assistant' && row.publishedParts) published.set(row.id, row.text);
    }
  }
  return events.flatMap<{ id: number; time: number; role: 'user' | 'assistant'; text: string }>(event => {
    if (event.type === 'user/message' && (event.data.source.kind === 'user' || event.data.source.kind === STEER_SOURCE)) {
      return [{ id: event.seq, time: event.time, role: 'user' as const, text: textOf(event.data) }];
    }
    const answer = published.get(event.seq) ?? (event.type === 'assistant/message' && !callsTools(event.data.message)
      ? textOf(event.data.message) : undefined);
    if (answer !== undefined) {
      // Remove the structured widget program from user-visible prose search.
      const prose = answerParts(answer, false).filter(part => part.kind === 'markdown');
      return [{ id: event.seq, time: event.time, role: 'assistant' as const, text: prose.map(part => part.text).join('') }];
    }
    return [];
  });
}

export function findExcerpt(text: string, pattern: RegExp) {
  if (text.search(pattern) < 0) return;
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex(line => line.search(pattern) >= 0);
  if (at < 0) return;
  const excerpt = lines.slice(Math.max(0, at - 3), at + 4).filter(line => line.trim());
  // Keep late matches near the start of a one-paragraph preview's three-line clamp.
  return excerpt.map(line => windowAround(line, pattern, 56, excerpt.length === 1 ? 20 : 56));
}
