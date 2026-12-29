import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { LlmReasoningEffortInfo } from '../../../../packages/runtime/llm.mjs';
import { HttpError, type RequestBody } from './http.mjs';
import { ORGANIZER_EFFORT } from './classification.mjs';
import { deadline } from './deadline.mjs';

export interface ModelEntry {
  id: string;
  provider: string;
  model: string;
  name?: string;
  efforts: readonly LlmReasoningEffortInfo[];
  defaultEffort: string | null;
}

export interface ModelCatalog {
  models: ModelEntry[];
  defaultModel: string;
}

type Surface = 'chat' | 'ambient';
type Assignment = { models: string[]; defaultModel: string | null };
type Assignments = Record<Surface, Assignment>;
type Stored = { organizerModel: string | null; assignments?: Assignments };

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function assignment(input: unknown): Assignment | undefined {
  if (!record(input)) return;
  const { models, defaultModel } = input;
  if (!Array.isArray(models) || !models.every(id => typeof id === 'string' && id) ||
      new Set(models).size !== models.length ||
      (models.length ? typeof defaultModel !== 'string' || !models.includes(defaultModel) : defaultModel !== null)) return;
  return { models: [...models], defaultModel: defaultModel as string | null };
}

function readAssignments(input: unknown): Assignments | undefined {
  if (!record(input)) return;
  const chat = assignment(input.chat);
  const ambient = assignment(input.ambient);
  if (chat && ambient) return { chat, ambient };
}

// Local settings notify on write. An external projection or credential can recover without
// a notification, so only branches actually blocked on a model need a retry deadline.
export function modelQueueRetries<T>(external: boolean, resume: (branch: T) => void) {
  const waiting = new Map<T, () => void>();
  let revision = 0;
  let closed = false;
  function forget(branch: T) {
    waiting.get(branch)?.();
    waiting.delete(branch);
  }
  function wake(branch: T) {
    forget(branch);
    resume(branch);
  }
  return {
    forget,
    get revision() { return revision; },
    hold(branch: T, attempted: number) {
      if (closed) return;
      // A change while the failed turn was settling could not start a second turn yet.
      if (attempted !== revision) return wake(branch);
      forget(branch);
      const arm = deadline(() => wake(branch));
      waiting.set(branch, arm);
      if (external) arm(Date.now() + 5000);
    },
    changed() {
      revision++;
      for (const branch of [...waiting.keys()]) wake(branch);
    },
    close() {
      closed = true;
      for (const branch of waiting.keys()) forget(branch);
    },
  };
}

