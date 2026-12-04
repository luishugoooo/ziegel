import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeNoscoDocument, type NoscoCallout } from '@ziegel/shared';
import { NoscoService } from '../src/main/nosco-service';
import { SettingsStore } from '../src/main/settings-store';
import { buildAugmentedEnv } from '../src/main/shell-env';
import {
  fakeNoscoCapabilities,
  noscoDocument,
  noscoInspection,
} from './fixtures/nosco-v2';

let dir: string;
let binary: string;
let models: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ziegel-nosco-test-'));
  binary = join(dir, 'nosco');
  models = join(dir, 'models');
  await mkdir(models);
  await writeFile(join(models, 'header.gcrf'), '');
  await writeFile(
    binary,
    `#!${process.execPath}
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeNoscoDocument, type NoscoCallout } from '@ziegel/shared';
const args = process.argv.slice(2);
if (args[0] === 'capabilities') {
  ${fakeNoscoCapabilities('0.4.0')}
} else if (args[0] === 'inspect') {
  console.log(JSON.stringify({ ...${JSON.stringify(noscoInspection())}, args }));
} else if (args[0] === 'parse-citation' || args.includes('header')) {
  console.log(JSON.stringify({ schema_version: 2, title: args.at(-1), args }));
} else {
  const output = args[args.indexOf('--output') + 1];
  writeFileSync(output, JSON.stringify({
    ...${JSON.stringify(noscoDocument(1))}, args, output,
    header: { schema_version: 2, abstract_text: 'x'.repeat(33 * 1024 * 1024) }
  }));
}
`,
    { mode: 0o755 },
  );
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test('caches capabilities and supports model-free inspection with literal arguments', async () => {
  const nosco = new NoscoService({ binary, modelsDir: models });
  expect(await nosco.checkAvailability()).toMatchObject({
    source: 'external',
    available: true,
    canInspect: true,
    modelMode: 'header',
    version: '0.4.0',
  });
  await writeFile(join(models, 'fulltext.gcrf'), '');
  expect((await nosco.checkAvailability()).modelMode).toBe('header');
  nosco.invalidateCapabilities();
  expect((await nosco.checkAvailability()).modelMode).toBe('full');

  const missingModels = new NoscoService({
    binary,
    modelsDir: join(dir, 'missing'),
  });
  expect(await missingModels.checkAvailability()).toMatchObject({
    available: false,
    binaryFound: true,
    canInspect: true,
    modelMode: 'none',
  });
  const pdf = join(dir, 'Paper with spaces.pdf');
  expect(await missingModels.inspectPdf(pdf, { maxPages: 4 })).toMatchObject({
    args: ['inspect', pdf, '--format', 'json', '--max-pages', '4'],
  });
  await expect(missingModels.processFulltext(pdf)).rejects.toMatchObject({
    category: 'models-missing',
  });
  await expect(
    new NoscoService({ binary: join(dir, 'missing') }).inspectPdf(pdf),
  ).rejects.toMatchObject({ category: 'binary-missing' });
});

test('honors explicit external settings and reads and cleans up large full-text files', async () => {
  const settings = new SettingsStore(dir);
  await settings.update({
    noscoSource: 'external',
    noscoBinaryPath: ` ${binary} `,
    noscoModelsPath: models,
  });
  expect(await settings.get()).toMatchObject({
    noscoSource: 'external',
    noscoBinaryPath: binary,
    noscoModelsPath: models,
  });
  await writeFile(join(models, 'fulltext.gcrf'), '');
  const nosco = new NoscoService({
    getSettings: () => settings.get(),
    env: {
      ...process.env,
      NOSCO_BIN: join(dir, 'bad'),
      NOSCO_MODELS: join(dir, 'missing'),
    },
  });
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
  const result = await nosco.processFulltext(pdf);
  expect(result.header.abstract_text?.length).toBe(33 * 1024 * 1024);
  const { output, args } = result as typeof result & {
    output: string;
    args: string[];
  };
  expect(args).toEqual([
    'process',
    pdf,
    '--models',
    models,
    '--mode',
    'fulltext',
    '--format',
    'json',
    '--output',
    output,
  ]);
  expect(await Bun.file(output).exists()).toBe(false);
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
  await settings.update({ noscoSource: 'managed' });
  expect((await settings.get()).noscoBinaryPath).toBeUndefined();
  expect((await nosco.checkAvailability()).binaryFound).toBe(false);
});

test('reports incompatible versions and malformed schemas', async () => {
  const nosco = new NoscoService({ binary });
  await writeFile(
    binary,
    `#!${process.execPath}\nconsole.log('{"schema_version":1}');\n`,
  );
  await expect(nosco.getCapabilities()).rejects.toMatchObject({
    category: 'schema-incompatible',
    cause: { kind: 'version' },
  });
  await writeFile(
    binary,
    `#!${process.execPath}\nconsole.log('{"schema_version":2}');\n`,
  );
  await expect(nosco.getCapabilities()).rejects.toMatchObject({
    category: 'schema-incompatible',
    cause: { kind: 'schema' },
  });
});

test('adds static PATH entries while preserving system precedence', () => {
  expect(
    buildAugmentedEnv(
      { PATH: '/system/bin', SHELL: '/missing' },
      'linux',
      '/home/test',
    )
      .PATH?.split(':')
      .slice(0, 3),
  ).toEqual(['/system/bin', '/home/test/.cargo/bin', '/home/test/.local/bin']);
});

test('validates nested versions and UTF-8 callout spans at the document boundary', () => {
  const marker: NoscoCallout = {
    kind: 'Bibr',
    start: 2,
    end: 5,
    text: '[1]',
    target_ids: ['b1'],
    target_groups: [['b1']],
    target_match: 'single',
  };
  const makeDocument = (start: number) =>
    noscoDocument(1, {
      body: [
        {
          elements: [
            {
              Paragraph: {
                text: 'é[1]',
                callouts: [{ ...marker, start }],
              },
            },
          ],
        },
      ],
      references: [{ schema_version: 2, id: 'b1' }],
    });
  const doc = makeDocument(2);
  expect(decodeNoscoDocument(doc)).toEqual(doc);
  expect(() => decodeNoscoDocument(makeDocument(1))).toThrow(
    'invalid UTF-8 byte span',
  );
  expect(() =>
    decodeNoscoDocument({
      ...doc,
      references: [{ id: 'b1', schema_version: 1 }],
    }),
  ).toThrow('Document.references[0].schema_version');
});
