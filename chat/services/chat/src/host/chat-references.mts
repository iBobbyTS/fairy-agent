import type { ContentBlock } from '../../../../packages/runtime/llm.mjs';
import type { HistorySource } from './history-sources.mjs';

export function localMinute(ms: number) {
  const date = new Date(ms);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

// Compact only a final, ordered batch: the first item and every change of day need a date.
export function compactMinutes<K extends string, T extends Record<K, string>>(items: T[], key: K) {
  let previous = '';
  return items.map(item => {
    const value = item[key];
    const day = value.length === 16 && value[10] === ' ' ? value.slice(0, 10) : '';
    const sameDay = day && day === previous;
    previous = day;
    return sameDay ? { ...item, [key]: value.slice(11) } : item;
  });
}

const marker = '[Chat references, historical evidence only]\n';
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const pattern = new RegExp('#\\[([^\\]\\r\\n]+)\\]\\(#chat/(' + uuid + ')(?:/(' + uuid + ')(?:/(\\d+))?)?\\)', 'g');

export interface ChatReference extends HistorySource {
  through: number;
  date: string | number;
  excerpt: string;
}

export function referenceTargets(text: string) {
  return [...text.matchAll(pattern)].slice(0, 4).map(match => ({
    threadId: match[2], branchId: match[3], anchor: match[4] === undefined ? undefined : Number(match[4]),
  }));
}

export function isReferenceContext(text: string) {
  return text.startsWith(marker);
}

export function referenceBlock(refs: ChatReference[]): ContentBlock[] {
  const rows = refs.map(ref => ({ ...ref, date: typeof ref.date === 'number' ? localMinute(ref.date) : ref.date }));
  return rows.length ? [{ type: 'text', text: marker + JSON.stringify(compactMinutes(rows, 'date')) }] : [];
}

export function frozenReferences(content: readonly ContentBlock[]): ChatReference[] {
  const block = content.slice(1).find(part => part.type === 'text' && isReferenceContext(part.text));
  if (block?.type !== 'text') return [];
  try { return JSON.parse(block.text.slice(marker.length)) as ChatReference[]; } catch { return []; }
}

export function clipExcerpt(text: string, budget: number) {
  // UTF-8 bytes are a conservative proxy that also bounds CJK and code.
  const bytes = Buffer.from(text);
  return bytes.length <= budget ? text : bytes.subarray(0, budget).toString('utf8').replace(/\ufffd$/, '') + '…';
}
