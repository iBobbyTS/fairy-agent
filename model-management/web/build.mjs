import {mkdir, writeFile} from 'node:fs/promises';
import {svelte} from '@sveltejs/vite-plugin-svelte';
import {build} from 'vite';

const result = await build({
  configFile: false,
  plugins: [svelte()],
  build: {write: false, target: 'es2022', lib: {entry: 'src/panel.ts', formats: ['es']}},
});
const outputs = [result].flat().flatMap(entry => 'output' in entry ? entry.output : []);
const script = outputs.find(entry => entry.type === 'chunk' && entry.isEntry);
const styles = outputs.filter(entry => entry.type === 'asset' && entry.fileName.endsWith('.css'));
if (!script || outputs.length !== 1 + styles.length) throw new Error('The Model settings panel must build as a single browser module.');

const css = styles.map(entry => entry.source).join('\n');
const destination = new URL('./dist/', import.meta.url);
await mkdir(destination, {recursive: true});
await writeFile(new URL('panel.js', destination),
  'const panelStyle = document.createElement("style");\n' +
  'panelStyle.textContent = ' + JSON.stringify(css) + ';\n' +
  'document.head.append(panelStyle);\n' + script.code);
