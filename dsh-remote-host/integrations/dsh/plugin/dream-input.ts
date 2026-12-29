import { digest } from './dream-project.js';
import type { Session } from './host-types.js';

export type Message = {
  role?: string; source?: { kind?: string };
  content?: { type: string; text?: string }[];
};
export interface LiveEvent {
  type: string; seq: number; time: number; surfaceOp?: unknown; sourceEventSeqs?: number[];
  data?: Message & {
    message?: Message; interrupted?: boolean;
    stream?: { chunk?: { type?: string; reason?: { kind?: string } } }[];
  };
}

// Exclude whole messages containing credential shapes, not discussions of
// token usage or placeholders. Scrub locations and code from otherwise useful prose.
const sensitive = [
  /(?:password|passwd|passphrase|authorization|cookie|credential|private[ _-]?key|access[ _-]?key|api[ _-]?key|secret|token|密码|口令|密钥|令牌|验证码|私钥|凭证)["']?\s*(?:[:：=]|\bis\b|是|为)/i,
  /\bbearer\s+\S|-----BEGIN .*PRIVATE KEY|\b(?:password|passwd|api[_-]?key|secret|token)\s+[a-z0-9_-]{12,}|密码\s*\w|私钥内容|保密|不要记住|do not remember/i,
  /(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ)[a-z0-9_-]{8,}|[a-z0-9_+/=-]{40,}/i,
  /<\/?(?:system|developer|assistant|tool|think|reasoning|analysis|dream|fairy[-_]dream)|\[system\]|^Agent .+ sent a message:|^Fairy .+ delegated this task/im,
];
const code = /(?:^|\s)(?:import|export|def|class|function|const|let|var|package|interface|struct|return)\s+[\w*{]+|[{};]|=>|\w\(|^(?:#include|diff --git|@@|[+\-]{3}|\$ |#!|<\/?\w+)|\w\s*(?:=|:=)\s*\S/i;
const location = /[a-z]+:\/\/[^\s)\]，。]+|(?:[a-z]:[\\/]|\\\\|~\/|\/(?:users|home|private|var|tmp|opt|etc|volumes)\/|(?<![\w}])\/(?=[\w.]))[^\s)\]，。]+/gi;
const contact = /\b[\w.+-]{1,128}@[\w.-]+|(?:\d[ ().+-]*){10,}/g;

function prose(text: string, token: string) {
  if (!text || text.length > 100_000 || text.includes(token) || sensitive.some(pattern => pattern.test(text))) return '';
  const plain = text
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*(?:`|(?=\n)|$)/g, ' ')
    .replace(location, ' ').replace(contact, ' ')
    .split('\n').map(line => line.trim())
    .filter(line => line && !code.test(line.replace(/\{[a-z_][a-z0-9_]*\}/gi, '')))
    .join('\n');
  return plain.slice(0, 12000).replace(/[\uD800-\uDFFF]/gu, '');
}

export function visibleProse(message: Message | undefined, user: boolean, token: string) {
  if (message?.role !== (user ? 'user' : 'assistant') || message.source?.kind !== (user ? 'user' : 'model')) return '';
  if (!Array.isArray(message.content) || message.content.some(block => block.type === 'tool-call')) return '';
  return prose(message.content.map(block => block.type === 'text' ? block.text : '').join(''), token);
}

export function input(session: Session, event: LiveEvent, token: string) {
  if (event.surfaceOp !== 'append' || event.sourceEventSeqs?.length || event.seq < (session.firstLiveSeq ?? 0)) return;
  const user = event.type === 'user/message';
  if (!user && (event.type !== 'assistant/message' || event.data?.interrupted)) return;
  const message = user ? event.data : event.data?.message;
  const finish = event.data?.stream?.at(-1)?.chunk;
  if (finish?.type === 'finish' && finish.reason?.kind !== 'stop') return;
  const text = visibleProse(message, user, token);
  if (!text) return;
  return { threadId: session.id, messageId: event.seq, at: event.time, user: user ? text : '', assistant: user ? '' : text };
}

export function envelope(entry: NonNullable<ReturnType<typeof input>>, device: string, scope: string) {
  const eventId = digest(JSON.stringify([device, entry.threadId, entry.messageId]));
  return { ...entry, scope, eventId };
}
