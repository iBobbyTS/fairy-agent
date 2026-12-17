import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [svelte()],
  build: {
    lib: {
      entry: 'memory-ui.ts',
      formats: ['es'],
      fileName: () => 'memory-ui.js',
      cssFileName: 'memory-ui',
    },
  },
});
