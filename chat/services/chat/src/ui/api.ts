import { currentText } from './i18n';
import { chatText } from './locale-text';

export type ChatFile = { id: string; name: string; filename?: string; bytes: number; mediaType: string; indexStatus?: 'processing' | 'ready' | 'partial' | 'failed'; indexError?: string };
export type ResourceScope = 'chat' | 'project' | 'personal';
export type ResourceFile = ChatFile & {
  resourceId: string;
  revisionId: string;
  projectId?: string;
  projectIds?: string[];
  coverage?: { through: number; total: number; unit: string };
  threadId?: string;
  branchId?: string;
  messageId?: number;
  location?: string;
  excerpt?: string;
  downloadUrl?: string;
  previewUrl?: string;
};
export type ResourcePage = { files: ResourceFile[]; nextOffset: number | null };
export type Highlight = { text: string; match?: true };
export type SearchType = 'exact_text' | 'semantic';
export type ThreadPage = { items: Thread[]; next: number | null; searchRevision: number; search_type?: SearchType; incomplete?: boolean };
export type { AiSearchResult, AiSearchStep, AiSource } from '../host/ai-search.mjs';

export interface Branch {
  id: string;
  title: string;
  parentId?: string;
  mode?: 'edit' | 'regenerate';
  throughVersion?: number;
}

export interface Thread {
  id: string;
  searchRevision: number;
  title: string;
  lastCompletedAt: number | null;
  collectionId: string | null;
  archived: boolean;
  pinned?: boolean;
  // The branches the user opened, most recent first.
  visitedBranches?: string[];
  hit?: { title?: Highlight[]; excerpt?: Highlight[][]; branchId?: string; messageId?: number };
  branches: Branch[];
}

// The card of a scheduled task that the conversation created, edited, or deleted.
export interface ScheduleCard {
  id: string;
  action: 'created' | 'edited' | 'deleted';
  name: string;
  prompt: string;
  target: { kind: 'new_chat'; title: string; organization: 'none' | 'group' | 'project'; collectionId?: string }
    | { kind: 'thread'; threadId: string } | { kind: 'ambient'; assistantId: string } | null;
  schedule: { frequency: 'once' | 'daily' | 'weekly'; timeZone: string; time: string; date?: string; weekdays?: number[] } | null;
  nextRunAt: string | null;
  enabled: boolean;
}

export interface Collection {
  id: string;
  name: string;
  description: string;
  kind: 'project' | 'group';
}

export interface Selection {
  threadId: string;
  branchId: string;
}

interface Option {
  id: string;
  name: string;
}

interface Model extends Option {
  provider?: string;
  efforts: Option[];
  defaultEffort: string | null;
}

export interface ModelCatalog {
  models: Model[];
  defaultModel: string;
}

export interface ModelChoice {
  model: string;
  effort: string;
}

export function availableChoice(catalog: ModelCatalog | null, choice?: ModelChoice | null): ModelChoice | undefined {
  if (!choice) return;
  const model = catalog?.models.find(item => item.id === choice.model);
  if (model) return { model: model.id, effort: model.efforts.find(item => item.id === choice.effort)?.id ?? model.defaultEffort ?? '' };
}

export type Outcome = 'completed' | 'failed' | 'stopped' | 'interrupted' | 'limited' | 'blocked';

export type MessageRow = { id: number; text: string; time?: number; boundary?: number } & (
  | { role: 'user'; canEdit: boolean; files?: ChatFile[]; artifacts?: RowArtifact[]; steering?: true; chatReferences?: import('../host/history-sources.mjs').HistorySource[] }
  | { role: 'assistant'; continuationOf?: number; publishedParts?: number[]; partial?: true; canRegenerate: boolean; canFork?: true; savedMemory?: string; historySources?: import('../host/history-sources.mjs').HistorySource[]; checks?: import('../host/answer-checks.mjs').AnswerCheck[] }
);

interface ToolRow {
  id: number;
  role: 'tool';
  activity: import('../host/projection.mjs').ToolActivity;
  description: string;
  status: 'running' | 'failed' | 'completed';
}