export function loadModelSettings(
  path: string,
  catalog: () => Promise<ModelEntry[]>,
  initial: { provider: string; model: string },
  sharedCatalog?: () => Promise<ModelCatalog>,
) {
  const listeners = new Set<() => void>();
  let stored: Stored = { organizerModel: null };
  try {
    const input: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!record(input) || (input.organizerModel !== null && typeof input.organizerModel !== 'string')) {
      throw new Error('Invalid Chat model settings.');
    }
    const assignments = readAssignments(input.assignments);
    if (input.assignments !== undefined && !assignments) throw new Error('Invalid model assignments.');
    stored = { organizerModel: input.organizerModel, assignments };
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  }

  function assigned(entries: ModelEntry[], value = stored): Assignments {
    if (value.assignments) return value.assignments;
    const chat = entries.filter(entry => entry.provider === initial.provider);
    return {
      chat: {
        models: chat.map(entry => entry.id),
        defaultModel: chat.find(entry => entry.model === initial.model)?.id ?? chat[0]?.id ?? null,
      },
      ambient: { models: [], defaultModel: null },
    };
  }

  function visible(entries: ModelEntry[], selection: Assignment): ModelCatalog {
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    const models = selection.models.flatMap(id => {
      const entry = byId.get(id);
      return entry ? [entry] : [];
    });
    return { models, defaultModel: models.find(entry => entry.id === selection.defaultModel)?.id ?? models[0]?.id ?? '' };
  }

  function legacyId(entries: readonly Pick<ModelEntry, 'id' | 'provider' | 'model'>[], id: unknown) {
    return entries.find(entry => entry.id === id)?.id ??
      entries.find(entry => entry.provider === initial.provider && entry.model === id)?.id;
  }

  function organizer(chat: ModelCatalog, value = stored) {
    const models = chat.models.filter(({ efforts }) => efforts.some(({ id }) => id === ORGANIZER_EFFORT))
      .map(({ id, name, provider, model }) => ({ id, name, provider, model }));
    return {
      organizerModel: legacyId(models, value.organizerModel) ?? models[0]?.id ?? null,
      models,
    };
  }

  function view(entries: ModelEntry[]) {
    const assignments = assigned(entries);
    return { ...organizer(visible(entries, assignments.chat)), catalog: entries, assignments: structuredClone(assignments) };
  }

  function changed() {
    for (const listener of listeners) listener();
  }

  async function forSurface(surface: Surface): Promise<ModelCatalog> {
    if (sharedCatalog) {
      if (surface !== 'chat') throw new HttpError(404, 'Route not found.');
      return sharedCatalog();
    }
    const entries = await catalog();
    return visible(entries, assigned(entries)[surface]);
  }

  function save(next: Stored) {
    const temporary = path + '.new';
    writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
    renameSync(temporary, path);
    stored = next;
    changed();
  }

  function chooseOrganizer(input: unknown, chat: ModelCatalog, next: Stored) {
    const model = input === null ? null : legacyId(chat.models, input);
    if (model !== null && !organizer(chat, next).models.some(({ id }) => id === model)) {
      throw new HttpError(400, 'Choose a Chat model that supports Low thinking.');
    }
    next.organizerModel = model ?? null;
  }

  return {
    central: Boolean(sharedCatalog),
    onChange(listener: () => void) {
      listeners.add(listener);
    },
    changed,
    forSurface,
    async get() {
      return organizer(await forSurface('chat'));
    },
    async manage() {
      if (sharedCatalog) throw new HttpError(404, 'Route not found.');
      return view(await catalog());
    },
    async change(input: RequestBody) {
      if (sharedCatalog) {
        if (Object.keys(input).length !== 1 || !Object.hasOwn(input, 'organizerModel')) {
          throw new HttpError(400, 'Choose an organizer model.');
        }
        const chat = await forSurface('chat');
        const next = { ...stored };
        chooseOrganizer(input.organizerModel, chat, next);
        save(next);
        return organizer(chat);
      }
      if (!Object.hasOwn(input, 'assignments') && !Object.hasOwn(input, 'organizerModel')) {
        throw new HttpError(400, 'Choose model assignments or an organizer model.');
      }
      const entries = await catalog();
      const next = { ...stored, organizerModel: legacyId(entries, stored.organizerModel) ?? stored.organizerModel };
      if (Object.hasOwn(input, 'assignments')) {
        const assignments = readAssignments(input.assignments);
        if (!assignments || (entries.length > 0 && !assignments.chat.models.length)) {
          throw new HttpError(400, 'Select a Chat model and choose a default for each enabled app.');
        }
        const available = new Set(entries.map(entry => entry.id));
        const previous = assigned(entries);
        for (const surface of ['chat', 'ambient'] as const) {
          if (assignments[surface].models.some(id => !available.has(id) && !previous[surface].models.includes(id))) {
            throw new HttpError(400, 'Select models from the configured providers.');
          }
        }
        if (entries.length && !assignments.chat.models.some(id => available.has(id))) {
          throw new HttpError(400, 'Keep at least one available model assigned to Chat.');
        }
        next.assignments = assignments;
      }
      if (Object.hasOwn(input, 'organizerModel')) {
        chooseOrganizer(input.organizerModel, visible(entries, assigned(entries, next).chat), next);
      }
      save(next);
      return view(entries);
    },
  };
}
