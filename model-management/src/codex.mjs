import { isOpenAICodexReauthRequiredError, refreshOpenAICodexCredential } from 'dsh-codex';

// Consumers only need access; keep refresh and identity tokens in the private store.
export function externalCredential({ access, expires, accountId }) {
  return { version: 1, credential: { type: 'oauth', access, expires, accountId } };
}

export function codexMonitor(service, refresh = refreshOpenAICodexCredential) {
  let rejectedAccess;
  let lastAccess;
  let nextProbe = 0;
  return async function check() {
    try {
      const { authenticated, expiresAt } = await service.authStatus();
      if (!authenticated) return;
      if (expiresAt.getTime() - Date.now() < 20 * 60_000) {
        try {
          await refresh(service.credentials);
        } catch {
          console.error('Could not refresh Codex credentials.');
        }
      }
      const credential = await service.credentials.read('openai-codex');
      if (!credential || credential.expires <= Date.now()) return;
      // authStatus reports local presence only. Match the fork's signed-in/reauth distinction:
      // transport and quota failures are not evidence of revocation.
      if (credential.access !== lastAccess || Date.now() >= nextProbe) {
        lastAccess = credential.access;
        nextProbe = Date.now() + 5 * 60_000;
        try {
          await service.usage();
          rejectedAccess = undefined;
        } catch (error) {
          if (isOpenAICodexReauthRequiredError(error)) rejectedAccess = credential.access;
        }
      }
      if (rejectedAccess !== credential.access) return externalCredential(credential);
    } catch {
      console.error('Could not read Codex credentials.');
    }
  };
}
