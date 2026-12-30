import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { HttpError } from './http-error.mjs';

const names = { codex: 'Codex Search', deepseek: 'DeepSeek Search' };
export const defaultOrder = Object.keys(names);

export function searchOrder(order) {
  if (!Array.isArray(order) || order.some(id => !defaultOrder.includes(id))) {
    throw new HttpError(400, 'Keep known search providers in the order.');
  }
  return [...new Set(order)];
}

export function searchSettings({ order, providers }) {
  const items = defaultOrder.filter(id => providers[id].available)
    .map(id => ({ id, name: names[id], ...providers[id] }));
  return { order, items };
}

export function openSearchState(path) {
  let until = {};
  try {
    until = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  function prune(now) {
    for (const id of defaultOrder) {
      if (!Number.isSafeInteger(until[id]) || until[id] <= now) delete until[id];
    }
  }

  return {
    mark({ provider, until: deadline }) {
      if (!defaultOrder.includes(provider) || !Number.isSafeInteger(deadline) || deadline < 0) {
        throw new HttpError(400, 'Choose a known search provider and a valid recovery time.');
      }
      const now = Date.now();
      prune(now);
      if (deadline <= (until[provider] ?? now)) return false;
      const next = { ...until, [provider]: deadline };
      writeFileSync(path + '.new', JSON.stringify(next), { mode: 0o600 });
      renameSync(path + '.new', path);
      until = next;
      return true;
    },
    current(order, { codex, deepseek }) {
      prune(Date.now());
      return {
        order,
        providers: {
          codex: { available: Boolean(codex), unavailableUntil: until.codex ?? null },
          deepseek: { available: Boolean(deepseek), unavailableUntil: until.deepseek ?? null },
        },
        cooldownMs: 3_600_000,
      };
    },
  };
}
