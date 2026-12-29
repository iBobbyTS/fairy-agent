import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { codexAccount, loadApiKeys } from '../src/credentials.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('local and SSH login use stdin, verify the private store and skip signed-in targets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-login-'));
  t.after(() => rm(dir, { recursive: true }));
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH, REAL_NODE: process.execPath,
    FAIRY_LOGIN_TMP_ROOT: dir, LOGIN_LOG: join(dir, 'login') };
  const fake = (name, body) => writeFile(join(dir, name), '#!/bin/bash\nset -eu\n' + body, { mode: 0o700 });
  await fake('node', `
if [[ "$2" == login ]]; then
  echo "$FAIRY_HOME" >> "$LOGIN_LOG"
  echo 'private-url'
  echo '{"version":1,"credential":{"type":"oauth","access":"test-access","refresh":"private-refresh","accountId":"fixture","expires":4102444800000}}' > "$FAIRY_HOME/.openai-codex-auth.json"
else
  exec "$REAL_NODE" "$@"
fi`);
  await fake('docker', `
[[ "$1 $2" == '--context colima-fairy' ]]
if [[ "$3" == ps ]]; then echo abcdef123456; exit; fi
[[ "$3 $4 $5" == 'exec -i abcdef123456' ]]
shift 5
exec target "$@"`);
  await fake('ssh', `
while (( $# > 1 )); do shift; done
[[ "$1" == "sudo -n sh -ec "* ]]
exec bash -c "$1"`);
  await fake('sudo', `
[[ "$1 $2 $3 $5" == '-n sh -ec sh' ]]
shift 5
exec target "$@"`);
  await fake('target', `
export FAIRY_HOME="$STORE"
[[ "$*" != *private-refresh* ]]
[[ "$1" == node && "$2" == /app/src/codex-cli.mjs ]]
shift 2
exec "$REAL_NODE" src/codex-cli.mjs "$@"`);
  for (const args of [['codex-login-local'], ['codex-login', 'fixture']]) {
    env.STORE = join(dir, args[0]);
    for (const flags of [[], [], ['--force']]) {
      const result = spawnSync(join(root, 'deploy/release.sh'), [...args, ...flags], { cwd: root, env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr, /private-url|private-refresh|test-access/);
    }
    const file = join(env.STORE, '.openai-codex-auth.json');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(await readFile(file)).credential.refresh, 'private-refresh');
  }
  const homes = (await readFile(env.LOGIN_LOG, 'utf8')).trim().split('\n');
  assert.equal(homes.length, 4);
  for (const home of homes) await assert.rejects(readdir(home), { code: 'ENOENT' });
});

test('an existing private key store survives blank keys and preserves unrelated data during rotation', async t => {
  const home = await mkdtemp(join(tmpdir(), 'fairy-keys-'));
  t.after(() => rm(home, { recursive: true }));
  const path = join(home, '.credentials.yaml');
  const before = 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: saved\n  OTHER: private\n# operator record\nrecords:\n  service/entry: { kind: api-key }\n';
  await writeFile(path, before, { mode: 0o600 });
  assert.deepEqual(await loadApiKeys(home, { DEEPSEEK_API_KEY: '  ' }), { DEEPSEEK_API_KEY: 'saved' });
  assert.equal(await readFile(path, 'utf8'), before);
  await loadApiKeys(home, { OPENCODE_GO_API_KEY: 'go', DEEPSEEK_API_KEY: 'updated' });
  assert.deepEqual(await loadApiKeys(home, {}), { DEEPSEEK_API_KEY: 'updated', OPENCODE_GO_API_KEY: 'go' });
  const after = await readFile(path, 'utf8');
  assert.match(after, /OTHER: private/);
  assert.match(after, /# operator record/);
  assert.match(after, /service\/entry: .*kind: api-key/);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  for (const bad of ['refs: {}', 'version: 1\nrefs: [', 'version: 1\nrefs: {DEEPSEEK_API_KEY: false}']) {
    await writeFile(path, bad);
    await assert.rejects(loadApiKeys(home, { DEEPSEEK_API_KEY: 'overwrite' }));
    assert.equal(await readFile(path, 'utf8'), bad);
  }
  await writeFile(path, before);
  await chmod(path, 0o644);
  await assert.rejects(loadApiKeys(home, {}));
});

test('the CLI and monitor share the private store and rotate each refresh token only once', async t => {
  const home = await mkdtemp(join(tmpdir(), 'fairy-rotation-'));
  t.after(() => rm(home, { recursive: true }));
  const account = codexAccount(home);
  const cli = (command, input, expected = 0) => {
    const result = spawnSync(process.execPath, ['src/codex-cli.mjs', ...command.split(' ')], {
      cwd: root, env: { FAIRY_HOME: home }, encoding: 'utf8', input,
    });
    assert.equal(result.status, expected, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /sensitive|secret-access|initial-token|rotated-token/);
    return result.stdout;
  };
  const original = { type: 'oauth', access: 'secret-access', refresh: 'initial-token', expires: Date.now() + 60_000, accountId: 'fixture' };
  const doc = JSON.stringify({ version: 1, credential: original });
  cli('import', doc);
  assert.equal(JSON.parse(cli('status --json')).status, 'signed-in');
  for (const bad of ['sensitive', doc.replace('initial-token', ''), doc.replace(String(original.expires), '1')]) {
    cli('import', bad, 2);
    assert.deepEqual(await account.read(), original);
  }
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } };
  const access = 'e30.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.fixture';
  let exchanges = 0;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.url, 'https://auth.openai.com/oauth/token');
    assert.match(await request.text(), /initial-token/);
    exchanges++;
    return Response.json({ access_token: access, refresh_token: 'rotated-token', expires_in: 3600 });
  });
  await Promise.all([account.refresh(original), codexAccount(home).refresh(original)]);
  assert.equal(exchanges, 1);
  const rotated = await account.read();
  assert.equal(rotated.access, access);
  assert.equal(rotated.refresh, 'rotated-token');
  assert.ok(rotated.expires > original.expires);
  cli('logout');
  assert.equal(JSON.parse(cli('status --json', undefined, 1)).status, 'signed-out');
  await account.refresh(rotated);
  assert.equal(await account.read(), undefined);
  assert.equal(exchanges, 1);
});
