import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import { HttpError } from './http-error.mjs';
import { defaultOrder, searchOrder } from './search.mjs';

export const surfaces = ['chat', 'ambient', 'memory'];
const defaultMemoryModel = 'openai-codex:gpt-6.3-astra';

export function memoryDefaultEffort(entry) {
  const efforts = entry.efforts ?? [];
  if (efforts.some(({ id }) => id === 'high')) return 'high';
  return entry.defaultEffort ?? efforts[0]?.id;
}

function completionsUrl({ provider, model }, profiles) {
  if (provider === 'openai-codex') return;
  if (provider === 'deepseek-official') return 'https://api.deepseek.com/v1/chat/completions';
  const profile = profiles?.[provider];
  const base = getBuiltinModel(provider, model);
  if ((profile?.api ?? base?.api) !== 'openai-completions') return;
  const url = profile?.baseURL ?? base?.baseUrl;
  if (!URL.canParse(url) || !/^https?:\/\//.test(url)) return;
  return url.replace(/\/+$/, '') + '/chat/completions';
}

export function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assignment(input) {
  if (!record(input)) return;
  const { models, defaultModel } = input;
  if (!Array.isArray(models) || !models.every(id => typeof id === 'string' && id) ||
      new Set(models).size !== models.length ||
      (models.length ? typeof defaultModel !== 'string' || !models.includes(defaultModel) : defaultModel !== null)) return;
  return { models, defaultModel };
}

function parseAssignments(input, fallbackMemory) {
  if (!record(input)) return;
  const chat = assignment(input.chat);
  const ambient = assignment(input.ambient);
  const memory = input.memory === undefined ? fallbackMemory : assignment(input.memory);
  if (input.memory !== undefined && !memory) throw new HttpError(400, 'Choose an available model for Memory.');
  const effort = input.memory?.reasoningEffort;
  if (effort !== undefined) {
    if (!memory.defaultModel || typeof effort !== 'string' || !effort) {
      throw new HttpError(400, 'Choose a supported reasoning effort for Memory.');
    }
    memory.reasoningEffort = effort;
  }
  if (chat && ambient) return { chat, ambient, memory };
}

// Both parsed and automatic assignments have a stable field order. Never hash provider credentials.
export function assignmentRevision(assignments) {
  return createHash('sha256').update(JSON.stringify(assignments)).digest('hex');
}

export function openAssignments(path, initial) {
  const memoryUrl = entry => completionsUrl(entry, initial.piProfiles);
  const supportsMemory = entry => Number.isSafeInteger(entry.contextWindow) && entry.contextWindow > 0 &&
    (entry.provider === 'openai-codex' || Boolean(memoryUrl(entry)));
  let stored;
  let order = defaultOrder;
  try {
    const document = JSON.parse(readFileSync(path, 'utf8'));
    stored = parseAssignments(document);
    order = searchOrder(document.search?.order ?? defaultOrder);
    if (!stored) throw new Error('Invalid model assignments.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  function initialMemory(catalog, preferred) {
    if (initial.memoryModel === undefined && initial.seedMemoryFromChat) {
      return preferred && supportsMemory(preferred) ? preferred : undefined;
    }
    const id = initial.memoryModel ?? defaultMemoryModel;
    if (!id) return;
    const exact = catalog.find(entry => entry.id === id);
    if (exact) return supportsMemory(exact) ? exact : undefined;
    // Legacy DREAM_MODEL values named a completions model, never a subscription.
    if (id.includes(':')) return;
    const matches = catalog.filter(entry => entry.model === id && memoryUrl(entry));
    if (matches.length === 1 && supportsMemory(matches[0])) return matches[0];
  }

  function current(catalog) {
    if (stored?.memory) return stored;
    const chat = stored ? [] : catalog.filter(entry => entry.provider === initial.provider);
    const preferred = chat.find(entry => entry.model === initial.model) ?? chat[0];
    const match = initialMemory(catalog, preferred);
    const memory = { models: match ? [match.id] : [], defaultModel: match?.id ?? null };
    const effort = match && memoryDefaultEffort(match);
    if (effort) memory.reasoningEffort = effort;
    if (stored) return { ...stored, memory };
    return {
      chat: {
        models: chat.map(entry => entry.id),
        defaultModel: preferred?.id ?? null,
      },
      ambient: { models: [], defaultModel: null },
      memory,
    };
  }

  function persist(next, nextOrder) {
    const temporary = path + '.new';
    writeFileSync(temporary, JSON.stringify({ ...next, search: { order: nextOrder } }), { mode: 0o600 });
    renameSync(temporary, path);
    stored = next;
    order = nextOrder;
  }

  function update(catalog, input, searchProviders, expectedRevision) {
    const previous = current(catalog);
    if (expectedRevision !== undefined && expectedRevision !== assignmentRevision(previous)) {
      throw new HttpError(409, 'Model access changed. Reload settings before editing again.');
    }
    const next = parseAssignments(input, previous.memory);
    if (!next) throw new HttpError(400, 'Choose a default for each app that has models.');
    const nextOrder = searchProviders === undefined ? order : searchOrder(searchProviders?.order);
    const available = new Map(catalog.map(entry => [entry.id, entry]));
    const { defaultModel, reasoningEffort } = next.memory;
    const sameDefault = defaultModel === previous.memory.defaultModel && reasoningEffort === previous.memory.reasoningEffort;
    for (const id of next.memory.models) {
      const entry = available.get(id);
      // A missing selection may stay, but cannot become the default or change effort while offline.
      if (!entry && previous.memory.models.includes(id) && (id !== defaultModel || sameDefault)) continue;
      if (!entry || !supportsMemory(entry)) throw new HttpError(400, 'Choose an available model for Memory.');
      if (id === defaultModel && reasoningEffort && !entry.efforts?.some(effort => effort.id === reasoningEffort)) {
        throw new HttpError(400, 'Choose a supported reasoning effort for Memory.');
      }
    }
    for (const surface of ['chat', 'ambient']) {
      if (next[surface].models.some(id => !available.has(id) && !previous[surface].models.includes(id))) {
        throw new HttpError(400, 'Select models from the configured providers.');
      }
    }
    if (available.size && !next.chat.models.some(id => available.has(id))) {
      throw new HttpError(400, 'Keep at least one available model assigned to Chat.');
    }
    persist(next, nextOrder);
  }

  return {
    current,
    memoryUrl,
    supportsMemory,
    update,
    order: () => order,
    updateOrder({ entries, unavailable }, value) {
      if (stored) return persist(stored, searchOrder(value));
      // Older readers require Chat and Ambient in the file. Freeze defaults only from a complete snapshot.
      if (unavailable.size) {
        throw new HttpError(400, 'Wait for the model catalogue to recover before the first save.');
      }
      update(entries, current(entries), { order: value });
    },
    select(catalog, surface) {
      const selection = current(catalog)[surface];
      const byId = new Map(catalog.map(entry => [entry.id, entry]));
      const models = selection.models.flatMap(id => byId.has(id) ? [byId.get(id)] : []);
      const defaultModel = models.find(entry => entry.id === selection.defaultModel)?.id ?? models[0]?.id ?? '';
      return { defaultModel, models };
    },
  };
}
