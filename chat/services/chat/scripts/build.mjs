import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { build } from 'vite';

const require = createRequire(import.meta.url);
const promptBuild = new URL('../dist/.openui-prompt/', import.meta.url);
const rendererDir = new URL('../dist/openui/', import.meta.url);

if (process.argv[2] === '--prompt') {
  await build({
    configFile: false,
    plugins: [svelte({ prebundleSvelteLibraries: false })],
    logLevel: 'error',
    esbuild: { jsx: 'automatic' },
    build: {
      ssr: 'src/openui/prompt.ts',
      outDir: promptBuild.pathname,
      emptyOutDir: true,
    },
  });
  try {
    const { prompt } = await import(new URL('prompt.js', promptBuild));
    await writeFile(new URL('../dist/openui-prompt.txt', import.meta.url), prompt);
  } finally {
    await rm(promptBuild, { recursive: true, force: true });
  }
} else {
  await build();
  await build({
    configFile: false,
    plugins: [svelte({ prebundleSvelteLibraries: false })],
    logLevel: 'error',
    esbuild: { jsx: 'automatic' },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      outDir: rendererDir.pathname,
      emptyOutDir: true,
      lib: {
        entry: 'src/openui/renderer.ts',
        formats: ['es'],
        fileName: () => 'renderer.js',
        cssFileName: 'renderer',
      },
    },
  });
  await copyFile(require.resolve('maplibre-gl/dist/maplibre-gl-worker.mjs'), new URL('map-worker.js', rendererDir));
  for (const file of ['index.html', 'standalone.js']) {
    await copyFile(new URL('../src/ui/' + file, import.meta.url), new URL('../dist/' + file, import.meta.url));
  }
  const [css, chat] = await Promise.all(['chat.css', 'chat.js'].map(file =>
    readFile(new URL('../dist/' + file, import.meta.url), 'utf8'),
  ));
  await writeFile(new URL('../dist/chat-portal.js', import.meta.url),
    'const chatStyles = document.createElement("style");\n' +
    'chatStyles.textContent = ' + JSON.stringify(css) + ';\n' +
    'document.head.append(chatStyles);\n' + chat);
}
