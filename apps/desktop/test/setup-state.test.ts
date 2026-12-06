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
import type {
  EmbeddingsAvailability,
  NoscoAvailability,
} from '../src/shared/ipc';
import {
  canInstallEmbeddings,
  formatApproxDownloadSize,
  isEmbeddingsReady,
  isEmbeddingsRecommended,
  isNoscoReady,
  needsEmbeddingsSetup,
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

function makeEmbeddings(
  overrides: Partial<EmbeddingsAvailability> = {},
): EmbeddingsAvailability {
  return {
    available: false,
    installed: false,
    enabled: false,
    binaryFound: false,
    modelFound: false,
    managed: true,
    runtimeVersion: 'b12655',
    modelId: 'embeddinggemma-2-Q8_0',
    hardware: {
      supported: true,
      meetsFloor: true,
      recommended: true,
      platform: 'linux/x64',
      totalMemoryBytes: 16 * 1024 ** 3,
      cpuCores: 8,
      hasSimd: true,
      toolsDiskFreeBytes: 20 * 1024 ** 3,
      downloadBytes: 333_152_354,
      reasons: [],
    },
    indexing: {
      state: 'idle',
      indexedSources: 0,
      totalSources: 0,
      indexedPassages: 0,
    },
    ...overrides,
  };
}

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

  test('evaluates embeddings recommendation, eligibility, readiness, and size labels', () => {
    const recommended = makeEmbeddings();
    const floorOnly = makeEmbeddings({
      hardware: { ...recommended.hardware, recommended: false },
    });
    const unsupported = makeEmbeddings({
      hardware: {
        ...recommended.hardware,
        supported: false,
        meetsFloor: false,
        recommended: false,
        reasons: ['No verified runtime'],
      },
    });
    const installedDisabled = makeEmbeddings({
      available: true,
      installed: true,
      binaryFound: true,
      modelFound: true,
      enabled: false,
    });
    const ready = makeEmbeddings({
      available: true,
      installed: true,
      binaryFound: true,
      modelFound: true,
      enabled: true,
    });

    expect(canInstallEmbeddings(recommended)).toBe(true);
    expect(isEmbeddingsRecommended(recommended)).toBe(true);
    expect(needsEmbeddingsSetup(recommended)).toBe(true);
    expect(isEmbeddingsReady(recommended)).toBe(false);

    expect(canInstallEmbeddings(floorOnly)).toBe(true);
    expect(isEmbeddingsRecommended(floorOnly)).toBe(false);
    expect(needsEmbeddingsSetup(floorOnly)).toBe(true);

    expect(canInstallEmbeddings(unsupported)).toBe(false);
    expect(isEmbeddingsRecommended(unsupported)).toBe(false);
    expect(needsEmbeddingsSetup(unsupported)).toBe(false);

    expect(isEmbeddingsReady(installedDisabled)).toBe(false);
    expect(needsEmbeddingsSetup(installedDisabled)).toBe(true);

    expect(isEmbeddingsReady(ready)).toBe(true);
    expect(needsEmbeddingsSetup(ready)).toBe(false);
    expect(isEmbeddingsRecommended(ready)).toBe(true);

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

  test('skips probing Nosco and embeddings once setupCompleted is persisted', async () => {
    await store.update({ setupCompleted: true });
    let probedNosco = false;
    let probedEmbeddings = false;
    const state = await resolveFirstRunSetupState(
      store,
      async () => {
        probedNosco = true;
        return missingNosco;
      },
      async () => {
        probedEmbeddings = true;
        return makeEmbeddings();
      },
      () => 12_759_425,
    );

    expect(state).toEqual({ completed: true });
    expect(probedNosco).toBe(false);
    expect(probedEmbeddings).toBe(false);
  });

  test('resolves Nosco, embeddings, and download size on first run', async () => {
    const embeddings = makeEmbeddings();
    const state = await resolveFirstRunSetupState(
      store,
      async () => missingNosco,
      async () => embeddings,
      () => 12_759_425,
    );

    expect(state).toEqual({
      completed: false,
      nosco: missingNosco,
      noscoDownloadBytes: 12_759_425,
      embeddings,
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
