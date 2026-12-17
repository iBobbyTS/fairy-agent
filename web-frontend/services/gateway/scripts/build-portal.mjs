import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';

const {values} = parseArgs({options: {chat: {type: 'string'}, models: {type: 'string'}}});
const output = new URL('../../../.portal-build/__portal/', import.meta.url);
await mkdir(output, {recursive: true});
await rm(new URL('memory.js', output), {force: true});
for (const [source, file] of [[values.chat, 'chat.js'], [values.models, 'model-settings.js']]) {
  const destination = new URL(file, output);
  if (source) await writeFile(destination, await readFile(source));
  else await rm(destination, {force: true});
}
