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
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === 'capabilities') {
  ${fakeNoscoCapabilities('0.4.0')}
} else if (args[0] === 'serve') {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    if (req.op === 'shutdown') {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { shutdown: true } }) + '\\n');
      process.exit(0);
    }
    if (req.op === 'inspect') {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ...${JSON.stringify(noscoInspection())}, req, args } }) + '\\n');
    } else if (req.op === 'header') {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { schema_version: 2, title: req.input, req, args } }) + '\\n');
    } else if (req.op === 'parse-citation') {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { schema_version: 2, title: req.text, req, args } }) + '\\n');
    } else if (req.op === 'fulltext') {
      writeFileSync(req.output, JSON.stringify({
        ...${JSON.stringify(noscoDocument(1))}, req, args, output: req.output,
        header: { schema_version: 2, abstract_text: 'x'.repeat(33 * 1024 * 1024) }
      }));
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { output: req.output } }) + '\\n');
    }
  });
} else {
  console.error(\`error: unrecognized subcommand '\${args[0]}'\`);
  process.exit(2);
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
  try {
    expect(await missingModels.inspectPdf(pdf, { maxPages: 4 })).toMatchObject({
      req: { op: 'inspect', input: pdf, max_pages: 4 },
    });
    await expect(missingModels.processFulltext(pdf)).rejects.toMatchObject({
      category: 'models-missing',
    });
    await expect(
      new NoscoService({ binary: join(dir, 'missing') }).inspectPdf(pdf),
    ).rejects.toMatchObject({ category: 'binary-missing' });
  } finally {
    nosco.dispose();
    missingModels.dispose();
  }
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
  try {
    expect(await nosco.processHeader(pdf)).toMatchObject({
      req: { op: 'header', input: pdf },
      args: ['serve', '--models', models],
    });
    const result = await nosco.processFulltext(pdf);
    expect(result.header.abstract_text?.length).toBe(33 * 1024 * 1024);
    const { output, req } = result as typeof result & {
      output: string;
      req: Record<string, unknown>;
    };
    expect(req).toMatchObject({ op: 'fulltext', input: pdf, output });
    expect(await Bun.file(output).exists()).toBe(false);
    expect(await nosco.parseCitation('--title with spaces')).toMatchObject({
      req: { op: 'parse-citation', text: '--title with spaces' },
    });
    await settings.update({ noscoSource: 'managed' });
    expect((await settings.get()).noscoBinaryPath).toBeUndefined();
    expect((await nosco.checkAvailability()).binaryFound).toBe(false);
  } finally {
    nosco.dispose();
  }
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

test('reuses a persistent nosco serve worker and lets pending requests finish after an upgrade', async () => {
  const serveBinary = join(dir, 'nosco-serve');
  const updatedBinary = join(dir, 'nosco-updated');
  const started = join(dir, 'request-started');
  const finish = join(dir, 'finish-request');
  await writeFile(join(models, 'fulltext.gcrf'), '');
  await writeFile(
    serveBinary,
    `#!${process.execPath}
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === 'capabilities') {
  ${fakeNoscoCapabilities('0.4.0')}
  process.exit(0);
}
if (args[0] === 'serve') {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    if (req.op === 'shutdown') {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { shutdown: true } }) + '\\n');
      process.exit(0);
    }
    if (req.op === 'inspect') {
      if (req.input === '/tmp/pending.pdf') {
        writeFileSync(${JSON.stringify(started)}, '');
        while (!existsSync(${JSON.stringify(finish)})) await Bun.sleep(5);
      }
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ...${JSON.stringify(noscoInspection())}, pid: process.pid, input: req.input } }) + '\\n');
    } else if (req.op === 'parse-citation') {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { schema_version: 2, title: req.text, pid: process.pid } }) + '\\n');
    } else if (req.op === 'fulltext') {
      if (req.output) {
        writeFileSync(req.output, JSON.stringify({ ...${JSON.stringify(noscoDocument(1))}, pid: process.pid, output: req.output }));
        process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { output: req.output } }) + '\\n');
      } else {
        process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ...${JSON.stringify(noscoDocument(1))}, pid: process.pid } }) + '\\n');
      }
    }
  });
}
`,
    { mode: 0o755 },
  );
  await writeFile(
    updatedBinary,
    (await Bun.file(serveBinary).text()).replaceAll('0.4.0', '0.5.0'),
    {
      mode: 0o755,
    },
  );
  let selectedBinary = serveBinary;
  const nosco = new NoscoService({
    getSettings: () => ({ noscoSource: 'managed' }),
    managed: async () => ({ binary: selectedBinary, models }),
    serveIdleTimeoutMs: 5_000,
  });
  try {
    const [a, b, c] = await Promise.all([
      nosco.inspectPdf('/tmp/paper-a.pdf'),
      nosco.parseCitation('Vaswani et al. 2017'),
      nosco.processFulltext('/tmp/paper-b.pdf'),
    ]);
    const pidA = (a as unknown as { pid?: number }).pid;
    const pidB = (b as unknown as { pid?: number }).pid;
    const pidC = (c as unknown as { pid?: number; output?: string }).pid;
    const output = (c as unknown as { output?: string }).output;
    expect(pidA).toBeGreaterThan(0);
    expect(pidA).toBe(pidB);
    expect(pidB).toBe(pidC);
    expect(output).toBeDefined();
    if (output) expect(await Bun.file(output).exists()).toBe(false);

    expect((await nosco.checkAvailability()).version).toBe('0.4.0');
    const pending = nosco.inspectPdf('/tmp/pending.pdf');
    void pending.catch(() => undefined);
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await Bun.file(started).exists()) break;
      await Bun.sleep(5);
    }
    expect(await Bun.file(started).exists()).toBe(true);
    selectedBinary = updatedBinary;
    expect((await nosco.checkAvailability()).version).toBe('0.5.0');
    const upgraded = await nosco.inspectPdf('/tmp/upgraded.pdf');
    expect((upgraded as unknown as { pid?: number }).pid).not.toBe(pidA);
    await writeFile(finish, '');
    expect(await pending).toMatchObject({ pid: pidA });
  } finally {
    nosco.dispose();
  }
});

test('handles malformed non-object serve responses without crashing and terminates the worker', async () => {
  const badServeBinary = join(dir, 'nosco-bad-serve');
  await writeFile(
    badServeBinary,
    `#!${process.execPath}
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === 'capabilities') {
  ${fakeNoscoCapabilities('0.4.0')}
  process.exit(0);
}
if (args[0] === 'serve') {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let count = 0;
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    count++;
    if (count === 1) {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: ${JSON.stringify(noscoInspection())} }) + '\\n');
    } else {
      process.stdout.write('null\\n');
    }
  });
}
`,
    { mode: 0o755 },
  );
  const nosco = new NoscoService({
    binary: badServeBinary,
    modelsDir: models,
    serveIdleTimeoutMs: 5_000,
  });
  try {
    await nosco.inspectPdf('/tmp/first.pdf');
    await expect(nosco.inspectPdf('/tmp/second.pdf')).rejects.toMatchObject({
      category: 'parse-failed',
    });
  } finally {
    nosco.dispose();
  }
});

test('distinguishes incompatible installations without serve from unexpected worker crashes', async () => {
  const unsupportedBinary = join(dir, 'nosco-no-serve');
  await writeFile(
    unsupportedBinary,
    `#!${process.execPath}
import { existsSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'capabilities') {
  ${fakeNoscoCapabilities('0.3.0')}
  process.exit(0);
}
console.error("error: unrecognized subcommand 'serve'");
process.exit(2);
`,
    { mode: 0o755 },
  );
  const incompatible = new NoscoService({
    binary: unsupportedBinary,
    modelsDir: models,
  });
  try {
    const burst = await Promise.allSettled(
      Array.from({ length: 20 }, (_, index) =>
        incompatible.inspectPdf(`/tmp/paper-${index}.pdf`),
      ),
    );
    expect(burst).toHaveLength(20);
    for (const outcome of burst) {
      expect(outcome.status).toBe('rejected');
      if (outcome.status === 'rejected') {
        expect(outcome.reason).toMatchObject({
          category: 'schema-incompatible',
        });
      }
    }
    expect(await incompatible.checkAvailability()).toMatchObject({
      available: false,
      canInspect: false,
      binaryFound: true,
      error: expect.stringContaining('serve'),
    });
    // Ordinary capability refresh (e.g. opening Settings) must preserve confirmed incompatibility.
    incompatible.refreshCapabilities();
    expect(await incompatible.checkAvailability()).toMatchObject({
      available: false,
      canInspect: false,
      binaryFound: true,
      error: expect.stringContaining('serve'),
    });
    incompatible.invalidateCapabilities();
    expect(await incompatible.checkAvailability()).toMatchObject({
      available: true,
      canInspect: true,
    });
  } finally {
    incompatible.dispose();
  }

  const crashMarker = join(dir, 'crashed-once');
  const flakyBinary = join(dir, 'nosco-flaky');
  await writeFile(
    flakyBinary,
    `#!${process.execPath}
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === 'capabilities') {
  ${fakeNoscoCapabilities('0.4.2')}
  process.exit(0);
}
if (args[0] === 'serve') {
  if (!existsSync(${JSON.stringify(crashMarker)})) {
    writeFileSync(${JSON.stringify(crashMarker)}, '');
    console.error('worker crashed unexpectedly');
    process.exit(1);
  }
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    if (req.op === 'shutdown') process.exit(0);
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: ${JSON.stringify(noscoInspection())} }) + '\\n');
  });
}
`,
    { mode: 0o755 },
  );
  const flaky = new NoscoService({ binary: flakyBinary, modelsDir: models });
  try {
    await expect(flaky.inspectPdf('/tmp/first.pdf')).rejects.toMatchObject({
      category: 'parse-failed',
    });
    expect(await flaky.inspectPdf('/tmp/second.pdf')).toMatchObject({
      schema_version: 2,
    });
  } finally {
    flaky.dispose();
  }
});

test('cleans up temporary full-text directory after late output on a retiring worker', async () => {
  await writeFile(join(models, 'fulltext.gcrf'), '');
  const recordedOutputPath = join(dir, 'late-output-path.txt');
  const slowBinary = join(dir, 'nosco-slow-fulltext');
  await writeFile(
    slowBinary,
    `#!${process.execPath}
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === 'capabilities') {
  ${fakeNoscoCapabilities('0.4.2')}
  process.exit(0);
}
if (args[0] === 'serve') {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    if (req.op === 'shutdown') process.exit(0);
    if (req.op === 'fulltext') {
      writeFileSync(${JSON.stringify(recordedOutputPath)}, req.output);
      setTimeout(() => {
        mkdirSync(dirname(req.output), { recursive: true });
        writeFileSync(req.output, JSON.stringify(${JSON.stringify(noscoDocument(1))}));
        process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { output: req.output } }) + '\\n');
      }, 120);
    } else if (req.op === 'inspect') {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: ${JSON.stringify(noscoInspection())} }) + '\\n');
      }, 220);
    }
  });
}
`,
    { mode: 0o755 },
  );
  const nosco = new NoscoService({
    binary: slowBinary,
    modelsDir: models,
    fulltextTimeoutMs: 50,
  });
  try {
    const slowFulltext = nosco.processFulltext('/tmp/slow.pdf');
    const keepAliveInspect = nosco.inspectPdf('/tmp/keepalive.pdf');
    await expect(slowFulltext).rejects.toMatchObject({ category: 'timeout' });
    expect(await keepAliveInspect).toMatchObject({ schema_version: 2 });
    // Give deferred async rm() a moment to complete after the retiring worker closes.
    const lateOutput = (await Bun.file(recordedOutputPath).text()).trim();
    for (let attempt = 0; attempt < 50; attempt++) {
      if (!(await Bun.file(lateOutput).exists())) break;
      await Bun.sleep(10);
    }
    expect(await Bun.file(lateOutput).exists()).toBe(false);
  } finally {
    nosco.dispose();
  }
});

test('defers full-text temp cleanup across worker disposal when a late write completes before exit', async () => {
  await writeFile(join(models, 'fulltext.gcrf'), '');
  const recordedOutputPath = join(dir, 'dispose-output-path.txt');
  const slowShutdownBinary = join(dir, 'nosco-slow-shutdown');
  await writeFile(
    slowShutdownBinary,
    `#!${process.execPath}
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === 'capabilities') {
  ${fakeNoscoCapabilities('0.4.2')}
  process.exit(0);
}
if (args[0] === 'serve') {
  let pendingWrite;
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    if (req.op === 'fulltext') {
      writeFileSync(${JSON.stringify(recordedOutputPath)}, req.output);
      pendingWrite = setTimeout(() => {
        mkdirSync(dirname(req.output), { recursive: true });
        writeFileSync(req.output, JSON.stringify(${JSON.stringify(noscoDocument(1))}));
        process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { output: req.output } }) + '\\n');
        process.exit(0);
      }, 120);
    } else if (req.op === 'shutdown') {
      // Simulate Nosco finishing the in-flight task before exiting.
      if (!pendingWrite) process.exit(0);
    }
  });
}
`,
    { mode: 0o755 },
  );
  const nosco = new NoscoService({
    binary: slowShutdownBinary,
    modelsDir: models,
  });
  try {
    const running = nosco.processFulltext('/tmp/disposed.pdf');
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await Bun.file(recordedOutputPath).exists()) break;
      await Bun.sleep(5);
    }
    expect(await Bun.file(recordedOutputPath).exists()).toBe(true);
    nosco.invalidateCapabilities();
    await expect(running).rejects.toMatchObject({ category: 'io-error' });
    const outputPath = (await Bun.file(recordedOutputPath).text()).trim();
    // Wait past the 120ms late write + worker exit and confirm deferred cleanup removed it.
    await Bun.sleep(160);
    for (let attempt = 0; attempt < 50; attempt++) {
      if (!(await Bun.file(outputPath).exists())) break;
      await Bun.sleep(10);
    }
    expect(await Bun.file(outputPath).exists()).toBe(false);
  } finally {
    nosco.dispose();
  }
});
