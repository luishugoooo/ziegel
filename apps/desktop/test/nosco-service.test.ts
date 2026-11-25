import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NoscoService } from '../src/main/nosco-service';
import { SettingsStore } from '../src/main/settings-store';

const header = [
  'header',
  'segmentation',
  'name-header',
  'date',
  'affiliation-address',
];
const fulltext = [
  'name-citation',
  'citation',
  'reference-segmenter',
  'fulltext',
  'figure',
  'table',
];
let dir: string;
let binary: string;
let models: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ziegel-nosco-test-'));
  binary = join(dir, 'nosco');
  models = join(dir, 'models');
  await mkdir(models);
  await writeFile(
    binary,
    `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('nosco 0.1.0');
else console.log(JSON.stringify({ title: args.at(-1), args }));
`,
    { mode: 0o755 },
  );
  for (const name of ['lexicon.glex', ...header.map((slug) => `${slug}.gcrf`)])
    await writeFile(join(models, name), '');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test('detects header, fulltext, missing models, and a missing executable', async () => {
  const nosco = new NoscoService({ binary, modelsDir: models });
  expect(await nosco.checkAvailability()).toMatchObject({
    available: true,
    binaryFound: true,
    modelsFound: true,
    modelMode: 'header',
    version: 'nosco 0.1.0',
  });
  for (const slug of fulltext)
    await writeFile(join(models, `${slug}.gcrf`), '');
  expect((await nosco.checkAvailability()).modelMode).toBe('full');
  expect(
    await new NoscoService({
      binary,
      modelsDir: join(dir, 'missing'),
    }).checkAvailability(),
  ).toMatchObject({
    available: false,
    binaryFound: true,
    modelsFound: false,
    modelMode: 'none',
    error: expect.stringContaining('nosco setup'),
  });
  expect(
    await new NoscoService({
      binary: join(dir, 'missing'),
      modelsDir: models,
    }).checkAvailability(),
  ).toMatchObject({
    available: false,
    binaryFound: false,
    modelsFound: true,
    error: expect.stringContaining('Settings'),
  });
});

test('uses settings ahead of environment paths and passes literal CLI arguments', async () => {
  const settings = new SettingsStore(dir);
  await Promise.all([
    settings.update({ noscoBinaryPath: ` ${binary} ` }),
    settings.update({ noscoModelsPath: models }),
  ]);
  expect(await new SettingsStore(dir).get()).toEqual({
    noscoBinaryPath: binary,
    noscoModelsPath: models,
  });
  const nosco = new NoscoService({
    getSettings: () => settings.get(),
    env: {
      ...process.env,
      NOSCO_BIN: join(dir, 'bad'),
      NOSCO_MODELS: join(dir, 'missing'),
    },
  });
  expect((await nosco.checkAvailability()).available).toBe(true);
  const pdf = join(dir, 'Paper with spaces.pdf');
  expect(await nosco.processHeader(pdf)).toMatchObject({
    args: [
      'process',
      pdf,
      '--models',
      models,
      '--mode',
      'header',
      '--format',
      'json',
    ],
  });
  expect(await nosco.processFulltext(pdf)).toMatchObject({
    args: [
      'process',
      pdf,
      '--models',
      models,
      '--mode',
      'fulltext',
      '--format',
      'json',
    ],
  });
  expect(await nosco.parseCitation('--title with spaces')).toMatchObject({
    args: [
      'parse-citation',
      '--models',
      models,
      '--format',
      'json',
      '--',
      '--title with spaces',
    ],
  });
  await settings.update({ noscoBinaryPath: ' ' });
  expect((await nosco.checkAvailability()).binaryFound).toBe(false);
});

test('recognizes an unpacked grobid-home model directory', async () => {
  const raw = join(dir, 'grobid-home');
  await mkdir(join(raw, 'lexicon'), { recursive: true });
  for (const slug of [...header, ...fulltext]) {
    const path = join(raw, 'models', slug);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'model.wapiti'), '');
  }
  expect(
    await new NoscoService({ binary, modelsDir: raw }).checkAvailability(),
  ).toMatchObject({ available: true, modelMode: 'full' });
});
