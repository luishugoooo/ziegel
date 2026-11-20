import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'electron-vite';

export default defineConfig({
  main: {},
  preload: {
    build: {
      rollupOptions: {
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    plugins: [tailwindcss(), svelte()],
    build: {
      // Timing advisories depend on the machine's load during the build.
      rolldownOptions: { checks: { bundlerTimings: false } },
    },
  },
});
