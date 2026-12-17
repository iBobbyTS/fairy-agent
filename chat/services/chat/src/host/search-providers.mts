import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const provider = z.enum(['codex', 'deepseek']);
const until = z.number().int().nonnegative();
const status = z.object({ available: z.boolean(), unavailableUntil: until.nullable() });
export const searchPolicy = z.object({
  order: z.array(provider).max(2).refine(order => new Set(order).size === order.length),
  providers: z.object({ codex: status, deepseek: status }),
  cooldownMs: z.literal(3_600_000),
});
export type SearchPolicy = z.infer<typeof searchPolicy>;
export type SearchProvider = z.infer<typeof provider>;
type Marks = Partial<Record<SearchProvider, number>>;

// The optional search member fails closed without invalidating an otherwise valid model catalog.
export function parseSearchPolicy(value: unknown): SearchPolicy | undefined {
  const result = searchPolicy.safeParse(value);
  return result.success ? result.data : undefined;
}

export const searchTools = { codex: ['web_run'], deepseek: ['web_search', 'web_fetch'] } as const;

export function selectSearch(policy: SearchPolicy, marks: Marks, now: number) {
  return policy.order.find(id => {
    const state = policy.providers[id];
    return state.available && Math.max(state.unavailableUntil ?? 0, marks[id] ?? 0) <= now;
  });
}

export function searchProviders(home: string, { url = process.env.CHAT_MODEL_MANAGEMENT_URL,
  token = process.env.MODEL_SERVICE_TOKEN, request = fetch, now = Date.now } = {}) {
  const path = join(home, 'chat-search-providers.json');
  let marks: Marks = {};
  try {
    marks = z.partialRecord(provider, until).parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[agent-chat] Could not load search cooldowns.');
  }

  // Keep even acknowledged marks until expiry: the local projection may lag the POST.
  const reported: Marks = {};
  const inFlight = new Map<SearchProvider, Promise<void>>();
  async function report(id: SearchProvider, deadline: number) {
    if (!url || !token) return;
    try {
      const response = await request(new URL('/v1/search-providers/unavailable', url), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: id, until: deadline }),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error();
      reported[id] = deadline;
    } catch {
      console.warn('[agent-chat] Could not report search cooldown for', id);
    }
  }

  function retry() {
    for (const id of provider.options) {
      const deadline = marks[id];
      if (!deadline || deadline <= now() || reported[id] === deadline || inFlight.has(id)) continue;
      inFlight.set(id, report(id, deadline).finally(() => {
        inFlight.delete(id);
        if (marks[id] !== deadline) void retry();
      }));
    }
    return Promise.all(inFlight.values());
  }

  return {
    retry,
    select: (policy: SearchPolicy) => selectSearch(policy, marks, now()),
    failed(id: SearchProvider, policy: SearchPolicy) {
      const time = now();
      marks[id] = Math.max(marks[id] ?? 0, time + policy.cooldownMs);
      try {
        writeFileSync(path + '.new', JSON.stringify(marks), { mode: 0o600 });
        renameSync(path + '.new', path);
      } catch {
        console.warn('[agent-chat] Could not persist search cooldowns.');
      }
      void retry();
      return selectSearch(policy, marks, time);
    },
  };
}