interface WorkRow {
  id: number;
  role: 'work';
  items: (ToolRow | { id: number; role: 'progress'; text: string })[];
  draft: string | null;
  active: boolean;
  durationMs: number | null;
}

export interface ChatQuestion {
  id: string;
  prompt: string;
  choices: string[];
  multiple: boolean;
  confirmation?: boolean;
}

export interface QuestionResponse {
  answers: { id: string; selected: string[]; custom?: string }[];
}

interface Interaction {
  id: string;
  kind: 'question';
  questions: ChatQuestion[];
}

export type ArtifactCard = { kind: 'document'; id: string; revisionId: string; title?: string }
  | { kind: 'email_draft'; accountId: string; draftId: string; title?: string };
// An artifact a sent message shows. A document names the version that was attached.
export type RowArtifact = { kind: 'document'; id: string; revisionId?: string; title?: string }
  | { kind: 'email_draft'; accountId: string; draftId: string; title?: string };
// An artifact a message carries: the service reads it when the message is sent.
export type SentArtifact = { kind: 'document' | 'file'; id: string; title?: string }
  | { kind: 'email_draft'; accountId: string; draftId: string; title?: string };
// An artifact the user attached from its link, waiting with the message. One that no longer exists keeps the message
// from being sent until it is removed.
export type DraftArtifact = ({ kind: 'document' | 'file'; id: string } |
  { kind: 'email_draft'; accountId: string; draftId: string }) & { title?: string; unavailable?: true };

export interface Snapshot {
  version: number;
  answerId?: number;
  draftOwner?: number;
  title: string;
  rows: (MessageRow | WorkRow | { id: number; role: 'delivery'; files: ChatFile[] } |
    { id: number; role: 'tables' } | { id: number; role: 'artifact'; artifact: ArtifactCard; settledFor?: number }
    | { id: number; role: 'save-error'; title: string; settledFor?: number }
  | { id: number; role: 'scheduled'; task: ScheduleCard })[];
  before: number | null;
  replaceFrom?: number;
  queued: { id: string; text: string; files: ChatFile[]; artifacts?: RowArtifact[] }[];
  steering: { id: string; text: string; files: ChatFile[]; artifacts?: RowArtifact[] }[];
  canSteer: boolean;
  interactions: Interaction[];
  busy: boolean;
  reasoning: boolean;
  canStop: boolean;
  draft: string | null;
  outcome: Outcome | null;
  limitedTurn: number | null;
  continueTurn?: number | null;
  retryTurn: number | null;
  model?: string;
  reasoningEffort?: string;
}

export interface TranscriptPage {
  rows: Snapshot['rows'];
  before: number | null;
  after: number | null;
}

export interface ForkResult {
  thread: Thread;
  branchId: string;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : currentText(chatText.chatIsUnavailable);
}

class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// A lost response may have followed an accepted write. Only offer to resend
// when the service explicitly rejects the request as temporarily unavailable.
export function canRetryRequest(error: unknown): boolean {
  return error instanceof RequestError && (error.status === 429 || error.status === 503);
}

export async function request<T>(path: string, input?: object, method = input === undefined ? 'GET' : 'POST', signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method, signal, ...(input === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }),
  });
  if (response.status === 204) return undefined as T;
  if (response.ok) return response.json();
  const data = await response.json().catch(() => null);
  throw new RequestError(response.status, data?.error || currentText(chatText.chatIsUnavailable));
}

export function readDraft(key: string): { text: string; files: ChatFile[]; artifacts: DraftArtifact[] } {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (saved && typeof saved.text === 'string' && Array.isArray(saved.files)) {
      return { text: saved.text, files: saved.files, artifacts: Array.isArray(saved.artifacts) ? saved.artifacts : [] };
    }
  } catch {}
  return { text: '', files: [], artifacts: [] };
}

export function storeDraft(key: string, text: string, files: ChatFile[], artifacts: DraftArtifact[] = []) {
  try {
    if (text || files.length || artifacts.length) localStorage.setItem(key, JSON.stringify({ text, files, artifacts }));
    else localStorage.removeItem(key);
  } catch {}
}
