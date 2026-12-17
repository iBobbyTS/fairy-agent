import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../src/plugin.mjs', import.meta.url));
const patch = join(process.env.DSH_HOME, '.fairy-model-management.patch.yml');
const config = `- insert:\n    - id: fairy-model-management\n      name: ${JSON.stringify(source)}\n`;
if (await readFile(patch, 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
}) !== config) {
  const temporary = patch + '.new';
  await writeFile(temporary, config, { mode: 0o600 });
  await rename(temporary, patch);
}
