import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'electron-vite';
import { katexWoff2OnlyPlugin } from './scripts/katex-woff2-plugin';

// The workspace consumes protocol source. The vendored package ships compiled JS.
const protocolSource = fileURLToPath(
  new URL('../../packages/sync-protocol/src/index.ts', import.meta.url),
);
const resolve = { alias: { '@ziegel-app/sync-protocol': protocolSource } };
const syncUrl =
  process.env.ZIEGEL_SYNC_URL?.trim() || 'https://sync.ziegel.app';

// electron-vite bundles devDependencies. Keep css-tree, Loro and PDF.js in
// dependencies so their relative data, WASM and worker paths resolve on disk.
export default defineConfig({
  main: {
    resolve,
    define: {
      __ZIEGEL_SYNC_URL__: JSON.stringify(syncUrl),
    },
    build: {
      license: { fileName: 'licenses.md' },
      rollupOptions: {
        input: {
          index: 'src/main/index.ts',
          'vector-search-worker': 'src/main/vector-search-worker.ts',
          cli: 'src/main/cli.ts',
        },
        output: { entryFileNames: '[name].js' },
      },
    },
  },
  preload: {
    resolve,
    build: {
      rollupOptions: {
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    resolve,
    plugins: [katexWoff2OnlyPlugin(), tailwindcss(), svelte()],
    build: {
      license: { fileName: 'licenses.md' },
      // Timing advisories depend on the machine's load during the build.
      rolldownOptions: { checks: { bundlerTimings: false } },
    },
  },
});
