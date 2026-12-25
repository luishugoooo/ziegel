import { $ } from 'bun';

await $`bun ${import.meta.dir}/setup-tinymist.ts`;
await $`bun ${import.meta.dir}/setup-proofreader.ts`;
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const args = process.argv.slice(2);
const sandboxIndex = args.indexOf('--sandbox');
if (sandboxIndex >= 0) {
  const next = args[sandboxIndex + 1];
  if (next && !next.startsWith('-')) {
    env.ZIEGEL_DEV_SANDBOX_DIR = next;
  } else {
    env.ZIEGEL_DEV_SANDBOX = '1';
  }
}
if (args.includes('--setup') || args.includes('--dev-sandbox-setup')) {
  env.ZIEGEL_DEV_SANDBOX_SETUP = '1';
}

await $`install-electron && electron-vite dev`.env(env);
