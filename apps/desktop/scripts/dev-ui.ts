import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const DEFAULT_PORT = '4179';
const desktopDir = resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const viteBin = resolve(
  dirname(require.resolve('vite/package.json')),
  'bin/vite.js',
);

const userArgs = process.argv.slice(2);
const hasPortFlag = userArgs.some(
  (arg) => arg === '--port' || arg === '-p' || arg.startsWith('--port='),
);
const hasStrictPortFlag = userArgs.includes('--strictPort');

const viteArgs = [
  viteBin,
  '--config',
  resolve(desktopDir, 'vite.ui.config.ts'),
];
if (!hasPortFlag) {
  viteArgs.push('--port', process.env.PORT || DEFAULT_PORT);
}
if (!hasStrictPortFlag) {
  viteArgs.push('--strictPort');
}
viteArgs.push(...userArgs);

// Launch Vite via Node rather than Bun to avoid Vite 8 + vite-plugin-svelte ESM
// subpath quirks under Bun while keeping `bun run dev:ui` as the single entry.
const child = spawn(
  process.execPath.endsWith('node') ? process.execPath : 'node',
  viteArgs,
  {
    cwd: desktopDir,
    stdio: 'inherit',
    env: process.env,
  },
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    child.kill(signal);
  });
}

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
