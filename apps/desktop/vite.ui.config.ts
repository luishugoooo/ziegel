import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';
import { katexWoff2OnlyPlugin } from './scripts/katex-woff2-plugin';

const desktopDir = import.meta.dirname;
const bootstrapPath = resolve(desktopDir, 'src/ui-harness/bootstrap.ts');
const previewPagePath = resolve(desktopDir, 'src/ui-harness/preview-page.ts');
const harnessServerPath = resolve(
  desktopDir,
  'src/ui-harness/harness-server.mts',
);
const VIRTUAL_BOOTSTRAP_URL = '/@ziegel-harness/bootstrap';
const DEFAULT_PORT = 4179;

interface HarnessMiddleware {
  middleware(req: IncomingMessage, res: ServerResponse): void;
  dispose(): Promise<void>;
}

function ziegelUiHarnessPlugin(): Plugin {
  let harness: HarnessMiddleware | undefined;
  return {
    name: 'ziegel-ui-harness',
    apply: 'serve',
    resolveId(id) {
      if (id === VIRTUAL_BOOTSTRAP_URL) return bootstrapPath;
      return null;
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        return html
          .replace(
            /frame-src\s+[^;"]+/,
            "frame-src 'self' http://127.0.0.1:* http://localhost:*",
          )
          .replace(
            /<script\s+type="module"\s+src="\/src\/main\.ts(?:\?[^"]*)?"><\/script>/,
            `<script type="module" src="${VIRTUAL_BOOTSTRAP_URL}"></script>`,
          );
      },
    },
    async configureServer(server) {
      const backend = (await server.ssrLoadModule(harnessServerPath)) as {
        createHarnessMiddleware(): HarnessMiddleware;
      };
      harness = backend.createHarnessMiddleware();
      server.middlewares.use('/__harness/api', harness.middleware);

      server.middlewares.use('/__harness/preview.html', (_req, res, next) => {
        void server
          .ssrLoadModule(previewPagePath)
          .then((mod) => {
            const html = (
              mod as { renderMockPreviewHtml: () => string }
            ).renderMockPreviewHtml();
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(html);
          })
          .catch(next);
      });
    },
    async closeServer() {
      await harness?.dispose();
    },
  };
}

export default defineConfig({
  root: resolve(desktopDir, 'src/renderer'),
  plugins: [
    katexWoff2OnlyPlugin(),
    tailwindcss(),
    svelte({ configFile: resolve(desktopDir, 'svelte.config.js') }),
    ziegelUiHarnessPlugin(),
  ],
  resolve: {
    alias: {
      '@ziegel-app/sync-protocol': resolve(
        desktopDir,
        '../../packages/sync-protocol/src/index.ts',
      ),
    },
  },
  ssr: { noExternal: [/^@ziegel\//] },
  server: {
    port: Number(process.env.PORT) || DEFAULT_PORT,
    strictPort: true,
    fs: {
      allow: [resolve(desktopDir, '../..')],
    },
  },
});
