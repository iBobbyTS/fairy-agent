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
  /(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ)[a-z0-9_-]{8,}/i,
  /<\/?(?:system|developer|assistant|tool|think|reasoning|analysis|dream|fairy[-_]dream)|\[system\]|^Agent .+ sent a message:|^Fairy .+ delegated this task|code:unit:(?:local|git):|Ambient Dream evidence:|仅当前 Code 项目的最新 Dream/im,
];
const opaque = /[a-z0-9_+/=-]{40,}/i;
const command = /^(?:git|npm|pnpm|yarn|curl|python3?|node)\s|^(?:select|insert|update|delete)\s+\S.*\s(?:from|into|set)\s/i;
const code = /(?:^|\s)(?:import|export|def|class|function|const|let|var|package|interface|struct|return)\s+[\w*{]+|[{}]|=>|^\s*(?:[\w$.]+\([^)]*\)\s*;?\s*$|(?:console\.log|print|printf)\()|^(?:#include|diff --git|@@|[+\-]{3}|\$ |#!|<\/?\w+)|\w\s*(?:=|:=)\s*\S/i;
const location = /[a-z]+:\/\/[^\s)\]，。]+|(?:[a-z]:[\\/]|\\\\|~\/|\/(?:users|home|private|var|tmp|opt|etc|volumes)\/|(?<![\w}])\/(?=[\w.]))[^\s)\]，。]+/gi;
const contact = /\b[\w.+-]{1,128}@[\w.-]+|(?:\d[ ().+-]*){10,}/g;

// Recover navigation only from the final answer, never from file reads or a repository scan.
// DSH links include absolute destinations. Keep only a validated suffix below the session root.
function navigation(value: string, root: string) {
  const base = root.replaceAll('\\', '/').replace(/\/$/, '');
  let path = value.replaceAll('\\', '/').replace(/#L\d+(?:-L?\d+)?$/, '');
  if (base && path.startsWith(base + '/')) path = path.slice(base.length + 1);
  path = path.replace(/^\.\//, '');
  if (path.length > 200 || !path.includes('/')) return '';
  return path.replace(/\/$/, '').split('/').every(segment => /^[\p{L}\d_-][\p{L}\d_.-]*$/u.test(segment))
    ? path : '';
}

function prose(text: string, token: string, root?: string, injected?: string) {
  if (!text || text.includes('\0') || text.length > 100_000 || text.includes(token) || sensitive.some(pattern => pattern.test(text))) return '';
  if (injected) text = text.replaceAll(injected, ' ');
  const visible = text
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, ' ')
    .replace(/`([^`\n]*)(`|(?=\n)|$)/g, (_, value, closed) => root !== undefined && closed ? navigation(value, root) || ' ' : ' ')
    .replace(/\[([^\[\]\n]*)\]\(<?([^<>\n)]*)>?\)/g, (_, label, target) =>
      (root !== undefined && navigation(target, root)) || label);
  // Check long opaque values after reducing file links, but before scrubbing contacts.
  if (opaque.test(visible)) return '';
  const plain = visible.replace(location, ' ').replace(contact, ' ')
    .split('\n').map(line => line.trim())
    .filter(line => line && !command.test(line) && !code.test(line.replace(/\{[a-z_][a-z0-9_]*\}/gi, '')))
    .join('\n');
  if (plain.includes(token)) return '';
  return Array.from(plain).slice(0, 65_536).join('').replace(/[\uD800-\uDFFF]/gu, '');
}

export function visibleProse(message: Message | undefined, user: boolean, token: string, root = '', injected?: string) {
  if (message?.role !== (user ? 'user' : 'assistant') || message.source?.kind !== (user ? 'user' : 'model')) return '';
  if (!Array.isArray(message.content) || message.content.some(block => block.type === 'tool-call')) return '';
  const text = message.content.map(block => block.type === 'text' ? block.text : '').join('');
  return user ? prose(text, token) : prose(text, token, root, injected);
}

export function input(session: Session, event: LiveEvent, token: string, injected?: string) {
  if (event.surfaceOp !== 'append' || event.sourceEventSeqs?.length || event.seq < (session.firstLiveSeq ?? 0)) return;
  const user = event.type === 'user/message';
  if (!user && (event.type !== 'assistant/message' || event.data?.interrupted)) return;
  const message = user ? event.data : event.data?.message;
  if (event.data?.stream?.some(({ chunk }) => chunk?.type === 'finish' && chunk.reason?.kind !== 'stop')) return;
  const text = visibleProse(message, user, token, session.header?.cwd, injected);
  if (!text) return;
  return { threadId: session.id, messageId: event.seq, at: event.time, user: user ? text : '', assistant: user ? '' : text };
}

export function envelope(entry: NonNullable<ReturnType<typeof input>>, device: string, scope: string) {
  const eventId = digest(JSON.stringify([device, entry.threadId, entry.messageId]));
  return { ...entry, scope, eventId };
}
