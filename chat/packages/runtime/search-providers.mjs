import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Search tools and cooldowns are shared with Chat's Model Management contract.
export const searchTools = { codex: ['web_run'], deepseek: ['web_search', 'web_fetch'] };
const providerIds = ['codex', 'deepseek'];

function isStatus(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    typeof value.available === 'boolean' &&
    (value.unavailableUntil === null ||
      (Number.isSafeInteger(value.unavailableUntil) && value.unavailableUntil >= 0));
}

// Validate the optional `search` member of the model projection. An invalid or absent
// policy disables provider search instead of exposing a tool the user did not choose.
export function parseSearchPolicy(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { order, providers, cooldownMs } = value;
  if (!Array.isArray(order) || order.length > 2 || order.some(id => !providerIds.includes(id)) ||
      new Set(order).size !== order.length) return undefined;
  if (cooldownMs !== 3_600_000) return undefined;
  if (providers === null || typeof providers !== 'object' || Array.isArray(providers)) return undefined;
  if (!providerIds.every(id => isStatus(providers[id]))) return undefined;
  return {
    order: [...order],
    providers: Object.fromEntries(providerIds.map(id => [id, {
      available: providers[id].available, unavailableUntil: providers[id].unavailableUntil,
    }])),
    cooldownMs,
  };
}

export function selectSearch(policy, marks, now) {
  return policy.order.find(id => {
    const state = policy.providers[id];
    return state.available && Math.max(state.unavailableUntil ?? 0, marks[id] ?? 0) <= now;
  });
}

export function createSearchProviders(home, product, { url, token = process.env.MODEL_SERVICE_TOKEN,
  request = fetch, now = Date.now } = {}) {
  const path = home ? join(home, product + '-search-providers.json') : undefined;
  let marks = {};
  if (path) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid marks');
      for (const [id, value] of Object.entries(parsed)) {
        if (!providerIds.includes(id) || !Number.isSafeInteger(value) || value < 0) throw new Error('invalid mark');
      }
      marks = parsed;
    } catch (error) {
      if (error?.code !== 'ENOENT') console.warn('[' + product + '] Could not load search cooldowns.');
    }
  }

  // Keep even acknowledged marks until expiry: the local projection may lag the POST.
  const reported = {};
  const inFlight = new Map();
  const retries = new Map();
  const retryMs = 5000;
  let lifetime = new AbortController();
  let started = product === 'ambient';
  function close() {
    started = false;
    lifetime.abort();
    for (const timer of retries.values()) clearTimeout(timer);
    retries.clear();
  }
  async function report(id, deadline, signal) {
    try {
      const response = await request(new URL('/v1/search-providers/unavailable', url), {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: id, until: deadline }),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error();
      if (!signal.aborted) reported[id] = deadline;
    } catch {
      if (signal.aborted) return;
      console.warn('[' + product + '] Could not report search cooldown for', id);
      if (!started || marks[id] !== deadline || deadline <= now() + retryMs) return;
      const timer = setTimeout(() => {
        retries.delete(id);
        void retry();
      }, retryMs);
      timer.unref?.();
      retries.set(id, timer);
    }
  }

  function retry() {
    if (lifetime.signal.aborted || !url || !token) return Promise.resolve();
    for (const id of providerIds) {
      const deadline = marks[id];
      if (!deadline || deadline <= now() || reported[id] === deadline || inFlight.has(id) || retries.has(id)) continue;
      const { signal } = lifetime;
      inFlight.set(id, report(id, deadline, signal).finally(() => {
        inFlight.delete(id);
        if (signal.aborted || marks[id] !== deadline) void retry();
      }));
    }
    return Promise.all(inFlight.values());
  }

  return {
    retry,
    close,
    start() {
      if (lifetime.signal.aborted) lifetime = new AbortController();
      started = true;
      void retry();
      return close;
    },
    select: policy => selectSearch(policy, marks, now()),
    failed(id, policy) {
      const time = now();
      clearTimeout(retries.get(id));
      retries.delete(id);
      marks[id] = Math.max(marks[id] ?? 0, time + policy.cooldownMs);
      if (path) {
        try {
          writeFileSync(path + '.new', JSON.stringify(marks), { mode: 0o600 });
          renameSync(path + '.new', path);
        } catch {
          console.warn('[' + product + '] Could not persist search cooldowns.');
        }
      }
      void retry();
      return selectSearch(policy, marks, time);
    },
  };
}
