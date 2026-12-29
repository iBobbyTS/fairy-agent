import { randomUUID } from 'node:crypto';
import { constants, watch } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { isMap, parseDocument } from 'yaml';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';

export async function privateHome() {
  const home = process.env.FAIRY_HOME;
  if (!home) throw new Error('FAIRY_HOME is required.');
  await mkdir(home, { recursive: true, mode: 0o700 });
  return home;
}

async function readPrivate(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
      throw new Error('Expected an owner-only private credential file.');
    }
    return await file.readFile('utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    await file?.close();
  }
}

async function writePrivate(path, text) {
  const temp = path + '.' + randomUUID();
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function locked(path, action) {
  const release = await lockfile.lock(path, { realpath: false, stale: 60_000,
    retries: { retries: 80, minTimeout: 50, maxTimeout: 250 } });
  try { return await action(); } finally { await release(); }
}

// Update just the two managed references. Other records and comments belong to the operator.
export function loadApiKeys(home, env) {
  const path = join(home, '.credentials.yaml');
  return locked(path, async () => {
    const source = await readPrivate(path);
    const doc = parseDocument(source ?? 'version: 1\n', { prettyErrors: false });
    if (doc.errors.length || doc.warnings.length || doc.get('version') !== 1 ||
        (doc.has('refs') && !isMap(doc.get('refs')))) throw new Error('Invalid credentials document.');
    const keys = {};
    let changed = false;
    for (const name of ['OPENCODE_GO_API_KEY', 'DEEPSEEK_API_KEY']) {
      const field = ['refs', name];
      const saved = doc.getIn(field);
      if (saved !== undefined && (typeof saved !== 'string' || !saved.trim())) throw new Error('Invalid saved key.');
      const value = env[name]?.trim() || saved;
      if (value === undefined) continue;
      if (!/^[!-~]{1,4096}$/.test(value)) throw new Error('Invalid provider key.');
      keys[name] = value;
      if (value !== saved) {
        doc.setIn(field, value);
        changed = true;
      }
    }
    if (changed) await writePrivate(path, doc.toString());
    return keys;
  });
}

function validate(document, requireLive = false) {
  const credential = document?.credential;
  if (document?.version !== 1 || credential?.type !== 'oauth' ||
      ![credential.access, credential.refresh, credential.accountId].every(value =>
        typeof value === 'string' && /^[\x21-\x7e]+$/.test(value)) ||
      !Number.isSafeInteger(credential.expires) || (requireLive && credential.expires <= Date.now())) {
    throw new Error('Invalid Codex credential.');
  }
  return credential;
}

export function codexAccount(home) {
  const name = '.openai-codex-auth.json';
  const path = join(home, name);
  async function document() {
    const source = await readPrivate(path);
    if (source === undefined) return;
    const data = JSON.parse(source);
    validate(data);
    return data;
  }
  async function save(data) {
    validate(data, true);
    await writePrivate(path, JSON.stringify(data) + '\n');
  }
  return {
    read: async () => (await document())?.credential,
    watch(listener) {
      // Some volume drivers do not support notifications. Timed checks still detect changes.
      try {
        const watcher = watch(home, (_, file) => { if (!file || file === name) listener(); });
        watcher.on('error', () => watcher.close());
        return () => watcher.close();
      } catch {
        console.error('Codex notifications unavailable; using timed checks.');
      }
    },
    import: data => locked(path, async () => {
      await document(); // Never replace a malformed or non-private store.
      await save(data);
    }),
    logout: () => locked(path, async () => { if (await document()) await unlink(path); }),
    // Keep the lock over the exchange: two uses of a rotating token can invalidate the session.
    refresh: expected => locked(path, async () => {
      const data = await document();
      if (!data || data.credential.refresh !== expected.refresh || data.credential.access !== expected.access) return;
      const credential = await openaiCodexProvider().auth.oauth.refresh(data.credential, AbortSignal.timeout(15_000));
      if (credential.accountId !== expected.accountId) throw new Error('Codex account changed during refresh.');
      await save({ ...data, credential });
    }),
  };
}
