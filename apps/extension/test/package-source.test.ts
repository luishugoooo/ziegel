import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createSourceRootPackageJson,
  createSourceUiPackageJson,
  stageFirefoxSourceTree,
} from '../scripts/package-source';

const repoRoot = resolve(import.meta.dir, '../../..');

let scratch: string;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-amo-source-test-'));
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe('Firefox AMO source archive staging', () => {
  test('rewrites root package.json without desktop postinstall and preserves shared catalog entries', () => {
    const rewritten = createSourceRootPackageJson({
      name: 'ziegel',
      license: 'MPL-2.0',
      packageManager: 'bun@1.5.0',
      catalog: {
        'fast-xml-parser': '^5.12.2',
        parse5: '^8.1.1',
        'loro-crdt': '^1.21.3',
      },
      devDependencies: {
        typescript: '^7.1.2',
        '@types/bun': '1.5.0',
        '@biomejs/biome': '2.6.12',
      },
    });

    expect(rewritten.scripts).not.toHaveProperty('postinstall');
    expect(rewritten.scripts['build:extension:firefox']).toBe(
      'bun run --cwd apps/extension build:firefox',
    );
    expect(rewritten.catalog).toEqual({
      'fast-xml-parser': '^5.12.2',
      parse5: '^8.1.1',
    });
    expect(rewritten.devDependencies).toEqual({
      typescript: '^7.1.2',
      '@types/bun': '1.5.0',
    });
  });

  test('rewrites @ziegel/ui package.json without @ziegel/editor or svelte dependencies', () => {
    const rewritten = createSourceUiPackageJson({
      name: '@ziegel/ui',
      version: '0.1.0',
      license: 'MPL-2.0',
    });

    expect(rewritten).not.toHaveProperty('dependencies');
    expect(rewritten).not.toHaveProperty('peerDependencies');
    expect(rewritten.exports).toEqual({
      './brand-mark': './src/brand-mark.ts',
      './styles/tokens.css': './src/styles/tokens.css',
    });
  });

  test('stages a self-contained workspace tree with all extension dependencies and no missing workspace refs', async () => {
    const { version } = await stageFirefoxSourceTree(repoRoot, scratch);
    expect(version).toMatch(/^\d+\.\d+\.\d+/);

    const stagedRootPkg = JSON.parse(
      await readFile(join(scratch, 'package.json'), 'utf8'),
    ) as { scripts: Record<string, string>; catalog?: Record<string, string> };
    expect(stagedRootPkg.scripts.postinstall).toBeUndefined();
    expect(stagedRootPkg.catalog?.['fast-xml-parser']).toBeDefined();
    expect(stagedRootPkg.catalog?.parse5).toBeDefined();

    const stagedUiPkg = JSON.parse(
      await readFile(join(scratch, 'packages/ui/package.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(stagedUiPkg.dependencies).toBeUndefined();

    // Verify all imported workspace files exist in the staged tree.
    for (const relPath of [
      'LICENSE',
      'THIRD_PARTY_NOTICES.md',
      'tsconfig.base.json',
      'scripts/brand-mark.ts',
      'packages/ui/src/brand-mark.ts',
      'packages/ui/src/styles/tokens.css',
      'packages/shared/package.json',
      'apps/extension/package.json',
      'apps/extension/scripts/build.ts',
    ]) {
      expect((await stat(join(scratch, relPath))).isFile()).toBe(true);
    }

    // Ensure the monorepo bun.lock referencing absent workspaces is not shipped.
    await expect(stat(join(scratch, 'bun.lock'))).rejects.toThrow();
  });
});
