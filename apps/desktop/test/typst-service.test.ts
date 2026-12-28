import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseTypstDiagnostics, TypstService } from '../src/main/typst-service';

let root: string;
let priorOverride: string | undefined;
const source = 'typst/main.typ';
const bundled = resolve(
  import.meta.dirname,
  '../resources/tinymist',
  process.platform === 'win32' ? 'tinymist.exe' : 'tinymist',
);

beforeEach(async () => {
  priorOverride = process.env.ZIEGEL_TINYMIST_BIN;
  delete process.env.ZIEGEL_TINYMIST_BIN;
  root = await realpath(await mkdtemp(join(tmpdir(), 'ziegel-typst-export-')));
  await mkdir(join(root, 'typst'));
  await writeFile(join(root, source), '= A paper');
});
afterEach(async () => {
  if (priorOverride === undefined) delete process.env.ZIEGEL_TINYMIST_BIN;
  else process.env.ZIEGEL_TINYMIST_BIN = priorOverride;
  await rm(root, { recursive: true, force: true });
});

test('parses ANSI, short, and annotated compiler diagnostics', () => {
  expect(
    parseTypstDiagnostics(
      '\x1b[31merror:\x1b[0m unknown variable\n  ┌─ typst/main.typ:2:6\n = hint: define it\n' +
        'typst/included.typ:1:3: warning: unused value',
    ),
  ).toEqual([
    {
      severity: 'error',
      message: 'unknown variable',
      file: source,
      line: 2,
      column: 6,
      hint: 'define it',
    },
    {
      severity: 'warning',
      message: 'unused value',
      file: 'typst/included.typ',
      line: 1,
      column: 3,
    },
  ]);
});

test.skipIf(process.platform === 'win32')(
  'uses the bundled compiler arguments and leaves the last PDF intact on failure',
  async () => {
    const binary = join(root, 'fake-tinymist');
    await writeFile(
      binary,
      `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [command, rootFlag, root, formatFlag, format, input, output] = process.argv.slice(2);
if (command !== 'compile' || rootFlag !== '--root' || process.cwd() !== root ||
    formatFlag !== '--format' || format !== 'pdf' || !output.endsWith('.pdf')) process.exit(2);
if (readFileSync(input, 'utf8') === 'invalid') {
  writeFileSync(output, 'partial output');
  console.error(input + ':1:1: error: invalid document');
  console.error(join(root, 'typst', 'chapter.typ') + ':3:2: error: broken chapter');
  console.error(join(root, '..', 'external.typ') + ':2:1: warning: external file');
  process.exit(1);
}
writeFileSync(output, '%PDF-1.7');
`,
      { mode: 0o755 },
    );
    process.env.ZIEGEL_TINYMIST_BIN = binary;
    const service = new TypstService();
    const output = join(root, 'Paper.pdf');
    expect(await service.exportPdf(root, source, output)).toEqual({
      success: true,
      diagnostics: [],
    });
    await writeFile(join(root, source), 'invalid');
    expect(await service.exportPdf(root, source, output)).toEqual({
      success: false,
      diagnostics: [
        {
          severity: 'error',
          message: 'invalid document',
          file: source,
          line: 1,
          column: 1,
        },
        {
          severity: 'error',
          message: 'broken chapter',
          file: 'typst/chapter.typ',
          line: 3,
          column: 2,
        },
        {
          severity: 'warning',
          message: 'external file',
          file: resolve(root, '..', 'external.typ'),
          line: 2,
          column: 1,
        },
      ],
    });
    expect(await readFile(output, 'utf8')).toBe('%PDF-1.7');
    expect(await readdir(root)).toEqual(
      expect.arrayContaining(['Paper.pdf', 'fake-tinymist', 'typst']),
    );
    expect(
      (await readdir(root)).some((path) => path.startsWith('.ziegel-')),
    ).toBe(false);
    await expect(
      service.exportPdf(root, '../main.typ', output),
    ).rejects.toThrow('Invalid workspace path');
  },
);

test('reports a missing packaged bundle', async () => {
  const service = new TypstService({ resourcesPath: root });
  expect(
    await service.exportPdf(root, source, join(root, 'Paper.pdf')),
  ).toMatchObject({
    success: false,
    diagnostics: [
      { message: expect.stringContaining('Bundled tinymist binary not found') },
    ],
  });
});

test.skipIf(!existsSync(bundled))(
  'exports a PDF with the real bundle',
  async () => {
    const output = join(root, 'Paper.pdf');
    expect(
      await new TypstService().exportPdf(root, source, output),
    ).toMatchObject({ success: true });
    expect((await readFile(output)).subarray(0, 5).toString()).toBe('%PDF-');
    await writeFile(join(root, source), '#include "chapter.typ"');
    await writeFile(join(root, 'typst', 'chapter.typ'), '#undefined_variable');
    expect(
      await new TypstService().exportPdf(root, source, output),
    ).toMatchObject({
      success: false,
      diagnostics: [{ severity: 'error', file: 'typst/chapter.typ', line: 1 }],
    });

    // Multi-manuscript isolation: deeply nested /references.bib and legacy ../references.bib
    // export cleanly even while another manuscript in the same workspace fails to compile.
    await writeFile(
      join(root, 'references.bib'),
      '@article{ziegel2026, author={Ada}, title={Ziegel}, year={2026}}\n',
    );
    await mkdir(join(root, 'typst', '2026', 'neurips'), { recursive: true });
    await writeFile(
      join(root, 'typst', '2026', 'neurips', 'paper.typ'),
      '= NeurIPS\nSee @ziegel2026.\n#bibliography("/references.bib")\n',
    );
    await writeFile(
      join(root, 'typst', 'legacy.typ'),
      '= Legacy\nSee @ziegel2026.\n#bibliography("../references.bib")\n',
    );
    const service = new TypstService();
    try {
      expect(
        await service.exportPdf(
          root,
          'typst/2026/neurips/paper.typ',
          join(root, 'NeurIPS.pdf'),
        ),
      ).toEqual({ success: true, diagnostics: [] });
      expect(
        await service.exportPdf(
          root,
          'typst/legacy.typ',
          join(root, 'Legacy.pdf'),
        ),
      ).toEqual({ success: true, diagnostics: [] });
    } finally {
      service.dispose();
    }
  },
);
