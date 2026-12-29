import { frozenReferences, isReferenceContext } from './chat-references.mjs';
import { frozenArtifacts, isArtifactContext, type ArtifactCard } from './attached-artifacts.mjs';
import { chunkHasVisibleText, runFirstVisibleTime, type ToolCallId } from '../../../../packages/runtime/llm.mjs';
import type { SessionEvent, SessionSeq } from '../../../../packages/runtime/session.mjs';
import { historySources, type HistorySource } from './history-sources.mjs';
import type { InteractionView } from './interactions.mjs';
import { PYTHON_TOOL } from './sandbox.mjs';
import { PublishedAnswer } from './published-answer.mjs';
import { checkAnswer, collectAnswerEvidence, type AnswerCheck } from './answer-checks.mjs';
import { NATIVE_DELIVERY, NATIVE_TOOL } from './native-execution.mjs';
import { AMBIENT_REQUEST, DELEGATION_NOTICE } from './delegations.mjs';
import { ARTIFACT_SAVED, ARTIFACT_UNSAVED } from './artifact-edits.mjs';

import { deliveryIds, fileIdPattern, isAttachmentContext } from './files.mjs';

export const QUESTION_TOOL = 'ask_user_question';
export const SEARCH_TOOL = 'web_search';
export const UPDATE_MEMORY_TOOL = 'update_memory';
export const PREFERENCES_TOOL = 'memory_preferences';
export const CONTINUE_SOURCE = 'agent-chat-continue';
export const STEER_SOURCE = 'agent-chat-steering';

declare module '../../../../packages/runtime/llm.mjs' {
  interface MessageSourceMap {
    [CONTINUE_SOURCE]: { kind: typeof CONTINUE_SOURCE };
    [STEER_SOURCE]: { kind: typeof STEER_SOURCE };
  }
}
export type ToolActivity =
  | 'ask' | 'calculate' | 'terminal' | 'lookup' | 'picture' | 'browse' | 'reading'
  | 'recall' | 'fileSearch' | 'handoff' | 'repository' | 'writing' | 'scheduled';

const toolDescriptions = new Map<string, [ToolActivity, string]>([
  [QUESTION_TOOL, ['ask', 'Ask a question']],
  [PYTHON_TOOL, ['calculate', 'Run Python']],
  ['calculate', ['calculate', 'Check arithmetic']],
  ['convert_time', ['calculate', 'Convert time zone']],
  ['preview_ui', ['browse', 'Test interactive preview']],
  ['openui_reference', ['reading', 'Read interactive component reference']],
  [NATIVE_TOOL, ['terminal', 'Run in native workspace']],
  [SEARCH_TOOL, ['lookup', 'Search the web']],
  ['web_run', ['lookup', 'Search the web with Codex']],
  ['imagegen', ['picture', 'Generate an image']],
  ['web_fetch', ['browse', 'Read a web page']],
  ['read', ['reading', 'Read a workspace file']],
  ['chat_list_project', ['fileSearch', 'List Chat projects and chats']],
  ['search_chats', ['recall', 'Search past chats']],
  ['read_chat_excerpt', ['recall', 'Read original chat messages']],
  ['search_project', ['fileSearch', 'Search the project']],
  ['ambient', ['handoff', 'List Ambient assistants']],
  ['code_targets', ['handoff', 'Find Code devices']],
  ['list_ambient_assistants', ['handoff', 'List Ambient assistants']],
  ['list_code_computers', ['handoff', 'Find Code computers']],
  ['search_ambient_message', ['handoff', 'Search Ambient messages']],
  ['delegate_task', ['handoff', 'Delegate a task']],
  ['delegation_status', ['handoff', 'Check a delegated task']],
  ['read_document', ['reading', 'Read the document']],
  ['resource_list', ['fileSearch', 'List available files']],
  ['resource_search', ['fileSearch', 'Search files']],
  ['resource_read', ['reading', 'Read a file revision']],
  ['github_research', ['repository', 'Research a GitHub repository']],
  ['git_inspect', ['repository', 'Inspect repository history or source']],
  ['http_request', ['browse', 'Read an API response']],
  [UPDATE_MEMORY_TOOL, ['recall', 'Update memory']],
  [PREFERENCES_TOOL, ['recall', 'Memory preferences']],
  ['list_project_sources', ['fileSearch', 'Find project sources']],
  ['artifact_edit', ['writing', 'Edit a document']],
  ['list_scheduled_tasks', ['scheduled', 'List scheduled tasks']],
  ['view_scheduled_task', ['scheduled', 'View a scheduled task']],
  ['create_scheduled_task', ['scheduled', 'Create a scheduled task']],
  ['edit_scheduled_task', ['scheduled', 'Edit a scheduled task']],
  ['delete_scheduled_task', ['scheduled', 'Delete a scheduled task']],
]);

