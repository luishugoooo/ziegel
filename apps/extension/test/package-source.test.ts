import { expect, test } from 'bun:test';
import { firefoxSourceArchive } from '../scripts/package-source';

test('Firefox source archive contains standalone workspace manifests and their inputs', async () => {
  const { bytes } = await firefoxSourceArchive('tar');
  const files = await new Bun.Archive(bytes).files();
  const manifest = async (path: string) =>
    JSON.parse((await files.get(path)?.text()) ?? '');
  const root = await manifest('package.json');
  expect(root.scripts.postinstall).toBeUndefined();
  expect(root.catalog.parse5).toBeDefined();
  expect(files.has('bun.lock')).toBe(false);
  const ui = await manifest('packages/ui/package.json');
  expect(ui.dependencies).toBeUndefined();
  for (const path of Object.values<string>(ui.exports)) {
    expect(files.has(`packages/ui/${path.slice(2)}`)).toBe(true);
  }
  for (const path of [
    'scripts/brand-mark.ts',
    'packages/shared/package.json',
    'apps/extension/scripts/build.ts',
  ]) {
    expect(files.has(path)).toBe(true);
  }
});
