import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectManager } from '../src/main/project-manager';
import {
  buildAugmentedEnv,
  extractSentinelPath,
  mergePaths,
} from '../src/main/shell-env';
import { parseTypstDiagnostics, TypstService } from '../src/main/typst-service';

let scratch: string;
let root: string;
let projects: ProjectManager;
let typst: TypstService;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'maple-typst-test-'));
  root = join(scratch, 'project');
  projects = new ProjectManager({ registryDir: join(scratch, 'registry') });
  await projects.createProject(root, 'Research');
  typst = new TypstService(() => projects.getActivePath());
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

test('compiles the starter, previews an unsaved multipage buffer with relative imports, and exports PDF', async () => {
  expect(await typst.checkAvailability()).toMatchObject({
    available: true,
    version: expect.stringContaining('typst '),
  });

  const original = await projects.readTypstFile('typst/main.typ');
  const starter = await typst.compile('typst/main.typ');
  expect(starter.diagnostics).toEqual([]);
  expect(starter.pages).toHaveLength(1);
  expect(starter.pages[0]).toContain('<svg');

  await projects.createTypstFile('typst/chapter.typ', 'A local include');
  const preview = await typst.compile(
    'typst/main.typ',
    '#include "chapter.typ"\n#pagebreak()\nSecond page\n#bibliography("../references.bib")',
  );
  expect(preview.diagnostics).toEqual([]);
  expect(preview.pages).toHaveLength(2);
  expect(preview.pages.every((page) => page.includes('<svg'))).toBe(true);
  expect(await projects.readTypstFile('typst/main.typ')).toBe(original);
  expect((await readdir(join(root, 'typst'))).sort()).toEqual([
    'chapter.typ',
    'main.typ',
  ]);

  const output = join(scratch, 'paper.pdf');
  expect(await typst.exportPdf(root, 'typst/main.typ', output)).toMatchObject({
    success: true,
  });
  expect((await readFile(output)).subarray(0, 5).toString()).toBe('%PDF-');
});

test('returns real CLI diagnostics at the unsaved document path', async () => {
  const result = await typst.compile(
    'typst/main.typ',
    'A manuscript\n#inexistent-variable',
  );
  expect(result.success).toBe(false);
  expect(result.pages).toEqual([]);
  expect(result.diagnostics).toContainEqual({
    severity: 'error',
    message: expect.stringContaining('unknown variable'),
    file: 'typst/main.typ',
    line: 2,
    column: 1,
    hint: expect.any(String),
  });
  expect(await readdir(join(root, 'typst'))).toEqual(['main.typ']);
});

test('compiles and exports a project with unrelated symbolic links', async () => {
  const bin = join(root, '.venv', 'bin');
  await mkdir(bin, { recursive: true });
  await symlink(join(scratch, 'missing-python'), join(bin, 'python'));
  await symlink(join(scratch, 'missing-asset'), join(root, 'asset-link'));

  const result = await typst.compile('typst/main.typ');
  expect(result).toMatchObject({ success: true, diagnostics: [] });
  expect(result.pages).toHaveLength(1);

  const output = join(scratch, 'paper.pdf');
  expect(await typst.exportPdf(root, 'typst/main.typ', output)).toEqual({
    success: true,
    diagnostics: [],
  });

  // A missing parent directory forces the same fallback as a read-only project.
  const draft = await typst.compile(
    'typst/drafts/new.typ',
    '#include "../main.typ"',
  );
  expect(draft).toMatchObject({ success: true, diagnostics: [] });
  expect(draft.pages).toHaveLength(1);
});

test('previews a buffer in a new subfolder without saving it', async () => {
  const result = await typst.compile(
    'typst/drafts/new.typ',
    '#bibliography("../../references.bib")\nDraft',
  );
  expect(result.diagnostics).toEqual([]);
  expect(result.pages).toHaveLength(1);
  expect(await readdir(join(root, 'typst'))).toEqual(['main.typ']);
});

test('parses short diagnostics with warnings, hints, and Windows paths', () => {
  const diagnostics = parseTypstDiagnostics(
    'C:\\research docs\\paper.typ:8:2: warning: unknown font family\n= hint: use a known family\nerror: compilation stopped',
  );
  expect(diagnostics).toEqual([
    {
      severity: 'warning',
      message: 'unknown font family',
      file: 'C:\\research docs\\paper.typ',
      line: 8,
      column: 2,
      hint: 'use a known family',
    },
    { severity: 'error', message: 'compilation stopped' },
  ]);
});

test('shell-env merges login shell and platform paths while preserving precedence and Windows Path key', () => {
  expect(
    extractSentinelPath(
      'welcome banner\n__MAPLE_PATH_START__/opt/custom/bin:/usr/bin__MAPLE_PATH_END__\n',
    ),
  ).toBe('/opt/custom/bin:/usr/bin');

  expect(
    mergePaths(['/usr/bin:~/bin', '/opt/homebrew/bin:/usr/bin'], {
      platform: 'darwin',
      homeDir: '/Users/ada',
    }),
  ).toBe('/usr/bin:/Users/ada/bin:/opt/homebrew/bin');

  const darwinEnv = buildAugmentedEnv(
    { PATH: '/usr/bin:/bin' },
    {
      platform: 'darwin',
      homeDir: '/Users/ada',
      shellPath: '/Users/ada/.local/bin:/usr/bin',
    },
  );
  expect(darwinEnv.PATH?.split(':')).toEqual([
    '/usr/bin',
    '/bin',
    '/Users/ada/.local/bin',
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
    '/opt/local/bin',
    '/Users/ada/.cargo/bin',
    '/Users/ada/.nix-profile/bin',
    '/nix/var/nix/profiles/default/bin',
  ]);

  const winEnv = buildAugmentedEnv(
    { Path: 'C:\\Windows\\System32' },
    { platform: 'win32', homeDir: 'C:\\Users\\ada' },
  );
  expect(winEnv.Path).toContain('C:\\Windows\\System32');
  expect(winEnv.Path).toContain('C:\\Users\\ada\\.cargo\\bin');
  expect(winEnv.PATH).toBeUndefined();
});

test('TypstService refreshes runtime env on ENOENT to detect on-PATH typst before falling back', async () => {
  const binDir = join(scratch, 'path-typst');
  await mkdir(binDir, { recursive: true });
  const fakeTypst = join(binDir, 'typst');
  await writeFile(
    fakeTypst,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "typst 0.15.1 (on-path)"; exit 0; fi\nexit 0\n',
    { mode: 0o755 },
  );

  let refreshes = 0;
  const service = new TypstService(() => projects.getActivePath(), 'typst', {
    resolveEnv: async (refresh) => {
      if (refresh) {
        refreshes += 1;
        return { ...process.env, PATH: `${binDir}:/usr/bin:/bin` };
      }
      return { ...process.env, PATH: '' };
    },
  });

  expect(await service.checkAvailability()).toMatchObject({
    available: true,
    version: 'typst 0.15.1 (on-path)',
    binaryPath: 'typst',
    managed: false,
  });
  expect(refreshes).toBe(1);
});
