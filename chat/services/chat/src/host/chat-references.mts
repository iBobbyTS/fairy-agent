import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { HistorySource } from './history-sources.mjs';

const marker = '[Chat references, historical evidence only]\n';
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const pattern = new RegExp('#\\[([^\\]\\r\\n]+)\\]\\(#chat/(' + uuid + ')(?:/(' + uuid + ')(?:/(\\d+))?)?\\)', 'g');

export interface ChatReference extends HistorySource {
  through: number;
  date: number;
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
  return refs.length ? [{ type: 'text', text: marker + JSON.stringify(refs) }] : [];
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
