import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { $ } from 'bun';

const root = join(import.meta.dir, '../../..');
const sourcePaths = [
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'README.md',
  'tsconfig.base.json',
  'apps/extension',
  'packages/shared/src',
  'packages/shared/package.json',
  'packages/shared/tsconfig.json',
  'packages/ui/src/brand-mark.ts',
  'packages/ui/src/styles/tokens.css',
  'scripts/brand-mark.ts',
];

export async function firefoxSourceArchive(format: 'zip' | 'tar' = 'zip') {
  const commit = (
    await $`git -C ${root} rev-parse --verify HEAD`.text()
  ).trim();
  const readJson = (path: string) =>
    $`git -C ${root} show ${`${commit}:${path}`}`.json();
  const { version } = await readJson('apps/extension/src/manifest.json');
  const { name, license, packageManager, catalog, devDependencies } =
    await readJson('package.json');
  const ui = await readJson('packages/ui/package.json');

  // Keep the extension workspaces installable without the desktop postinstall
  // or the UI package's Svelte/editor dependency tree.
  const manifests = {
    'package.json': {
      name,
      private: true,
      license,
      packageManager,
      catalog,
      devDependencies,
      workspaces: ['packages/*', 'apps/*'],
      scripts: {
        'build:extension:firefox': 'bun run --cwd apps/extension build:firefox',
      },
    },
    'packages/ui/package.json': {
      name: ui.name,
      version: ui.version,
      license: ui.license,
      private: true,
      type: 'module',
      exports: {
        './brand-mark': './src/brand-mark.ts',
        './styles/tokens.css': './src/styles/tokens.css',
      },
    },
  };
  const files = Object.entries(manifests).map(
    ([path, value]) =>
      `--add-virtual-file=${path}:${JSON.stringify(value, null, 2)}\n`,
  );
  const archive =
    await $`git -C ${root} archive --format=${format} ${files} ${commit} -- ${sourcePaths}`.quiet();
  return { version, bytes: archive.stdout };
}

if (import.meta.main) {
  const { version, bytes } = await firefoxSourceArchive();
  const releaseName = `ziegel-connector-${version}`;
  const outputDirectory = join(root, 'release', releaseName);
  const output = join(outputDirectory, `${releaseName}-firefox-source.zip`);
  await mkdir(outputDirectory, { recursive: true });
  await Bun.write(output, bytes);
  console.info(`Created Firefox source bundle at ${output}`);
}
