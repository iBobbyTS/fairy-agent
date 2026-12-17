import {mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';

const result = await build({configFile: 'vite.config.ts'});
const outputs = [result].flat().flatMap(entry => "output" in entry ? entry.output : []);
const script = outputs.find(entry => entry.type === 'chunk' && entry.isEntry);
// What the shell is made of and loads at once, and what it loads when it needs it, as the field a text file is written in.
const modules = outputs.filter(entry => entry.type === 'chunk' && !entry.isEntry);
const styles = outputs.filter(entry => entry.type === 'asset' && entry.fileName.endsWith('.css'));
if (!script || outputs.length !== 1 + modules.length + styles.length) {
  throw Error('The Portal shell must build as browser modules with optional CSS: ' + outputs.map(entry => entry.fileName).join(', '));
}
const [colors, portalCss] = await Promise.all([
  readFile(new URL(import.meta.resolve('@agent/ui/colors.css')), 'utf8'),
  readFile(new URL('../src/portal.css', import.meta.url), 'utf8'),
]);
const css = [...styles.map(entry => entry.source), colors, portalCss].join('\n');
// The Worker serves the shell and its modules from addresses of their own, so each finds the others there.
const address = new Map([[script.fileName, '/__portal/shell.js'],
  ...modules.map(entry => [entry.fileName, '/__portal/chunks/' + entry.fileName])]);
const placed = code => code.replace(/(["'])\.\/([^"']+)\1/g, (whole, quote, path) => address.has(path) ? quote + address.get(path) + quote : whole);
const output = new URL('../.portal-shell/', import.meta.url);
await mkdir(output, {recursive: true});
const destination = new URL('portal.mjs', output);
const contents = 'export const script = ' + JSON.stringify(placed(script.code)) + ';\n' +
  'export const modules = ' + JSON.stringify(Object.fromEntries(modules.map(entry => [entry.fileName, placed(entry.code)]))) + ';\n' +
  'export const css = ' + JSON.stringify(css) + ';\n';
const previous = await readFile(destination, 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
if (previous !== contents) {
  const staging = await mkdtemp(fileURLToPath(new URL('build-', output)));
  try {
    const file = join(staging, 'portal.mjs');
    await writeFile(file, contents);
    await rename(file, destination);
  } finally {
    await rm(staging, {recursive: true, force: true});
  }
}