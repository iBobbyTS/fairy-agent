import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { LlmError } from './messages.mjs';

export const isCredentialRefName = name => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(name);
export function credentialRef(name) {
  if (!isCredentialRefName(name)) throw new Error('Invalid credential reference.');
  return name;
}
export function normalizeApiKey(input) {
  const value = typeof input === 'string' && !/[\r\n]/.test(input) ? input.trim() : '';
  return /^[!-~]{1,4096}$/.test(value) ? { ok: true, value } : { ok: false };
}
export async function credentialRefConfigured(ctx, ref) { return (await ctx.credentials.describe(ref)).configured; }

function apiKey(input) {
  const key = normalizeApiKey(input);
  if (!key.ok) throw new Error('Invalid API key.');
  return key.value;
}

function subscription(file) {
  async function credential() {
    if (file) {
      try {
        // Reopen on every request: the owner rotates this file by rename, independently of sessions.
        const { version, credential } = JSON.parse(await readFile(file, 'utf8'));
        const { type, access, expires, accountId } = credential;
        if (version === 1 && type === 'oauth' && typeof accountId === 'string' && /^[!-~]+$/.test(accountId) &&
            typeof access === 'string' && /^[!-~]+$/.test(access) && Number.isFinite(expires) && expires > Date.now()) {
          return { access, accountId, expires };
        }
      } catch { /* Missing or invalid external authorization is not a usable subscription. */ }
    }
    throw new LlmError('Connect an active Codex account.', 'AUTH');
  }
  return { credential, async authStatus() {
    try { return { authenticated: true, expiresAt: new Date((await credential()).expires) }; }
    catch { return { authenticated: false }; }
  } };
}

const namespace = 'llm-pi-ai';
const invalid = () => new Error('Invalid model configuration.');
function profileFor(provider, profile = {}) {
  if (!/^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(provider) || !profile || typeof profile !== 'object' || Array.isArray(profile) ||
      (profile.apiKeyEnv !== undefined && !isCredentialRefName(profile.apiKeyEnv)) ||
      (profile.models !== undefined && (!Array.isArray(profile.models) || profile.models.some(m => typeof m?.id !== 'string' || !m.id)))) throw invalid();
  // Only configuration metadata is public. Secrets, custom headers and executable auth forms are never projected.
  const { apiKeyEnv, models } = structuredClone(profile);
  return { ...(apiKeyEnv && { apiKeyEnv }), ...(models && { models: models.map(({ id, name, input, contextWindow, maxTokens, reasoningEfforts }) =>
    ({ id, name, input, contextWindow, maxTokens, reasoningEfforts })) }) };
}

export function modelConfig({ home, env = home ? process.env : {}, codexAuthPath, emit = () => {} }, supported) {
  const projection = env.CHAT_MODEL_PROJECTION ?? env.AMBIENT_MODEL_PROJECTION;
  const local = home && !projection ? join(home, 'models.json') : undefined;
  const openAICodex = subscription(codexAuthPath ?? (projection ? join(dirname(projection), 'codex-auth.json') : home && join(home, 'codex-auth.json')));
  let profiles = new Map();
  let refs = new Map();
  let catalog = projection ? [] : undefined;
  let revision = 0;
  if (local) {
    try {
      const document = JSON.parse(readFileSync(local, 'utf8'));
      for (const [id, profile] of Object.entries(document.providers ?? {})) profiles.set(id, profileFor(id, profile));
      for (const [ref, value] of Object.entries(document.refs ?? {})) refs.set(credentialRef(ref), apiKey(value));
    } catch (error) { if (error.code !== 'ENOENT') throw invalid(); }
  }

  function update(nextProfiles, nextRefs) {
    if (projection || catalog) throw new Error('Model settings are managed externally.');
    if (local) {
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const temporary = local + '.' + randomUUID();
      const data = { providers: Object.fromEntries(nextProfiles), refs: Object.fromEntries(nextRefs) };
      writeFileSync(temporary, JSON.stringify(data) + '\n', { mode: 0o600, flag: 'wx', flush: true });
      renameSync(temporary, local);
    }
    profiles = nextProfiles;
    refs = nextRefs;
  }
  function value(ref) {
    return refs.get(credentialRef(ref)) ?? (!catalog && !projection ? normalizeApiKey(env[ref]).value : undefined);
  }
  const credentials = {
    async describe(ref) { return { configured: Boolean(value(ref)), writable: !projection && !catalog }; },
    async resolve(ref) { const key = value(ref); return key ? { value: key } : undefined; },
    async set(ref, key) {
      update(profiles, new Map(refs).set(credentialRef(ref), apiKey(key)));
      emit('credentials/reference-updated', ref);
    },
  };
  const settings = {
    get writable() { return !projection && !catalog; },
    describe() { return [{ ns: namespace, revision, value: { providers: structuredClone(Object.fromEntries(profiles)) } }]; },
    async mutate(ns, operations, expected) {
      if (expected !== revision) throw Object.assign(new Error('Model settings changed.'), { code: 'SETTINGS_CONFLICT' });
      const next = new Map(profiles);
      for (const { op, path, value } of operations) {
        const [section, id, field] = path;
        if (ns !== namespace || op !== 'set' || section !== 'providers' || !supported(id) ||
            !(path.length === 2 || (path.length === 3 && field === 'apiKeyEnv'))) throw invalid();
        next.set(id, profileFor(id, field ? { ...next.get(id), apiKeyEnv: value } : value));
      }
      update(next, refs);
      revision++;
      emit('llm/models-updated');
    },
  };

  // Validate the entire revision before publication. Revoked keys must not fall back to disk or environment.
  function applyProjection({ providers, catalog: { models } }) {
    const next = new Map();
    const keys = new Map();
    const selected = new Set(models.map(item => item.provider));
    for (const [id, { profile, credentialRef: ref, apiKey: key }] of Object.entries(providers)) {
      if (!supported(id)) {
        if (selected.has(id) || profile || ref || key) throw invalid();
        continue;
      }
      if ((profile && ref && profile.apiKeyEnv !== ref) || (key !== undefined && !ref)) throw invalid();
      if (ref !== undefined) credentialRef(ref);
      if (key !== undefined) {
        const normalized = apiKey(key);
        if (keys.has(ref) && keys.get(ref) !== normalized) throw invalid();
        keys.set(ref, normalized);
      }
      next.set(id, profileFor(id, profile ?? (ref ? { apiKeyEnv: ref } : {})));
    }
    if (models.some(item => !next.has(item.provider) || typeof item.model !== 'string' || !item.model ||
        (item.contextWindow !== undefined && !(Number.isSafeInteger(item.contextWindow) && item.contextWindow > 0)) ||
        (item.inputModalities !== undefined && !Array.isArray(item.inputModalities)))) throw invalid();
    catalog = structuredClone(models);
    profiles = next;
    refs = keys;
    revision++;
    emit('llm/models-updated');
    emit('credentials/reference-updated');
  }
  return { credentials, settings, openAICodex, applyProjection, value, get profiles() { return profiles; }, get catalog() { return catalog; } };
}
