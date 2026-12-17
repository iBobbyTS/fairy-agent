import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import { HttpError } from './http-error.mjs';
import { defaultOrder, searchOrder } from './search.mjs';

export const surfaces = ['chat', 'ambient', 'memory'];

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
  if (chat && ambient) return { chat, ambient, memory };
}

// Both parsed and automatic assignments have a stable field order. Never hash provider credentials.
export function assignmentRevision(assignments) {
  return createHash('sha256').update(JSON.stringify(assignments)).digest('hex');
}

export function openAssignments(path, initial) {
  const memoryUrl = entry => completionsUrl(entry, initial.piProfiles);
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

  function current(catalog) {
    if (stored?.memory) return stored;
    const match = catalog.find(entry => initial.memoryModel && entry.model === initial.memoryModel && memoryUrl(entry));
    const memory = { models: match ? [match.id] : [], defaultModel: match?.id ?? null };
    if (stored) return { ...stored, memory };
    const chat = catalog.filter(entry => entry.provider === initial.provider);
    return {
      chat: {
        models: chat.map(entry => entry.id),
        defaultModel: chat.find(entry => entry.model === initial.model)?.id ?? chat[0]?.id ?? null,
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
    const memory = new Set(catalog.filter(memoryUrl).map(entry => entry.id));
    if (next.memory.models.some(id => !memory.has(id))) {
      throw new HttpError(400, 'Choose an available model for Memory.');
    }
    const available = new Set(catalog.map(entry => entry.id));
    for (const surface of surfaces) {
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
