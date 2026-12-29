import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const check = process.argv.includes('--check');
const require = createRequire(import.meta.url);
const output = await mkdtemp(join(tmpdir(), 'dsh-desktop-plugin-'));
const directory = fileURLToPath(new URL('./plugin/', import.meta.url));
try {
  execFileSync(process.execPath, [
    require.resolve('typescript/bin/tsc'), '-p', join(directory, 'tsconfig.json'),
    '--outDir', output,
  ], { stdio: 'inherit' });
  // The Desktop package includes the compiled plugin and needs no compiler.
  for (const file of ['index', 'notifications', 'delegations', 'dreams', 'dream-project', 'dream-notes', 'dream-input', 'client']) {
    const source = await readFile(join(output, file + '.js'), 'utf8');
    const generated = '// Generated from ' + file + '.ts by npm run build:plugin.\n' + source;
    const target = join(directory, file + '.js');
    if (check) {
      if (generated !== await readFile(target, 'utf8')) {
        throw Error('plugin/' + file + '.js is out of date. Run npm run build:plugin.');
      }
    } else {
      await writeFile(target, generated);
    }
  }
} finally {
  await rm(output, { recursive: true, force: true });
}
