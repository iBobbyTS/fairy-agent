// One cancellable wall-clock deadline. Long waits must not overflow Node’s timeout into a 1 ms loop.
export function deadline(wake: () => void, now = Date.now) {
  let timer: NodeJS.Timeout | undefined;
  let due: number | undefined;
  return function arm(at?: number) {
    if (timer && at === due) return;
    clearTimeout(timer);
    timer = undefined;
    if (at === undefined || !Number.isFinite(at)) return;
    due = at;
    timer = setTimeout(() => {
      timer = undefined;
      if (now() < at) arm(at);
      else wake();
    }, Math.min(2_147_483_647, Math.max(0, at - now()))).unref();
  };
}
