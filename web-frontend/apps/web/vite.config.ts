import {svelte} from '@sveltejs/vite-plugin-svelte';
import {defineConfig} from 'vite';

export default defineConfig({
  plugins: [svelte()],
  build: {
    write: false,
    target: 'es2022',
    lib: {entry: 'src/main.ts', formats: ['es'], fileName: 'portal'},
    modulePreload: false,
    rollupOptions: {output: {chunkFileNames: 'chunk-[hash].js'}},
  },
});
