import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SettingsStore } from '../src/main/settings-store';
import { resolveFirstRunSetupState } from '../src/main/setup-state';
import {
  formatToolchainProgress,
  toolchainProgressPercent,
} from '../src/renderer/src/lib/toolchain-progress';
import type { NoscoAvailability } from '../src/shared/ipc';
import {
  formatApproxDownloadSize,
  isNoscoReady,
  needsNoscoInstall,
  shouldShowFirstRunSetup,
} from '../src/shared/setup';

const fullNosco: NoscoAvailability = {
  source: 'managed',
  available: true,
  binaryFound: true,
  modelsFound: true,
  version: '0.2.0',
  modelMode: 'full',
};

const headerOnlyNosco: NoscoAvailability = {
  source: 'managed',
  available: true,
  binaryFound: true,
  modelsFound: true,
  version: '0.2.0',
  modelMode: 'header',
};

const missingNosco: NoscoAvailability = {
  source: 'managed',
  available: false,
  binaryFound: false,
  modelsFound: false,
  modelMode: 'none',
  error: 'Nosco could not run.',
};

describe('first-run setup helpers', () => {
  test('detects when Nosco installation is needed or ready', () => {
    expect(isNoscoReady(null)).toBe(false);
    expect(isNoscoReady(fullNosco)).toBe(true);
    expect(isNoscoReady(headerOnlyNosco)).toBe(false);
    expect(isNoscoReady(missingNosco)).toBe(false);
    expect(needsNoscoInstall(null)).toBe(false);
    expect(needsNoscoInstall(undefined)).toBe(false);
    expect(needsNoscoInstall(fullNosco)).toBe(false);
    expect(needsNoscoInstall(headerOnlyNosco)).toBe(true);
    expect(needsNoscoInstall(missingNosco)).toBe(true);
    expect(
      needsNoscoInstall({
        available: false,
        modelMode: 'full',
      }),
    ).toBe(true);
  });

  test('formats approximate download size labels', () => {
    expect(formatApproxDownloadSize(undefined)).toBeUndefined();
    expect(formatApproxDownloadSize(0)).toBeUndefined();
    expect(formatApproxDownloadSize(12_759_425)).toBe('~13 MB');
    expect(formatApproxDownloadSize(333_152_354)).toBe('~333 MB');
  });

  test('decides whether to show the first-run setup screen', () => {
    expect(
      shouldShowFirstRunSetup({ completed: false, nosco: missingNosco }),
    ).toBe(true);
    expect(
      shouldShowFirstRunSetup({ completed: false, nosco: headerOnlyNosco }),
    ).toBe(true);
    expect(
      shouldShowFirstRunSetup({ completed: false, nosco: fullNosco }),
    ).toBe(true);
    expect(
      shouldShowFirstRunSetup({ completed: true, nosco: missingNosco }),
    ).toBe(false);
    expect(shouldShowFirstRunSetup({ completed: true })).toBe(false);
  });

  test('computes and formats toolchain install progress percentages', () => {
    expect(toolchainProgressPercent(null)).toBeNull();
    expect(
      toolchainProgressPercent({
        tool: 'nosco',
        stage: 'downloading',
        receivedBytes: 25,
        totalBytes: 100,
        message: 'Downloading PDF models…',
      }),
    ).toBe(25);
    expect(
      formatToolchainProgress({
        tool: 'nosco',
        stage: 'downloading',
        receivedBytes: 25,
        totalBytes: 100,
        message: 'Downloading PDF models…',
      }),
    ).toBe('Downloading PDF models… 25%');
    expect(
      toolchainProgressPercent({
        tool: 'nosco',
        stage: 'downloading',
        receivedBytes: 150,
        totalBytes: 100,
      }),
    ).toBe(100);
    expect(
      toolchainProgressPercent({
        tool: 'nosco',
        stage: 'verifying',
        message: 'Verifying…',
      }),
    ).toBeNull();
    expect(
      toolchainProgressPercent({
        tool: 'nosco',
        stage: 'done',
      }),
    ).toBe(100);
  });
});

describe('SettingsStore & resolveFirstRunSetupState', () => {
  let dir: string;
  let store: SettingsStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ziegel-setup-test-'));
    store = new SettingsStore(dir);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('persists setupCompleted alongside other app settings', async () => {
    expect(await store.get()).toEqual({ noscoSource: 'managed' });

    await store.update({ setupCompleted: true, projectsDir: '/tmp/ziegel' });
    expect(await store.get()).toEqual({
      noscoSource: 'managed',
      projectsDir: '/tmp/ziegel',
      setupCompleted: true,
    });

    await store.update({
      noscoSource: 'external',
      noscoModelsPath: '/tmp/models',
    });
    expect((await store.get()).setupCompleted).toBe(true);

    await store.update({ setupCompleted: false });
    expect((await store.get()).setupCompleted).toBeUndefined();
  });

  test('does not infer external Nosco configuration from obsolete path keys alone', async () => {
    await Bun.write(
      join(dir, 'settings.json'),
      JSON.stringify({
        noscoBinaryPath: '/usr/local/bin/nosco',
        noscoModelsPath: '/tmp/models',
      }),
    );
    expect(await store.get()).toEqual({ noscoSource: 'managed' });
  });

  test('skips probing Nosco once setupCompleted is persisted', async () => {
    await store.update({ setupCompleted: true });
    let probedNosco = false;
    const state = await resolveFirstRunSetupState(
      store,
      async () => {
        probedNosco = true;
        return missingNosco;
      },
      () => 12_759_425,
    );

    expect(state).toEqual({ completed: true });
    expect(probedNosco).toBe(false);
  });

  test('resolves Nosco and download size on first run', async () => {
    const state = await resolveFirstRunSetupState(
      store,
      async () => missingNosco,
      () => 12_759_425,
    );

    expect(state).toEqual({
      completed: false,
      nosco: missingNosco,
      noscoDownloadBytes: 12_759_425,
    });
    expect((await store.get()).setupCompleted).toBeUndefined();
  });

  test('shows setup when full Nosco is already available on first run', async () => {
    const state = await resolveFirstRunSetupState(store, async () => fullNosco);

    expect(state).toEqual({ completed: false, nosco: fullNosco });
    expect((await store.get()).setupCompleted).toBeUndefined();
  });

  test('prompts for setup when Nosco is missing or header-only', async () => {
    const missingState = await resolveFirstRunSetupState(
      store,
      async () => missingNosco,
    );
    expect(missingState).toEqual({ completed: false, nosco: missingNosco });
    expect((await store.get()).setupCompleted).toBeUndefined();

    const headerState = await resolveFirstRunSetupState(
      store,
      async () => headerOnlyNosco,
    );
    expect(headerState).toEqual({ completed: false, nosco: headerOnlyNosco });
    expect((await store.get()).setupCompleted).toBeUndefined();
  });
});
