import { $ } from 'bun';

await $`bun ${import.meta.dir}/setup-tinymist.ts`;
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
await $`install-electron && electron-vite dev`.env(env);
