import { setTimeout as wait } from 'node:timers/promises';

// Charge a single cold-boot allowance per turn, and only if a VM-backed tool runs.
export function turnBudget(parent) {
  const controller = new AbortController();
  const started = Date.now();
  let allowance = 0;
  const expired = () => controller.abort(new DOMException('Turn deadline exceeded', 'TimeoutError'));
  let timer = setTimeout(expired, 180_000).unref();
  return {
    signal: AbortSignal.any([parent, controller.signal]),
    reserve(ms) {
      if (ms <= allowance || controller.signal.aborted) return;
      allowance = ms;
      clearTimeout(timer);
      timer = setTimeout(expired, Math.max(0, started + 180_000 + allowance - Date.now())).unref();
    },
    [Symbol.dispose]() { clearTimeout(timer); },
  };
}

// A single outstanding timeout. An absent deadline means no wake-up, not a periodic scan.
export function deadline(now, work, logger) {
  let timer;
  const arm = at => {
    clearTimeout(timer);
    if (!Number.isFinite(at)) return;
    timer = setTimeout(() => {
      try { work(); } catch (error) {
        logger.warn('Ambient deadline failed (' + error?.name + ')');
        arm(now() + 30_000);
      }
    }, Math.min(2_147_483_647, Math.max(0, at - now())));
    timer.unref();
  };
  return arm;
}

// A long read waits for committed events. Reconnect from the durable cursor, never from a notification.
export function eventSubscription(read, logger) {
  let current;
  async function listen(signal) {
    let retry = 1000;
    while (!signal.aborted) {
      const start = Date.now();
      try {
        const advanced = await read(signal);
        retry = 1000;
        // A proxy or an older endpoint may answer empty immediately. Avoid a hot loop.
        if (!advanced && Date.now() - start < 1000) await wait(1000, null, { signal, ref: false });
      } catch (error) {
        if (signal.aborted) return;
        logger.warn('Ambient event stream disconnected (' + error?.name + ')');
        await wait(retry, null, { signal, ref: false }).catch(() => {});
        retry = Math.min(60_000, retry * 2);
      }
    }
  }
  return enabled => {
    if (!enabled) {
      current?.controller.abort();
      const closing = current?.job;
      current = undefined;
      return closing;
    }
    if (!current) {
      const controller = new AbortController();
      current = { controller, job: listen(controller.signal) };
    }
  };
}
