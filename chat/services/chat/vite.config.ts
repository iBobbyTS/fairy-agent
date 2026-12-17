import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [svelte()],
  css: {
    postcss: {
      plugins: [{
        postcssPlugin: 'katex-woff2-only',
        Once(root) {
          // Both Chat entry points inline fonts. Avoid bundling two fallback copies for modern browsers.
          root.walkAtRules('font-face', rule => {
            rule.walkDecls('src', declaration => {
              if (!declaration.value.startsWith('url(fonts/KaTeX_')) return;
              declaration.value = declaration.value.split(',')[0];
            });
          });
        },
      }],
    },
  },
  build: {
    emptyOutDir: false,
    lib: {
      entry: 'src/ui/chat.ts',
      formats: ['es'],
      fileName: () => 'chat.js',
      cssFileName: 'chat',
    },
  },
});
