import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';

const root = join(import.meta.dir, '../../..');

export const FIREFOX_SOURCE_PATHS = [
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
] as const;

interface RootPackageJson {
  name?: string;
  private?: boolean;
  license?: string;
  packageManager?: string;
  catalog?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/**
 * Produce a self-contained root package.json for the Firefox AMO source archive.
 * Strips the desktop postinstall hook and non-extension workspace scripts while
 * preserving the catalog versions required by `@ziegel/shared`.
 */
export function createSourceRootPackageJson(rootPkg: RootPackageJson) {
  const sharedCatalogKeys = ['fast-xml-parser', 'parse5'] as const;
  const catalog: Record<string, string> = {};
  for (const key of sharedCatalogKeys) {
    const version = rootPkg.catalog?.[key];
    if (version) catalog[key] = version;
  }

  const devDependencies: Record<string, string> = {};
  for (const key of ['typescript', '@types/bun'] as const) {
    const version = rootPkg.devDependencies?.[key];
    if (version) devDependencies[key] = version;
  }

  return {
    name: rootPkg.name ?? 'ziegel',
    private: true,
    license: rootPkg.license ?? 'MPL-2.0',
    ...(rootPkg.packageManager
      ? { packageManager: rootPkg.packageManager }
      : {}),
    workspaces: ['packages/*', 'apps/*'],
    scripts: {
      'build:extension': 'bun run --cwd apps/extension build',
      'build:extension:firefox': 'bun run --cwd apps/extension build:firefox',
      'build:extension:chromium': 'bun run --cwd apps/extension build:chromium',
      typecheck: 'bun run --cwd apps/extension typecheck',
      test: 'bun test apps/extension packages/shared',
    },
    ...(Object.keys(devDependencies).length > 0 ? { devDependencies } : {}),
    ...(Object.keys(catalog).length > 0 ? { catalog } : {}),
  };
}

/**
 * Produce a minimal `@ziegel/ui` package.json exposing only the brand mark and
 * CSS design tokens imported by `@ziegel/extension`, without Svelte or
 * `@ziegel/editor` workspace dependencies that are absent from the source bundle.
 */
export function createSourceUiPackageJson(uiPkg: {
  name?: string;
  version?: string;
  license?: string;
}) {
  return {
    name: uiPkg.name ?? '@ziegel/ui',
    version: uiPkg.version ?? '0.1.0',
    private: true,
    license: uiPkg.license ?? 'MPL-2.0',
    type: 'module',
    exports: {
      './brand-mark': './src/brand-mark.ts',
      './styles/tokens.css': './src/styles/tokens.css',
    },
  };
}

export async function stageFirefoxSourceTree(
  repoRoot: string,
  stageDir: string,
  commit?: string,
): Promise<{ version: string }> {
  await mkdir(stageDir, { recursive: true });
  let rootPkg: RootPackageJson;
  let uiPkg: { name?: string; version?: string; license?: string };
  let version: string;

  if (commit) {
    const tarPath = join(stageDir, '.source.tar');
    await $`git -C ${repoRoot} archive --format=tar --output=${tarPath} ${commit} -- ${[...FIREFOX_SOURCE_PATHS]}`.quiet();
    await $`tar -xf ${tarPath} -C ${stageDir}`.quiet();
    await rm(tarPath, { force: true });

    rootPkg =
      (await $`git -C ${repoRoot} show ${`${commit}:package.json`}`.json()) as RootPackageJson;
    uiPkg =
      (await $`git -C ${repoRoot} show ${`${commit}:packages/ui/package.json`}`.json()) as {
        name?: string;
        version?: string;
        license?: string;
      };
    const manifest =
      (await $`git -C ${repoRoot} show ${`${commit}:apps/extension/src/manifest.json`}`.json()) as {
        version: string;
      };
    version = manifest.version;
  } else {
    for (const relPath of FIREFOX_SOURCE_PATHS) {
      const src = join(repoRoot, relPath);
      const dst = join(stageDir, relPath);
      await mkdir(join(dst, '..'), { recursive: true });
      await cp(src, dst, { recursive: true });
    }
    rootPkg = JSON.parse(
      await readFile(join(repoRoot, 'package.json'), 'utf8'),
    ) as RootPackageJson;
    uiPkg = JSON.parse(
      await readFile(join(repoRoot, 'packages/ui/package.json'), 'utf8'),
    ) as { name?: string; version?: string; license?: string };
    const manifest = JSON.parse(
      await readFile(
        join(repoRoot, 'apps/extension/src/manifest.json'),
        'utf8',
      ),
    ) as { version: string };
    version = manifest.version;
  }

  await writeFile(
    join(stageDir, 'package.json'),
    `${JSON.stringify(createSourceRootPackageJson(rootPkg), null, 2)}\n`,
  );
  await mkdir(join(stageDir, 'packages/ui'), { recursive: true });
  await writeFile(
    join(stageDir, 'packages/ui/package.json'),
    `${JSON.stringify(createSourceUiPackageJson(uiPkg), null, 2)}\n`,
  );

  return { version };
}

async function createZipFromDirectory(sourceDir: string, outputZip: string) {
  await rm(outputZip, { force: true });
  // Prefer Python's stdlib zipfile for deterministic, cross-platform ZIP output.
  await $`python3 -c ${`
import os, sys, zipfile
src, dst = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dst, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for dirpath, dirnames, filenames in os.walk(src):
        dirnames.sort()
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, src).replace(os.sep, "/")
            info = zipfile.ZipInfo(rel, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            with open(full, "rb") as f:
                zf.writestr(info, f.read())
`} ${sourceDir} ${outputZip}`.quiet();
}

if (import.meta.main) {
  const commit = (
    await $`git -C ${root} rev-parse --verify HEAD`.text()
  ).trim();
  const stageDir = await mkdtemp(join(tmpdir(), 'ziegel-firefox-source-'));
  try {
    const { version } = await stageFirefoxSourceTree(root, stageDir, commit);
    const releaseName = `ziegel-connector-${version}`;
    const outputDirectory = join(root, 'release', releaseName);
    const output = join(outputDirectory, `${releaseName}-firefox-source.zip`);
    await mkdir(outputDirectory, { recursive: true });
    await createZipFromDirectory(stageDir, output);
    console.info(`Created Firefox source bundle at ${output}`);
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
}
