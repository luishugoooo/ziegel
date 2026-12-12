import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { mdsvex } from 'mdsvex';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    tailwindcss(),
    mdsvex({ extensions: ['.svx'] }),
    sveltekit({
      extensions: ['.svelte', '.svx'],
      adapter: adapter({
        pages: 'dist',
        assets: 'dist',
        strict: true,
      }),
    }),
  ],
});