type ToolResult = SessionEvent<'tool/result'>['data']['message'];
type TextMessage = SessionEvent<'user/message'>['data'] | SessionEvent<'assistant/message'>['data']['message'] | ToolResult;

export function textOf(message: TextMessage) {
  return message.content.filter(block => block.type === 'text').map(block => block.text).filter(text => !isAttachmentContext(text) && !isReferenceContext(text) && !isArtifactContext(text)).join('');
}

export function callsTools(message: SessionEvent<'assistant/message'>['data']['message']) {
  return message.content.some(block => block.type === 'tool-call');
}

export function lastAnswerEndAt(events: readonly SessionEvent[]) {
  let answered = false;
  let last: number | null = null;
  for (const { type, data, time } of events) {
    if (type === 'turn/start') answered = false;
    if (type === 'assistant/message' && !callsTools(data.message) && textOf(data.message).trim()) answered = true;
    if (type === 'turn/end') {
      const reason = data.reason.kind;
      if ((reason === 'max-tokens' || (answered && reason === 'completed')) && Number.isFinite(time)) last = time;
      answered = false;
    }
  }
  return last;
}

// Edit and retry start before the user input. A fork keeps the completed turn.
type BranchPoint = { boundary?: SessionSeq; text: string; sourceMessageId?: string } & (
  { mode: 'edit'; forkBoundary?: never } | { mode: 'regenerate' | 'fork'; forkBoundary: SessionSeq } |
  { mode: 'retry'; forkBoundary?: never; continuation: boolean }
);

