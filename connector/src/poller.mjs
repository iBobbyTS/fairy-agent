// One independent deadline per provider. SQLite, not the last timer, owns the schedule.
export function createPoller({ name, now, nextDue, run }) {
  let enabled = false;
  let stopped = false;
  let timer, active;
  let burst = 0;
  let retryAt = 0;

  function failed() {
    // Provider failures normally set next_poll. Also back off if the database or pass itself failed.
    console.error(`${name} poll could not finish`);
    retryAt = now() + 30_000;
  }

  function wake() {
    if (!enabled || stopped || active) return;
    clearTimeout(timer);
    let due;
    try {
      due = nextDue();
    } catch {
      failed();
      timer = setTimeout(wake, 30_000);
      return;
    }
    if (due == null) {
      burst = 0;
      retryAt = 0;
      return;
    }
    if (due > now()) burst = 0;
    const deadline = Math.max(due, retryAt);
    // Avoid an overflowing setTimeout or a backwards clock adjustment causing an early pass.
    timer = setTimeout(() => {
      if (now() < deadline) return wake();
      void poll().catch(() => {});
    }, Math.min(2_147_483_647, Math.max(0, deadline - now())));
  }

  function poll() {
    if (active) return active;
    if (stopped) return Promise.resolve();
    clearTimeout(timer);
    active = Promise.resolve().then(() => {
      if (!stopped) return run({ automatic: enabled });
    }).then(() => {
      // Short page chains continue immediately. Bound sustained loops even on cyclic provider cursors.
      if (enabled && ++burst >= 8) retryAt = now() + 1000;
    }, error => {
      failed();
      throw error;
    }).finally(() => {
      active = undefined;
      // Includes any changes made during an in-flight request.
      wake();
    });
    return active;
  }

  return {
    poll, wake,
    start() { enabled = true; wake(); },
    get stopped() { return stopped; },
    stop() {
      stopped = true;
      clearTimeout(timer);
      return active;
    },
  };
}
