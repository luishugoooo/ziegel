import { watch } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { generateIcons } from './generate-icons';

const src = join(import.meta.dir, '../src');
const dist = join(import.meta.dir, '../dist');

async function build(): Promise<void> {
  await mkdir(dist, { recursive: true });
  const result = await Bun.build({
    entrypoints: ['background', 'content', 'popup'].map((name) =>
      join(src, `${name}.ts`),
    ),
    outdir: dist,
    target: 'browser',
    format: 'iife',
    minify: true,
  });
  if (!result.success)
    throw new AggregateError(result.logs, 'Extension build failed');

  await Promise.all([
    generateIcons(join(dist, 'icons')),
    ...['manifest.json', 'popup.html', 'popup.css'].map((name) =>
      copyFile(join(src, name), join(dist, name)),
    ),
  ]);
  console.info('Built Maple Connector in apps/extension/dist');
}

if (process.argv.includes('--watch')) {
  let pending = false;
  let building = false;
  async function rebuild(): Promise<void> {
    pending = true;
    if (building) return;
    building = true;
    while (pending) {
      pending = false;
      try {
        await build();
      } catch (error) {
        console.error(error);
      }
    }
    building = false;
  }

  watch(src, { recursive: true }, () => {
    void rebuild();
  });
  await rebuild();
} else {
  await build();
}
