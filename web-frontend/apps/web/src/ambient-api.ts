import type {ManagedTask, Owner, Schedule, ScheduleTarget} from '@agent/ui/schedule.ts';
export type {Schedule, ScheduleTarget, ScheduleUnit} from '@agent/ui/schedule.ts';

export type AssistantPreset = 'personal' | 'code_manager';
export interface Assistant {
  preset?: AssistantPreset;
  id: string;
  name: string;
  instruction?: string;
  mainModelId: string | null;
  classifierModelId: string | null;
  emailThreadCount: number;
  emailCharacterLimit: number;
  chatHistoryCount: number;
  lastMessageAt?: string | null;
}

export interface AmbientModels {
  models: {id: string; name: string}[];
  defaultModel: string | null;
}

export type AssistantArtifact =
  | {kind: 'document'; id: string; revisionId?: string; title?: string}
  | {kind: 'file'; id: string; revisionId?: string; title?: string; mediaType?: string}
  | {kind: 'email_draft'; accountId: string; draftId: string; title?: string};

// A scheduled task as the conversation shows it: the task, its schedule, where it runs, and what was done.
export interface ScheduleCardView {
  owner?: Owner;
  id: string;
  name: string;
  task: string;
  schedule: Schedule;
  target: StoredScheduleTarget;
  nextRunAt: string | null;
  enabled: boolean;
  lastRunAt?: string;
  action: 'created' | 'edited' | 'deleted';
}

export interface Delegation {
  requestId: string;
  state: string;
  href?: string;
  error?: string;
  instruction?: string;
  target: {module: 'chat' | 'code'; threadId?: string; deviceId?: string; workspaceId?: string; sessionId?: string};
}

export interface AssistantMessage {
  delegation?: Delegation;
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  createdAt: string;
  runId?: string;
  kind?: 'question';
  pending?: true;
  error?: true;
  artifacts?: (AssistantArtifact & {open?: true})[];
  needsReply?: boolean;
  // A scheduled task the model created, changed or deleted in this run.
  schedule?: ScheduleCardView;
}

export function artifactCardKey(artifact: AssistantArtifact) {
  if (artifact.kind === 'email_draft') return 'email_draft:' + artifact.accountId + ':' + artifact.draftId;
  return artifact.kind + ':' + artifact.id;
}

// Cards with open: true that appeared since the previous poll; the same target is only reported once.
export function newOpenArtifacts(next: AssistantMessage[], previous: Set<string>) {
  const seen = new Set(previous);
  const cards: AssistantArtifact[] = [];
  for (const message of next) {
    for (const artifact of message.artifacts ?? []) {
      const key = artifactCardKey(artifact);
      if (artifact.open === true && !seen.has(key)) {
        seen.add(key);
        cards.push(artifact);
      }
    }
  }
  return cards;
}

export interface Source {
  readEnabled: boolean;
  id: string;
  accountId: string;
  label: string;
  accountLabel?: string;
  kind: 'mail' | 'calendar' | 'chat';
  provider: 'outlook' | 'gmail' | 'google-chat';
}

export type ChatScope =
  | {mode: 'all' | 'direct' | 'group' | 'channel'}
  | {mode: 'selected'; conversationIds: string[]; conversationNames?: Record<string, string>};

export interface ConnectorConversation {
  id: string;
  name?: string;
  type?: 'direct' | 'group' | 'channel';
}

export type RuleInput = {enabled: boolean} & (
  | {type: 'connector'; sourceId: string; chatScope?: ChatScope; mustWhen: string; mustTask: string; askWhen: string; askTask: string; ignoreWhen: string}
  | {type: 'schedule'; schedule: Schedule; task: string; target: ScheduleTarget}
);

// The rules endpoint returns the same canonical target as conversation cards.
// Only writes use the flat, snake_case tool arguments.
export type StoredScheduleTarget =
  | {module: 'ambient'; assistantId?: string}
  | {module: 'chat'; threadId: string; newChat?: never}
  | {module: 'chat'; threadId?: never; newChat: {title: string; organization: 'none' | 'group' | 'project'; collectionId?: string}};

export function editableTarget(target: StoredScheduleTarget): ScheduleTarget {
  if (target?.module === 'ambient') return {module: 'ambient', assistant_id: target.assistantId};
  if (target?.module !== 'chat' || (!target.newChat && !target.threadId)) throw Error('Invalid schedule target');
  if (target.newChat) {
    const {title, organization, collectionId} = target.newChat;
    return {module: 'chat', title, organization, collection_id: collectionId};
  }
  return {module: 'chat', thread_id: target.threadId};
}

export type EventRule = Extract<RuleInput, {type: 'connector'}> & {id: string; assistantId: string};
export type Rule = EventRule | (ManagedTask & {type: 'schedule'});

export interface RuleRun {
  id: string;
  status: string;
  startedAt?: string | number;
  threadId?: string;
  scheduledAt?: string | number;
  createdAt?: string;
  error?: string;
  result?: string;
}

export function routeId(id: string) {
  return encodeURIComponent(id);
}

export async function requestJson<T>(path: string, method = 'GET', body?: unknown, timeoutMs = 15_000): Promise<T> {
  const response = await fetch(path, {
    method, credentials: 'same-origin', signal: AbortSignal.timeout(timeoutMs),
    headers: {accept: 'application/json', ...(body === undefined ? {} : {'content-type': 'application/json'})},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 204) return undefined as T;
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const reason = result?.message ?? result?.error;
    if (reason === 'not_configured') throw new Error('This service has not been configured.');
    throw new Error(typeof reason === 'string' ? reason : 'Request failed (' + response.status + ').');
  }
  return result as T;
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
