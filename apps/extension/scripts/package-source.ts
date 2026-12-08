import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { $ } from 'bun';

const root = join(import.meta.dir, '../../..');
const sourcePaths = [
  'README.md',
  'package.json',
  'bun.lock',
  'tsconfig.base.json',
  'apps/extension',
  'packages/shared/src',
  'packages/shared/package.json',
  'packages/shared/tsconfig.json',
  'packages/ui',
  'scripts/brand-mark.ts',
];

const commit = (await $`git -C ${root} rev-parse --verify HEAD`.text()).trim();
const manifestPath = `${commit}:apps/extension/src/manifest.json`;
const { version } = (await $`git -C ${root} show ${manifestPath}`.json()) as {
  version: string;
};
const archive =
  await $`git -C ${root} archive --format=zip ${commit} -- ${sourcePaths}`.quiet();

const releaseName = `ziegel-connector-${version}`;
const outputDirectory = join(root, 'release', releaseName);
const output = join(outputDirectory, `${releaseName}-firefox-source.zip`);
await mkdir(outputDirectory, { recursive: true });
await Bun.write(output, archive.stdout);
console.info(`Created Firefox source bundle at ${output}`);