const transientFailures = new Set(['EMPTY_RESPONSE', 'CONTEXT_LIMIT', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']);

function isRecoverableEnd(reason: SessionEvent<'turn/end'>['data']['reason']) {
  return reason.kind === 'aborted' || reason.kind === 'interrupted' ||
    (reason.kind === 'error' && transientFailures.has(reason.error?.code));
}

function prunedReplacement(events: readonly SessionEvent[], event: SessionEvent) {
  return event.type === 'tool/result' && typeof event.surfaceOp === 'object' &&
    events[event.seq - 1]?.type === 'compaction/prune';
}

export function branchPoints(events: readonly SessionEvent[]) {
  const points = new Map<number, BranchPoint>();
  let turn: { input?: { id: SessionSeq; text: string; sourceMessageId?: string; continuation: boolean };
    answer?: SessionSeq; unsupported?: boolean; steered?: boolean } | undefined;
  let boundary: SessionSeq | undefined;
  let compaction: string | undefined;
  for (const event of events) {
    const { type, data, seq, surfaceOp } = event;
    if (type === 'compaction/start') {
      if (compaction || !data.compactionId) return null;
      compaction = data.compactionId;
      continue;
    }
    if (type === 'compaction/end') {
      if (compaction !== data.compactionId) return null;
      compaction = undefined;
      if (!turn) boundary = seq;
      continue;
    }
    if ((type === 'user/message' && data.source.kind === 'compact-checkpoint') || prunedReplacement(events, event)) continue;
    if (type === 'user/message' && data.source.kind === 'runtime-context' && typeof surfaceOp === 'object' &&
        surfaceOp.startSeq === surfaceOp.endSeq) {
      const old = events[surfaceOp.startSeq];
      if (old?.type === 'user/message' && old.data.source.kind === 'runtime-context') continue;
    }
    if (typeof surfaceOp === 'object' &&
          (type !== 'system/message' || surfaceOp.startSeq !== surfaceOp.endSeq ||
           events[surfaceOp.startSeq]?.type !== 'system/message')) return null;
    if (type === 'turn/start') turn = {};
    if (type === 'user/message' && data.source.kind === STEER_SOURCE && turn) turn.steered = true;
    if (type === 'user/message' && (data.source.kind === 'user' || data.source.kind === CONTINUE_SOURCE) && turn) {
      if (!turn.input && !data.content.some(block => !['text', 'image', 'file'].includes(block.type))) {
        turn.input = { id: seq, text: textOf(data), sourceMessageId: data.id, continuation: data.source.kind === CONTINUE_SOURCE };
      } else {
        turn.unsupported = true;
      }
    }
    if (type === 'assistant/message' && turn && !callsTools(data.message) && textOf(data.message).trim()) {
      turn.answer = seq;
    }
    if (type === 'turn/end') {
      const reason = data.reason;
      if (turn?.input && !turn.unsupported) {
        const point = { boundary, text: turn.input.text, ...(turn.input.sourceMessageId && { sourceMessageId: turn.input.sourceMessageId }) };
        if (!turn.input.continuation) points.set(turn.input.id, { ...point, mode: 'edit' });
        if ((reason.kind === 'completed' || reason.kind === 'forked') && !turn.input.continuation && turn.answer !== undefined) {
          points.set(turn.answer, { ...point, mode: turn.steered ? 'fork' : 'regenerate', forkBoundary: seq });
        }
        if (isRecoverableEnd(reason)) {
          points.set(seq, { ...point, mode: 'retry', continuation: turn.input.continuation });
        }
      }
      boundary = seq;
      turn = undefined;
    }
  }
  return turn || compaction ? null : points;
}

const turnStates = {
  completed: 'completed', aborted: 'stopped', interrupted: 'interrupted',
  blocked: 'blocked', error: 'failed', 'max-tokens': 'limited', forked: 'completed',
} as const;

interface ToolRow {
  id: number;
  role: 'tool';
  activity: ToolActivity;
  description: string;
  status: 'running' | 'failed' | 'completed';
}

type WorkItem = ToolRow | { id: number; role: 'progress'; text: string };
interface WorkRow {
  id: number;
  role: 'work';
  items: WorkItem[];
  draft: string | null;
  active: boolean;
  durationMs: number | null;
}

function answerStartedAt(stream: SessionEvent<'assistant/message'>['data']['stream']) {
  for (const record of stream ?? []) {
    if (record.type === 'text-chunks') {
      const time = runFirstVisibleTime(record);
      if (time !== undefined) return time;
    }
    if (record.type === 'chunk' && chunkHasVisibleText(record.chunk)) return record.time;
  }
}

function toolDescription(rawArgs: string, fallback: string): string {
  try {
    const description: unknown = JSON.parse(rawArgs)?.description;
    if (typeof description === 'string' && description.trim()) {
      return description.trim().replace(/\s+/g, ' ').slice(0, 200);
    }
  } catch {
    // Older calls and malformed arguments can still show the tool's name.
  }
  return fallback;
}

// The card of a scheduled task that a tool created, edited, or deleted. A task made before targets existed has none.
export interface ScheduleCard {
  id: string;
  action: 'created' | 'edited' | 'deleted';
  name: string;
  prompt: string;
  // The card looks the project or group up by this ID, so that two tasks filed apart do not read the same.
  target: { kind: 'new_chat'; title: string; organization: 'none' | 'group' | 'project'; collectionId?: string }
    | { kind: 'thread'; threadId: string } | { kind: 'ambient'; assistantId: string } | null;
  schedule: { frequency: 'once' | 'daily' | 'weekly'; timeZone: string; time: string; date?: string; weekdays?: number[] } | null;
  nextRunAt: string | null;
  enabled: boolean;
}
const scheduleTools = new Set(['create_scheduled_task', 'edit_scheduled_task', 'delete_scheduled_task']);

function scheduleCard(meta: unknown): ScheduleCard | undefined {
  if (!meta || typeof meta !== 'object' || !('kind' in meta) || meta.kind !== 'chat-scheduled-task' || !('task' in meta)) return;
  const value = meta.task as Record<string, unknown>;
  if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !fileIdPattern.test(value.id) ||
      !['created', 'edited', 'deleted'].includes(value.action as string) || typeof value.name !== 'string' ||
      typeof value.prompt !== 'string' || typeof value.enabled !== 'boolean') return;
  const label = (text: string) => text.slice(0, 512);
  let target: ScheduleCard['target'] = null;
  if (value.target && typeof value.target === 'object') {
    const item = value.target as Record<string, unknown>;
    if (item.kind === 'new_chat' && typeof item.title === 'string' && ['none', 'group', 'project'].includes(item.organization as string)) {
      target = { kind: 'new_chat', title: label(item.title), organization: item.organization as 'none' | 'group' | 'project',
        ...(typeof item.collectionId === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(item.collectionId) ? { collectionId: item.collectionId } : {}) };
    } else if (item.kind === 'thread' && typeof item.threadId === 'string' && fileIdPattern.test(item.threadId)) {
      target = { kind: 'thread', threadId: item.threadId };
    } else if (item.kind === 'ambient' && typeof item.assistantId === 'string' && fileIdPattern.test(item.assistantId)) {
      target = { kind: 'ambient', assistantId: item.assistantId };
    } else return;
  }
  let schedule: ScheduleCard['schedule'] = null;
  const saved = value.schedule as Record<string, unknown> | null;
  if (saved && typeof saved === 'object') {
    if (!['once', 'daily', 'weekly'].includes(saved.frequency as string) || typeof saved.timeZone !== 'string' ||
        typeof saved.time !== 'string') return;
    schedule = { frequency: saved.frequency as 'once' | 'daily' | 'weekly',
      timeZone: saved.timeZone.slice(0, 80), time: saved.time,
      ...(typeof saved.date === 'string' ? { date: saved.date } : {}),
      ...(Array.isArray(saved.weekdays) && saved.weekdays.length <= 7 ? { weekdays: saved.weekdays as number[] } : {}) };
  }
  const nextRunAt = value.nextRunAt;
  return { id: value.id, action: value.action as ScheduleCard['action'], name: label(value.name), prompt: value.prompt.slice(0, 8000),
    target, schedule, enabled: value.enabled,
    nextRunAt: typeof nextRunAt === 'string' && Number.isFinite(Date.parse(nextRunAt)) ? new Date(nextRunAt).toISOString() : null };
}

// artifact_edit_document is the earlier name of artifact_edit; both stay so that earlier answers keep their cards.
const artifactTools = new Set(['artifact_create_document', 'artifact_edit_document', 'artifact_edit',
  'connector_create_email_draft', 'connector_read_email_draft', 'connector_update_email_draft']);

function artifactCard(meta: unknown): ArtifactCard | undefined {
  if (!meta || typeof meta !== 'object' || !('kind' in meta) || meta.kind !== 'chat-artifact' || !('artifact' in meta)) return;
  const value = meta.artifact;
  if (!value || typeof value !== 'object') return;
  const { kind, id, revisionId, accountId, draftId, title } = value as Record<string, unknown>;
  const label = typeof title === 'string' ? { title: title.slice(0, 512) } : {};
  if (kind === 'document' && typeof id === 'string' && typeof revisionId === 'string' &&
      fileIdPattern.test(id) && fileIdPattern.test(revisionId)) return { kind, id, revisionId, ...label };
  if (kind === 'email_draft' && typeof accountId === 'string' && /^[0-9a-f-]{36}$/i.test(accountId) &&
      typeof draftId === 'string' && draftId.length > 0 && draftId.length <= 1024) return { kind, accountId, draftId, ...label };
}

type Row = WorkRow | { id: number; role: 'delivery'; fileIds: string[] } | { id: number; role: 'tables'; tableId: string }
  | { id: number; role: 'artifact'; artifact: ArtifactCard; settledFor?: number }
  | { id: number; role: 'save-error'; title: string; settledFor?: number }
  | { id: number; role: 'memory-forgotten' }
  | { id: number; role: 'scheduled'; task: ScheduleCard }
  | { id: number; role: 'user'; text: string; time: number; fileIds?: string[]; artifacts?: ArtifactCard[]; boundary?: number; canEdit: boolean; steering?: true; chatReferences?: HistorySource[] }
  | { id: number; role: 'assistant'; text: string; time: number; boundary?: number; continuationOf?: number; publishedParts?: number[]; partial?: true; canRegenerate: boolean; canFork?: true; savedMemory?: string; historySources?: HistorySource[]; checks?: AnswerCheck[] };

interface ProjectionOptions {
  busy: boolean;
  canStop: boolean;
  draft: string | null;
  draftCallsTools?: boolean;
  draftStartedAt?: number;
  interactions: InteractionView[];
  filesForMessage?: (message: string) => string[];
  memoryForMessage?: (message: string) => string | undefined;
}

export function project(events: readonly SessionEvent[], options: ProjectionOptions) {
  return buildTranscript(events, options).live(options);
}

export function buildTranscript(events: readonly SessionEvent[], { busy, filesForMessage, memoryForMessage }: Pick<ProjectionOptions, 'busy' | 'filesForMessage' | 'memoryForMessage'>) {
  const points = busy ? null : branchPoints(events);
  const rows: Row[] = [];
  const tools = new Map<ToolCallId, ToolRow>();
  const web = new Map<ToolCallId, string>();
  const evidence = new Map<string, string | null>();
  const python = new Set<ToolCallId>();
  const native = new Set<ToolCallId>();
  const memoryCalls = new Set<ToolCallId>();
  const history = new Set<ToolCallId>();
  const artifactCalls = new Set<ToolCallId>();
  const scheduleCalls = new Set<ToolCallId>();
  let outcome: typeof turnStates[keyof typeof turnStates] | null = null;
  let limitedTurn: number | null = null;
  let continueTurn: SessionSeq | null = null;
  let retryTurn: number | null = null;
  let work: WorkRow | undefined;
  let hasWorkInTurn = false;
  let turnStart: { id: number; time: number; userId?: string; hasInput?: boolean; sources?: Map<string, HistorySource>; answer?: Extract<Row, { role: 'assistant' }> } | undefined;
  let boundary = 0;
  // Keep physical message IDs for history, forks and widget state. Only a hidden
  // Continue can extend the preceding reply; adjacency is not ownership.
  let answerId: number | undefined;
  let previousAnswer: number | undefined;
  let continuationOf: number | undefined;
  function addAnswer(row: Extract<Row, { role: 'assistant' }>) {
    if (continuationOf !== undefined) row.continuationOf = continuationOf;
    continuationOf = undefined;
    answerId = row.id;
    rows.push(row);
  }
  let published = new PublishedAnswer();
  function flushPartial() {
    if (published.first) {
      addAnswer({ ...published.first, role: 'assistant', ...published.merge(), partial: true, canRegenerate: false,
        boundary: turnStart && boundary });
    }
    published = new PublishedAnswer();
  }
  const starts: number[] = [];
  function durationUntil(time: number | undefined) {
    return turnStart && time !== undefined && Number.isFinite(time) && Number.isFinite(turnStart.time)
      ? Math.max(0, time - turnStart.time) : null;
  }
  function workFor(id: number) {
    if (!work) {
      work = { id: hasWorkInTurn ? id : turnStart?.id ?? id, role: 'work', items: [], draft: null, active: false, durationMs: null };
      hasWorkInTurn = true;
      rows.push(work);
    }
    return work;
  }
  for (const event of events) {
    const { seq, time, type, data } = event;
    if (type === 'turn/end' || type === 'turn/start' || (type === 'user/message' && data.source.kind === STEER_SOURCE)) flushPartial();
    if (turnStart) published.observe(event);
    if (type === 'turn/start' || (type === 'user/message' && data.source.kind === STEER_SOURCE)) {
      web.clear();
      evidence.clear();
    }
    if (type === DELEGATION_NOTICE) {
      answerId = undefined;
      rows.push({ id: seq, role: 'assistant', text: data.text, time, canRegenerate: false });
    }
    if (type === 'turn/start') {
      memoryCalls.clear();
      history.clear();
      previousAnswer = answerId;
      answerId = continuationOf = undefined;
      outcome = null;
      limitedTurn = null;
      continueTurn = null;
      retryTurn = null;
      work = undefined;
      hasWorkInTurn = false;
      turnStart = { id: seq, time };
    }
    if (type === 'turn/end') {
      const reason = data.reason.kind;
      if (reason === 'completed' && turnStart?.answer && !turnStart.answer.partial) {
        const checks = checkAnswer(turnStart.answer.text, evidence);
        if (checks.length) turnStart.answer.checks = checks;
      }
      if ((reason === 'completed' || reason === 'forked') && turnStart?.answer && turnStart.userId) {
        const memory = memoryForMessage?.(turnStart.userId);
        if (memory) turnStart.answer.savedMemory = memory;
      }
      outcome = Object.hasOwn(turnStates, reason) ? turnStates[reason as keyof typeof turnStates] : 'interrupted';
      limitedTurn = reason === 'max-tokens' ? seq : null;
      continueTurn = limitedTurn !== null || (turnStart?.hasInput && isRecoverableEnd(data.reason)) ? seq : null;
      retryTurn = points?.get(seq)?.mode === 'retry' ? seq : null;
      if (work) work.durationMs = durationUntil(time);
      work = undefined;
      turnStart = undefined;
      boundary = seq + 1;
    }
    if (type === 'user/message' && turnStart && (data.source.kind === 'user' || data.source.kind === CONTINUE_SOURCE)) {
      turnStart.hasInput = true;
      if (data.source.kind === CONTINUE_SOURCE) answerId = continuationOf = previousAnswer;
    }
    // A version saved when a turn ended shows the card of its document; changes that could not be saved say so.
    if (type === ARTIFACT_SAVED) {
      const { id, title, revisionId } = data.artifact;
      if (fileIdPattern.test(id) && fileIdPattern.test(revisionId)) {
        rows.push({ id: seq, role: 'artifact', ...(answerId !== undefined && { settledFor: answerId }),
          artifact: { kind: 'document', id, revisionId, title: title.slice(0, 240) } });
      }
    }
    if (type === ARTIFACT_UNSAVED) {
      rows.push({ id: seq, role: 'save-error', title: data.title.slice(0, 240), settledFor: answerId });
    }
    if (type === 'user/message' && (data.source.kind === 'user' || data.source.kind === STEER_SOURCE || data.source.kind === AMBIENT_REQUEST)) {
      answerId = continuationOf = undefined;
      const fileIds = data.content.some(block => block.type === 'file' || block.type === 'image') ? filesForMessage?.(data.id) : undefined;
      const text = textOf(data);
      const steering = data.source.kind === STEER_SOURCE;
      if (turnStart && !steering) {
        if (!turnStart.userId) starts.push(turnStart.id);
        turnStart.userId = data.id;
      }
      const references = frozenReferences(data.content).map(({ id, title, threadId, branchId, messageId }) =>
        ({ id, title, threadId, branchId, messageId }));
      const artifacts = frozenArtifacts(data.content);
      rows.push({ id: seq, role: 'user', text, time, ...(fileIds?.length && { fileIds }), ...(artifacts.length && { artifacts }),
        ...(references.length && { chatReferences: references }),
        ...(steering && { steering: true as const }), boundary: turnStart && boundary, canEdit: points?.has(seq) ?? false });
    }
    if (type === 'assistant/message') {
      const text = textOf(data.message);
      if (text.trim()) {
        if (callsTools(data.message)) workFor(seq).items.push({ id: seq, role: 'progress', text });
        else {
          const mode = points?.get(seq)?.mode;
          const merged = published.merge(text);
          published = new PublishedAnswer();
          const sources = turnStart?.sources && [...turnStart.sources.values()].filter(source => merged.text.includes('[' + source.id + ']'));
          const answer = { id: seq, role: 'assistant' as const, ...merged, time, boundary: turnStart && boundary,
            canRegenerate: mode === 'regenerate', ...(sources?.length && { historySources: sources }), ...(mode === 'fork' && { canFork: true as const }) };
          if (turnStart) {
            if (turnStart.answer) delete turnStart.answer.boundary;
            turnStart.answer = answer;
          }
          addAnswer(answer);
          if (work) work.durationMs = durationUntil(answerStartedAt(data.stream) ?? time);
          work = undefined;
        }
      }
    }
    if (type === 'tool/call') {
      if (data.name === SEARCH_TOOL || data.name === 'web_fetch') web.set(data.callId, data.name);
      if (data.name === UPDATE_MEMORY_TOOL) memoryCalls.add(data.callId);
      if (data.name === PYTHON_TOOL) python.add(data.callId);
      if (data.name === NATIVE_TOOL || data.name === 'imagegen') native.add(data.callId);
      // Older transcripts still need the recorded tool/result metadata to resolve citations.
      if (['search_chats', 'read_chat_excerpt', 'search_project', 'search_chat_history'].includes(data.name)) history.add(data.callId);
      if (artifactTools.has(data.name)) artifactCalls.add(data.callId);
      if (scheduleTools.has(data.name)) scheduleCalls.add(data.callId);
      const display = toolDescriptions.get(data.name);
      if (display) {
        const [activity, fallback] = display;
        const row: ToolRow = { id: seq, role: 'tool', activity, description: toolDescription(data.arguments, fallback), status: 'running' };
        tools.set(data.callId, row);
        workFor(seq).items.push(row);
      }
    }
    if (type === 'tool/result' && !prunedReplacement(events, events[seq])) {
      // Only host-issued presentation metadata from this turn can enable the fixed settings action.
      if (memoryCalls.delete(data.message.source.callId) && !data.message.isError && turnStart &&
          data.meta && typeof data.meta === 'object' && !Array.isArray(data.meta) && data.meta.kind === 'chat-memory-forgotten') {
        rows.push({ id: seq, role: 'memory-forgotten' });
      }
      const artifact = !data.message.isError && artifactCalls.has(data.message.source.callId) && artifactCard(data.meta);
      if (artifact) rows.push({ id: seq, role: 'artifact', artifact });
      const scheduled = !data.message.isError && scheduleCalls.has(data.message.source.callId) && scheduleCard(data.meta);
      if (scheduled) rows.push({ id: seq, role: 'scheduled', task: scheduled });
      if (!data.message.isError && turnStart && history.has(data.message.source.callId)) {
        const sources = historySources(data.meta);
        for (const source of sources) (turnStart.sources ??= new Map()).set(source.id, source);
      }
      const row = tools.get(data.message.source.callId);
      if (!row) continue;
      row.status = data.message.isError ? 'failed' : 'completed';
      const sourceTool = web.get(data.message.source.callId);
      if (sourceTool && !data.message.isError && turnStart) {
        collectAnswerEvidence(evidence, sourceTool, data.meta, () => textOf(data.message));
      }
      if (!data.message.isError && python.has(data.message.source.callId)) {
        const meta = data.meta;
        const structured = meta && typeof meta === 'object' && !Array.isArray(meta) && meta.kind === 'chat-python-deliveries';
        const fileIds = structured ? (Array.isArray(meta.fileIds) ? meta.fileIds.filter((id): id is string =>
          typeof id === 'string' && fileIdPattern.test(id)).slice(0, 6) : []) : deliveryIds(textOf(data.message));
        if (fileIds.length) rows.push({ id: seq, role: 'delivery', fileIds });
        if (meta && typeof meta === 'object' && !Array.isArray(meta) && (structured || meta.kind === 'chat-display-tables') &&
            typeof meta.tableId === 'string' && fileIdPattern.test(meta.tableId)) {
          rows.push({ id: seq, role: 'tables', tableId: meta.tableId });
        }
      }
      if (!data.message.isError && native.has(data.message.source.callId)) {
        const meta = data.meta;
        if (meta && typeof meta === 'object' && !Array.isArray(meta) && meta.kind === NATIVE_DELIVERY &&
            Array.isArray(meta.fileIds) && meta.fileIds.length <= 6) {
          const fileIds = [...new Set(meta.fileIds.filter((id): id is string => typeof id === 'string' && fileIdPattern.test(id)))];
          if (fileIds.length) rows.push({ id: seq, role: 'delivery', fileIds });
        }
      }
    }
  }
  const draftOwner = published.first?.id;
  flushPartial();
  const version = events.length;
  return {
    rows, starts, continueTurn,
    live({ canStop, interactions, draft, draftCallsTools, draftStartedAt }: Pick<ProjectionOptions, 'canStop' | 'interactions' | 'draft' | 'draftCallsTools' | 'draftStartedAt'>,
      window: readonly Row[] = rows) {
      const draftIsWork = Boolean(draftCallsTools && draft);
      const answerDraft = draftCallsTools ? null : draft;
      let visible = window;
      if (work && window.includes(work)) {
        const next = { ...work, draft: draftIsWork ? draft : null, active: busy && !answerDraft?.trim() };
        if (answerDraft?.trim()) next.durationMs = durationUntil(draftStartedAt);
        if (next.active !== work.active || next.draft !== work.draft || next.durationMs !== work.durationMs) {
          visible = window.map(row => row === work ? next : row);
        }
      } else if (draftIsWork && !work) {
        visible = [...window, { id: hasWorkInTurn ? version : turnStart?.id ?? version, role: 'work',
          items: [], draft, active: busy, durationMs: null }];
      }
      return { version, answerId, draftOwner, rows: visible, busy, canStop, outcome, limitedTurn, continueTurn: busy ? null : continueTurn, retryTurn, draft: answerDraft, interactions };
    },
  };
}
