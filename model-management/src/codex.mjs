export class ReauthorizationRequired extends Error {}

export function codexHeaders({ access, accountId }) {
  return { Authorization: 'Bearer ' + access, 'ChatGPT-Account-Id': accountId };
}

async function usage(credential) {
  const response = await fetch('https://chatgpt.com/backend-api/wham/usage', {
    headers: codexHeaders(credential), redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  if (response.status === 401) throw new ReauthorizationRequired();
  if (!response.ok) throw new Error('Codex usage check failed.');
}

// Consumers only need access; keep refresh and identity tokens in the private store.
export function externalCredential({ access, expires, accountId }) {
  return { version: 1, credential: { type: 'oauth', access, expires, accountId } };
}

const minute = 60_000;
export const codexMonitorDefaults = {
  refreshWindowMs: 20 * minute,
  probeMs: 5 * minute,
  // Deployment login writes the credential file from another process, which has no in-process
  // notification. Keep the local authentication safety check at the previous one-minute cadence.
  authCheckMs: minute,
  retryBaseMs: 15_000,
  retryMaxMs: minute,
};

const retryDelay = (failures, base, max) => Math.min(max, base * 2 ** Math.min(Math.max(failures - 1, 0), 20));

export function codexMonitor(account, options = {}) {
  const {
    refresh = account.refresh,
    probe = usage,
    now = Date.now,
    refreshWindowMs = codexMonitorDefaults.refreshWindowMs,
    probeMs = codexMonitorDefaults.probeMs,
    authCheckMs = codexMonitorDefaults.authCheckMs,
    retryBaseMs = codexMonitorDefaults.retryBaseMs,
    retryMaxMs = codexMonitorDefaults.retryMaxMs,
  } = options;
  let rejectedAccess;
  let lastAccess;
  let nextProbe = 0;
  let failures = 0;
  let refreshFailures = 0;
  let probeFailures = 0;
  const resetProbe = () => {
    lastAccess = undefined;
    nextProbe = 0;
    probeFailures = 0;
  };
  async function check() {
    const startedAt = now();
    // The safety check notices logins written directly to the credential file by the deployment
    // CLI or another process, so it remains the worst-case wake bound for a local credential change.
    let nextCheckAt = startedAt + authCheckMs;
    try {
      let credential = await account.read();
      if (!credential) {
        failures = 0;
        refreshFailures = 0;
        resetProbe();
        check.nextCheckAt = nextCheckAt;
        return;
      }
      const expiry = credential.expires;
      if (expiry - now() <= refreshWindowMs) {
        try {
          await refresh(credential);
          refreshFailures = 0;
        } catch {
          console.error('Could not refresh Codex credentials.');
          refreshFailures++;
          nextCheckAt = Math.min(nextCheckAt, now() + retryDelay(refreshFailures, retryBaseMs, retryMaxMs));
        }
        credential = await account.read();
      } else {
        refreshFailures = 0;
        nextCheckAt = Math.min(nextCheckAt, expiry - refreshWindowMs);
      }
      if (!credential || credential.expires <= now()) {
        failures = 0;
        resetProbe();
        check.nextCheckAt = nextCheckAt;
        return;
      }
      nextCheckAt = Math.min(nextCheckAt, credential.expires);
      const at = now();
      if (credential.access !== lastAccess || at >= nextProbe) {
        lastAccess = credential.access;
        try {
          await probe(credential);
          rejectedAccess = undefined;
          probeFailures = 0;
          nextProbe = at + probeMs;
        } catch (error) {
          if (error instanceof ReauthorizationRequired) {
            rejectedAccess = credential.access;
            probeFailures = 0;
            nextProbe = at + probeMs;
          } else {
            // A transport or quota failure is not revocation. Retry sooner, then back off.
            probeFailures++;
            nextProbe = at + retryDelay(probeFailures, retryBaseMs, probeMs);
          }
        }
      }
      nextCheckAt = Math.min(nextCheckAt, nextProbe);
      check.nextCheckAt = nextCheckAt;
      failures = 0;
      if (credential.expires > now() && rejectedAccess !== credential.access) return externalCredential(credential);
    } catch {
      console.error('Could not read Codex credentials.');
      failures++;
      check.nextCheckAt = Math.min(nextCheckAt, startedAt + retryDelay(failures, retryBaseMs, retryMaxMs));
    }
  }
  return check;
}
