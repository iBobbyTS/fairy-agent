import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));

test('local and SSH login use stdin, verify the DSH store and skip signed-in targets', async t => {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13).replace('T', '-');
  const parent = join(root, '.agent-work/tmp/codex-login-' + stamp);
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, 'fixture-'));
  t.after(() => rm(dir, { recursive: true }));
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH, REAL_NODE: process.execPath,
    LOGIN_LOG: join(dir, 'login') };
  const fake = (name, body) => writeFile(join(dir, name), '#!/bin/bash\nset -eu\n' + body, { mode: 0o700 });
  await fake('node', `
if [[ "$2" == login ]]; then
  echo "$DSH_HOME" >> "$LOGIN_LOG"
  echo 'private-url'
  echo '{"version":1,"credential":{"type":"oauth","access":"test-access","refresh":"private-refresh","accountId":"fixture","expires":4102444800000}}' > "$DSH_HOME/.openai-codex-auth.json"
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
export DSH_HOME="$STORE"
[[ "$*" != *private-refresh* ]]
if [[ "$1" == node && "$2" == /app/* ]]; then
  exec "$REAL_NODE" node_modules/dsh-codex/lib/bin.js status --json
fi
shift
exec "$REAL_NODE" "$@"`);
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
