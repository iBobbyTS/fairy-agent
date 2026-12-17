import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('release labels the monorepo commit but passes only model-management to Buildx', async t => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const component = join(root, 'model-management');
  const dir = await mkdtemp(join(tmpdir(), 'model-release-'));
  t.after(() => rm(dir, { recursive: true }));
  const sha = 'a'.repeat(40);
  await writeFile(join(dir, 'git'), `#!/bin/bash
[[ "$1" == -C && "$2" == "$COMPONENT" ]] || exit 80
case "$3 $4" in
  'status --porcelain') exit "$STATUS" ;;
  'rev-parse HEAD') echo "$SHA" ;;
  *) exit 81 ;;
esac
`, { mode: 0o700 });
  await writeFile(join(dir, 'docker'), '#!/bin/bash\nprintf \'%s\\n\' "$@"\nexit 82\n', { mode: 0o700 });
  const build = status => spawnSync(join(component, 'deploy/release.sh'), ['build', join(dir, 'bundle')], {
    cwd: root, encoding: 'utf8',
    env: { PATH: `${dir}:/bin:/usr/bin`, COMPONENT: component, SHA: sha, STATUS: String(status) }
  });
  assert.equal(build(78).status, 78, 'failed Git status must not authorize a build');
  const result = build(0);
  assert.equal(result.status, 82, result.stderr);
  const args = result.stdout.trim().split('\n');
  assert.deepEqual(args.slice(0, 2), ['buildx', 'build']);
  assert.equal(args.at(-1), component);
  assert.ok(args.includes(`org.opencontainers.image.revision=${sha}`));
  assert.ok(args.includes(`fairy/model-management:models-${sha.slice(0, 12)}`));
});
