import type {Device} from './types.ts';

interface Watermark {
  seq?: number;
  lastCompletedAt: number;
}
type SessionCache = Record<string, Watermark>;
interface Session {
  sessionId: string;
  running?: boolean;
  updatedAt?: number;
  formatStatus?: string;
  blank?: boolean;
  origin?: 'subagent';
  cwd?: string;
  projections?: {asOfSeq?: number; values?: {title?: string | null}};
}
interface SessionEvent {
  type: string;
  seq: number;
  time: number;
  data?: {reason?: {kind?: string}};
}

const cacheKey = 'dsh.activity.v1';

// Cache session metadata and turn boundaries only.
export function createActivityReader(request: (device: Device, path: string, options: RequestInit) => Promise<Response>) {
  async function rpc<T>(device: Device, action: 'list' | 'events', params?: URLSearchParams): Promise<T> {
    const response = await request(device, '/api/devices/' + device.id + '/activity/' + action + (params ? '?' + params : ''), {
      credentials: 'same-origin',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error('HTTP ' + response.status);
    const reply: {result?: {ok?: boolean; value: T}} = await response.json();
    if (!reply.result?.ok) throw Error('任务状态暂不可用');
    return reply.result.value;
  }

  let cache: Record<string, SessionCache> = {};
  try {
    const stored = JSON.parse(localStorage.getItem(cacheKey) || '{}');
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) cache = stored;
  } catch {}
  const inFlight = new Set<Device>();

  async function lastCompletion(device: Device, session: Session, cached: Watermark | undefined,
    active: () => boolean, cutoff: () => number) {
    let beforeSeq: number | undefined;
    const latest = cached?.lastCompletedAt || 0;
    for (;;) {
      if (!active()) throw Error('cancelled');
      const params = new URLSearchParams({sessionId: session.sessionId});
      if (beforeSeq !== undefined) params.set('beforeSeq', String(beforeSeq));
      const page: {records: {event: SessionEvent}[]; hasMore: boolean} = await rpc(device, 'events', params);
      const events = page.records.map(record => record.event);
      const completed = events.findLast(event => event.type === 'turn/end' && event.data?.reason?.kind === 'completed');
      if (completed) return Math.max(latest, completed.time);
      const first = events[0];
      if (!page.hasMore || !first || first.time <= cutoff() || !Number.isFinite(first.seq)
        || first.seq <= 0 || first.seq === beforeSeq || (cached?.seq !== undefined && first.seq <= cached.seq)) {
        return latest;
      }
      beforeSeq = first.seq;
    }
  }

  return {
    cachedCompletion(id: string) {
      return Math.max(0, ...Object.values(cache[id] || {}).map(item => item.lastCompletedAt || 0)) || null;
    },
    async read(device: Device, active: () => boolean) {
      if (device.state !== 'ready' || !device.ui || inFlight.has(device)) return;
      inFlight.add(device);
      try {
        const list = await rpc<{items: Session[]}>(device, 'list');
        if (!Array.isArray(list.items)) throw Error('无效会话列表');
        if (!active()) return;
        device.runningTasks = list.items.filter(session => session.running).length;
        device.sessions = list.items.flatMap(session => {
          const title = session.projections?.values?.title;
          if (typeof title !== 'string' || !title.trim() || session.blank || session.origin === 'subagent'
            || (session.formatStatus && session.formatStatus !== 'current')
            || !/^[A-Za-z0-9_-]{1,200}$/.test(session.sessionId)) return [];
          return [{
            id: session.sessionId, title, project: session.cwd?.split(/[\\/]+/).filter(Boolean).at(-1),
            updatedAt: session.updatedAt || 0, running: Boolean(session.running),
          }];
        });
        device.activityUnavailable = false;
        list.items.sort((a, b) => Number(!!b.running) - Number(!!a.running) || (b.updatedAt || 0) - (a.updatedAt || 0));
        const previous = cache[device.id] || {};
        const next: SessionCache = {};
        let latest = device.lastCompletedAt || 0;
        let index = 0;
        let failed = false;
        async function consume() {
          while (index < list.items.length && active()) {
            const session = list.items[index++];
            const seq = session.projections?.asOfSeq;
            const cached = previous[session.sessionId];
            if (session.formatStatus && session.formatStatus !== 'current') {
              failed = true;
              continue;
            }
            if (session.blank) {
              next[session.sessionId] = {seq, lastCompletedAt: 0};
              continue;
            }
            try {
              const completed = Number.isInteger(seq) && cached && cached.seq === seq
                ? cached.lastCompletedAt : await lastCompletion(device, session, cached, active, () => latest);
              next[session.sessionId] = {seq, lastCompletedAt: completed};
              latest = Math.max(latest, completed);
            } catch {
              failed = true;
              if (cached) {
                next[session.sessionId] = cached;
                latest = Math.max(latest, cached.lastCompletedAt || 0);
              }
            }
          }
        }
        await Promise.all(Array.from({length: 3}, consume));
        if (!active()) return;
        cache[device.id] = {...previous, ...next};
        try { localStorage.setItem(cacheKey, JSON.stringify(cache)); } catch {}
        if (active()) {
          device.lastCompletedAt = latest || null;
          device.activityError = failed;
        }
      } catch {
        if (!active()) return;
        device.runningTasks = null;
        device.sessions = undefined;
        device.activityError = true;
        device.activityUnavailable = true;
      } finally {
        inFlight.delete(device);
      }
    },
  };
}
