import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'electron-vite';
import { katexWoff2OnlyPlugin } from './scripts/katex-woff2-plugin';

// The workspace consumes protocol source. The published package ships compiled JS.
const protocolSource = fileURLToPath(
  new URL('../../packages/sync-protocol/src/index.ts', import.meta.url),
);
const resolve = { alias: { '@ziegel-app/sync-protocol': protocolSource } };
const externalizeDeps = {
  exclude: ['@ziegel/shared', '@ziegel/sync-core', '@ziegel-app/sync-protocol'],
};

export default defineConfig({
  main: {
    resolve,
    build: {
      externalizeDeps,
      rollupOptions: {
        input: {
          index: 'src/main/index.ts',
          'vector-search-worker': 'src/main/vector-search-worker.ts',
        },
        output: { entryFileNames: '[name].js' },
      },
    },
  },
  preload: {
    resolve,
    build: {
      externalizeDeps,
      rollupOptions: {
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    resolve,
    plugins: [katexWoff2OnlyPlugin(), tailwindcss(), svelte()],
    build: {
      // Timing advisories depend on the machine's load during the build.
      rolldownOptions: { checks: { bundlerTimings: false } },
    },
  },
});
