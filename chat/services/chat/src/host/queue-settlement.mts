import type { AgentHandle, ModelSelection } from '../../../../packages/runtime/index.mjs';
import type { UserMessage } from '../../../../packages/runtime/llm.mjs';
import type { chatData } from './chat-data.mjs';
import { deadline } from './deadline.mjs';
import { modelQueueRetries } from './model-settings.mjs';

export interface QueuedMessage {
  message: UserMessage;
  files: string[];
  model: ModelSelection;
  time: number;
}

type Owner = { threadId: string; branchId: string };

export interface QueueState {
  agent: Pick<AgentHandle['agent'], 'id' | 'session'>;
  queue: QueuedMessage[];
  queueActive?: string;
  queuePromotion?: string;
  promoted: Set<string>;
  queueOwner?: Owner;
  failed?: boolean;
}

interface QueueOptions<T> {
  queues: Pick<ReturnType<typeof chatData<QueuedMessage[]>>, 'write' | 'remove'>;
  externalModels: boolean;
  busy(state: T): boolean;
  submit(state: T, next: QueuedMessage, owner: Owner): void;
  notify(state: T): void;
}

export function queueSettlement<T extends QueueState>({ queues, externalModels, busy, submit, notify }: QueueOptions<T>) {
  const models = modelQueueRetries<T>(externalModels, runQueue);
  const retries = new Map<T, ReturnType<typeof deadline>>();
  let closed = false;

  function runQueue(state: T) {
    if (closed || retries.has(state) || busy(state) || state.queueActive || state.queuePromotion ||
        !state.queue.length || !state.queueOwner) return;
    models.forget(state);
    const next = state.queue[0];
    state.queueActive = next.message.id;
    try {
      submit(state, next, state.queueOwner);
    } catch (error) {
      state.queueActive = undefined;
      console.error('[agent-chat] Could not start a queued message', error);
      models.hold(state, models.revision);
      state.failed = true;
      notify(state);
    }
  }

  function persist(state: T, queue: QueuedMessage[]) {
    if (queue.length) queues.write(state.agent.id, queue);
    else queues.remove(state.agent.id);
    if (!queue.length) models.forget(state);
    retries.get(state)?.();
    retries.delete(state);
  }

  // Admission is irreversible. Retire the ID in memory even if the disk still lists it.
  // Retry the latest queue, never a captured snapshot or a second submission.
  function checkpoint(state: T) {
    try {
      persist(state, state.queue);
    } catch (error) {
      if (closed) return;
      let arm = retries.get(state);
      if (!arm) {
        console.error('[agent-chat] Could not checkpoint a queued message', error);
        arm = deadline(() => {
          checkpoint(state);
          if (!retries.has(state)) {
            notify(state);
            runQueue(state);
          }
        });
        retries.set(state, arm);
      }
      arm(Date.now() + 5000);
    }
  }

  function retire(state: T, id: string) {
    state.queue = state.queue.filter(item => item.message.id !== id);
    checkpoint(state);
  }

  return {
    runQueue,
    changed: models.changed,
    get revision() { return models.revision; },
    pending: (state: T) => retries.has(state),
    // User changes, in contrast, must be durable before being acknowledged.
    replaceQueue(state: T, queue: QueuedMessage[]) {
      const resume = retries.has(state);
      persist(state, queue);
      state.queue = queue;
      notify(state);
      if (resume) runQueue(state);
    },
    admitted(state: T, id: string) {
      if (state.promoted.delete(id)) retire(state, id);
    },
    finish(state: T, queued?: QueuedMessage, heldRevision?: number) {
      if (queued) {
        if (state.queueActive !== queued.message.id) return;
        state.queueActive = undefined;
        if (heldRevision === undefined) retire(state, queued.message.id);
      }
      notify(state);
      if (heldRevision !== undefined) models.hold(state, heldRevision);
      else runQueue(state);
    },
    recover(state: T, owner: Owner) {
      if (state.queue.length) {
        const events = state.agent.session.snapshotEvents();
        const submitted = new Set(events.flatMap(event => event.type === 'user/message' ? [event.data.id] : []));
        const remaining = state.queue.filter(item => !submitted.has(item.message.id));
        if (remaining.length !== state.queue.length) {
          state.queue = remaining;
          checkpoint(state);
        }
      }
      state.queueOwner = owner;
      runQueue(state);
    },
    forget(state: T) {
      models.forget(state);
      retries.get(state)?.();
      retries.delete(state);
    },
    close() {
      closed = true;
      models.close();
      for (const cancel of retries.values()) cancel();
      retries.clear();
    },
  };
}
