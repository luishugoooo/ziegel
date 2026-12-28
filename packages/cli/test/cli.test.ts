import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  isValidSourceHighlight,
  type SemanticPdfIndex,
  type SourceItem,
  WORKSPACE_AGENTS_MD,
  WORKSPACE_FORMAT_VERSION,
  type WorkspaceFileData,
} from '@ziegel/shared';
import {
  computePdfHighlightAnchor,
  noscoBBoxToNormalizedRect,
  readWorkspaceFromDisk,
  runCli,
  WORKSPACE_LOCK_PATH,
} from '../src/index';

function buildMinimalPdf(
  pages: Array<{ width: number; height: number; rotate?: number }>,
  text?: string,
): Uint8Array {
  const header = Buffer.from('%PDF-1.7\n%âãÏÓ\n', 'latin1');
  const pageIds = pages.map((_, idx) => 3 + idx);
  const stream = `BT /F1 14 Tf 50 650 Td (${text ?? ''}) Tj ET`;
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${text ? '/PageLabels << /Nums [0 << /S /r >>] >>' : ''} >>`,
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    ...pages.map(
      ({ width, height, rotate }) =>
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}]${rotate ? ` /Rotate ${rotate}` : ''} ${text ? `/Resources << /Font << /F1 ${pages.length + 3} 0 R >> >> /Contents ${pages.length + 4} 0 R` : '/Resources << >>'} >>`,
    ),
  ];
  if (text)
    objects.push(
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  let body = '';
  const offsets = objects.map((object, index) => {
    const offset = header.length + body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`;
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${header.length + body.length}\n%%EOF\n`;
  return Buffer.concat([header, Buffer.from(body + xref + trailer)]);
}

let scratch: string;
let workspaceDir: string;
let pdfSha256: string;

async function execCli(
  argv: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(argv, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    cwd: options.cwd ?? workspaceDir,
    env: options.env ?? {
      HOME: scratch,
      XDG_CONFIG_HOME: join(scratch, 'cfg'),
    },
  });
  return { exitCode, stdout, stderr };
}

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-cli-test-'));
  workspaceDir = join(scratch, 'research-workspace');
  await mkdir(join(workspaceDir, '.ziegel', 'sources'), { recursive: true });
  await mkdir(join(workspaceDir, '.ziegel', 'cache'), { recursive: true });
  await mkdir(join(workspaceDir, 'sources'), { recursive: true });
  await mkdir(join(workspaceDir, 'notes'), { recursive: true });

  const pdfBytes = buildMinimalPdf([
    { width: 612, height: 792 },
    { width: 612, height: 792 },
    { width: 612, height: 792 },
  ]);
  pdfSha256 = createHash('sha256').update(pdfBytes).digest('hex');
  await writeFile(join(workspaceDir, 'sources', 'smith2024.pdf'), pdfBytes);

  const semanticIndex: SemanticPdfIndex = {
    version: 2,
    sha256: pdfSha256,
    extractedAt: '2026-01-10T10:00:00.000Z',
    engine: 'nosco',
    noscoVersion: '0.2.0',
    extractionStatus: 'complete',
    physicalPageCount: 3,
    failedPages: [],
    pageLabels: ['1', '2', '3'],
    document: {
      schema_version: 2,
      extraction_status: 'complete',
      physical_page_count: 3,
      sampled_pages: 3,
      failed_pages: [],
      page_labels: ['1', '2', '3'],
      xmp_diagnostics: [],
      header: {
        schema_version: 2,
        title: 'Grounded Theory in Distributed Research Teams',
        abstract_text:
          'This qualitative interview study examines how distributed research teams coordinate literature synthesis.',
      },
      body: [
        {
          number: '1',
          title: 'Introduction',
          elements: [
            {
              Paragraph: {
                text: 'Research groups increasingly combine qualitative interviews with shared digital archives.',
                bboxes: [{ page: 1, x: 72, y: 180, width: 468, height: 28 }],
              },
            },
          ],
        },
        {
          number: '4',
          title: 'Results',
          elements: [
            {
              Paragraph: {
                text: 'Across 28 semi-structured interviews, teams that anchored highlights directly to primary PDFs reduced citation errors by 64% and cut synthesis turnaround time in half.',
                bboxes: [
                  { page: 2, x: 72, y: 200, width: 468, height: 14 },
                  { page: 2, x: 72, y: 218, width: 468, height: 14 },
                  { page: 2, x: 72, y: 236, width: 320, height: 14 },
                ],
              },
            },
            {
              Paragraph: {
                text: 'Participants consistently preferred lightweight shared tags over rigid hierarchical taxonomies during early thematic coding.',
                bboxes: [
                  { page: 2, x: 72, y: 740, width: 468, height: 14 },
                  { page: 3, x: 72, y: 80, width: 400, height: 14 },
                ],
              },
            },
          ],
        },
      ],
    },
  };
  await writeFile(
    join(workspaceDir, '.ziegel', 'cache', `${pdfSha256}.json`),
    JSON.stringify(semanticIndex, null, 2),
  );

  const workspaceFile: WorkspaceFileData = {
    meta: {
      id: 'proj-test-1',
      name: 'Qualitative Synthesis',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      version: WORKSPACE_FORMAT_VERSION,
    },
    collections: [
      {
        id: 'col-methods',
        name: 'Methods',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    noteCollections: [],
    noteCollectionIds: {},
  };
  await writeFile(
    join(workspaceDir, '.ziegel', 'workspace.json'),
    JSON.stringify(workspaceFile, null, 2),
  );

  const sources: SourceItem[] = [
    {
      id: 'src-smith',
      citekey: 'smith2024',
      type: 'article',
      title: 'Grounded Theory in Distributed Research Teams',
      authors: [{ kind: 'person', first: 'Ada', last: 'Smith' }],
      year: '2024',
      venue: 'CSCW',
      abstract:
        'A qualitative interview study of distributed research teams coordinating literature synthesis.',
      tags: ['interviews'],
      collectionIds: ['col-methods'],
      attachments: [
        {
          kind: 'pdf',
          path: 'sources/smith2024.pdf',
          sha256: pdfSha256,
          pageLabels: ['1', '2', '3'],
        },
      ],
      highlights: [],
      createdAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    },
    {
      id: 'src-lee',
      citekey: 'lee2023',
      type: 'inproceedings',
      title: 'Ethnographic Fieldwork in Academic Labs',
      authors: [{ kind: 'person', first: 'Min', last: 'Lee' }],
      year: '2023',
      venue: 'CHI',
      abstract:
        'Longitudinal qualitative ethnography of doctoral researchers organizing reading notes.',
      tags: ['ethnography'],
      collectionIds: [],
      attachments: [],
      highlights: [],
      createdAt: '2026-01-03T00:00:00.000Z',
      updatedAt: '2026-01-03T00:00:00.000Z',
    },
    {
      id: 'src-patel',
      citekey: 'patel2025',
      type: 'article',
      title: 'Large-Scale Quantitative Benchmark of Citation Graphs',
      authors: [{ kind: 'person', first: 'Riya', last: 'Patel' }],
      year: '2025',
      venue: 'Scientometrics',
      abstract:
        'Statistical benchmark of 10 million citation links using graph embeddings.',
      tags: ['quantitative'],
      collectionIds: [],
      readBy: ['local'],
      attachments: [],
      highlights: [],
      createdAt: '2026-01-04T00:00:00.000Z',
      updatedAt: '2026-01-04T00:00:00.000Z',
    },
  ];
  for (const source of sources) {
    await writeFile(
      join(workspaceDir, '.ziegel', 'sources', `${source.id}.json`),
      JSON.stringify(source, null, 2),
    );
  }
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe('CLI parsing, help, and workspace discovery', () => {
  test('renders root and subcommand help cleanly', async () => {
    const root = await execCli(['--help']);
    expect(root.exitCode).toBe(0);
    expect(root.stdout).toContain('ziegel — CLI for Ziegel');
    expect(root.stdout).toContain('smart-collections');

    const sub = await execCli(['highlights', 'add', '--help']);
    expect(sub.exitCode).toBe(0);
    expect(sub.stdout).toContain('--text <passage>');
    expect(sub.stdout).toContain('amber (default)');
  });

  test('resolves nearest ancestor workspace from nested subdirectory and reports status', async () => {
    const nested = join(workspaceDir, 'typst', 'chapters');
    await mkdir(nested, { recursive: true });
    const res = await execCli(['status', '--json'], { cwd: nested });
    expect(res.exitCode).toBe(0);
    const data = JSON.parse(res.stdout);
    expect(data).toMatchObject({
      mode: 'standalone',
      workspace: {
        id: 'proj-test-1',
        name: 'Qualitative Synthesis',
      },
      counts: {
        sources: 3,
        highlights: 0,
        notes: 0,
        collections: 1,
        smartCollections: 0,
      },
    });
  });

  test('ziegel init creates minimal AGENTS.md and protects custom AGENTS.md unless --force', async () => {
    const first = await execCli(['init', '--json']);
    expect(first.exitCode).toBe(0);
    expect(JSON.parse(first.stdout).status).toBe('created');
    expect(await readFile(join(workspaceDir, 'AGENTS.md'), 'utf8')).toBe(
      WORKSPACE_AGENTS_MD,
    );

    // Idempotent second run
    const second = await execCli(['agents-md', '--json']);
    expect(second.exitCode).toBe(0);
    expect(JSON.parse(second.stdout).status).toBe('unchanged');

    const custom = `${WORKSPACE_AGENTS_MD}\nUse British spelling.\n`;
    await writeFile(join(workspaceDir, 'AGENTS.md'), custom);
    expect((await execCli(['init'])).exitCode).toBe(1);
    expect(await readFile(join(workspaceDir, 'AGENTS.md'), 'utf8')).toBe(
      custom,
    );

    // Protect custom AGENTS.md
    await writeFile(join(workspaceDir, 'AGENTS.md'), '# Custom Instructions\n');
    const blocked = await execCli(['init', '--json']);
    expect(blocked.exitCode).toBe(1);
    expect(JSON.parse(blocked.stderr).code).toBe('AGENTS_MD_EXISTS');

    const forced = await execCli(['init', '--force', '--json']);
    expect(forced.exitCode).toBe(0);
    expect(JSON.parse(forced.stdout).status).toBe('updated');
    expect(await readFile(join(workspaceDir, 'AGENTS.md'), 'utf8')).toBe(
      WORKSPACE_AGENTS_MD,
    );
  });
});

describe('Demo 1: read paper text and highlight key results with accurate PDF bounding rects', () => {
  test('computes normalized rects from Nosco bboxes and throws on missing passages', () => {
    const rect = noscoBBoxToNormalizedRect(
      { page: 1, x: 61.2, y: 79.2, width: 306, height: 39.6 },
      [0, 0, 612, 792],
      0,
    );
    expect(rect.x).toBeCloseTo(0.1, 4);
    expect(rect.y).toBeCloseTo(0.1, 4);
    expect(rect.width).toBeCloseTo(0.5, 4);
    expect(rect.height).toBeCloseTo(0.05, 4);

    expect(() =>
      computePdfHighlightAnchor({
        text: 'Some quote',
        page: 2,
        color: 'yellow',
      }),
    ).toThrow('No matching passage');
  });

  test('reads Results section from Nosco cache, adds anchored highlight, updates, embeds in note, and deletes', async () => {
    const textRes = await execCli([
      'sources',
      'text',
      'smith2024',
      '--section',
      'Results',
      '--json',
    ]);
    expect(textRes.exitCode).toBe(0);
    const textPayload = JSON.parse(textRes.stdout);
    expect(textPayload.passages).toHaveLength(2);
    expect(textPayload.passages[0].page).toBe(2);
    expect(textPayload.passages[0].text).toContain(
      'reduced citation errors by 64%',
    );

    // Add highlight with color alias "yellow" -> canonical "amber"
    const addRes = await execCli([
      'highlights',
      'add',
      'smith2024',
      '--text',
      'reduced citation errors by 64% and cut synthesis turnaround time in half',
      '--color',
      'yellow',
      '--comment',
      'Primary quantitative finding from interviews',
      '--json',
    ]);
    expect(addRes.exitCode).toBe(0);
    const added = JSON.parse(addRes.stdout);
    expect(added.mode).toBe('standalone');
    expect(added.anchorMethod).toBe('nosco-bbox');
    expect(added.highlight.color).toBe('amber');
    expect(added.highlight.section).toBe('Results');
    expect(added.highlight.anchor.kind).toBe('pdf');
    expect(added.highlight.anchor.page).toBe(2);
    expect(added.highlight.anchor.rects.length).toBeGreaterThan(0);
    // Verify normalized coordinates match 612x792 page geometry (y around 200..250 / 792 ~= 0.25..0.32)
    for (const rect of added.highlight.anchor.rects) {
      expect(rect.x).toBeGreaterThanOrEqual(0.1);
      expect(rect.x + rect.width).toBeLessThanOrEqual(1);
      expect(rect.y).toBeGreaterThan(0.24);
      expect(rect.y).toBeLessThan(0.35);
    }
    expect(isValidSourceHighlight(added.highlight, 'src-smith')).toBe(true);

    // Multi-page highlight creates continuations
    const multiPageRes = await execCli([
      'highlights',
      'add',
      'smith2024',
      '--text',
      'Participants consistently preferred lightweight shared tags over rigid hierarchical taxonomies during early thematic coding.',
      '--color',
      'green',
      '--json',
    ]);
    expect(multiPageRes.exitCode).toBe(0);
    const multiPage = JSON.parse(multiPageRes.stdout);
    expect(multiPage.highlight.color).toBe('sage');
    expect(multiPage.highlight.anchor.page).toBe(2);
    expect(multiPage.highlight.anchor.continuations).toHaveLength(1);
    expect(multiPage.highlight.anchor.continuations[0].page).toBe(3);
    expect(isValidSourceHighlight(multiPage.highlight, 'src-smith')).toBe(true);

    // Update highlight color & comment
    const updRes = await execCli([
      'highlights',
      'update',
      'smith2024',
      added.highlight.id,
      '--color',
      'red',
      '--comment',
      'Key result for Discussion section',
      '--json',
    ]);
    expect(updRes.exitCode).toBe(0);
    expect(JSON.parse(updRes.stdout).highlight).toMatchObject({
      color: 'ziegel',
      annotation: 'Key result for Discussion section',
    });

    // Create a note embedding the highlight
    const noteRes = await execCli([
      'notes',
      'create',
      'notes/key-findings.md',
      '--title',
      'Key Findings',
      '--content',
      'Important empirical evidence:',
      '--embed-highlight',
      added.highlight.id,
      '--json',
    ]);
    expect(noteRes.exitCode).toBe(0);
    const noteRead = await execCli(['notes', 'read', 'key-findings', '--json']);
    expect(JSON.parse(noteRead.stdout).content).toContain(
      `![[hl:${added.highlight.id}]]`,
    );

    // Search finds highlight, PDF body, and note
    const searchRes = await execCli(['search', 'citation errors', '--json']);
    expect(searchRes.exitCode).toBe(0);
    const searchPayload = JSON.parse(searchRes.stdout);
    expect(
      searchPayload.hits.some((h: { zone: string }) => h.zone === 'highlight'),
    ).toBe(true);
    expect(
      searchPayload.hits.some((h: { zone: string }) => h.zone === 'body'),
    ).toBe(true);

    // Delete highlight
    const delRes = await execCli([
      'highlights',
      'delete',
      'smith2024',
      multiPage.highlight.id,
      '--json',
    ]);
    expect(delRes.exitCode).toBe(0);
    const listRes = await execCli([
      'highlights',
      'list',
      'smith2024',
      '--json',
    ]);
    expect(JSON.parse(listRes.stdout).count).toBe(1);
  });
});

describe('Demo 2: batch tag qualitative papers and create/evaluate smart filter', () => {
  test('tags matching sources, creates smart collection, evaluates, updates, and writes references.bib', async () => {
    // Batch tag all qualitative papers using --query
    const tagRes = await execCli([
      'sources',
      'tag',
      '--query',
      'qualitative',
      '--add',
      'qualitative',
      '--json',
    ]);
    expect(tagRes.exitCode).toBe(0);
    const tagData = JSON.parse(tagRes.stdout);
    expect(tagData.matched).toBe(2);
    expect(tagData.updated).toBe(2);
    expect(tagData.citekeys.sort()).toEqual(['lee2023', 'smith2024']);

    // Create smart collection for qualitative papers
    const createSc = await execCli([
      'smart-collections',
      'create',
      'Qualitative Papers',
      '--tag',
      'qualitative',
      '--json',
    ]);
    expect(createSc.exitCode).toBe(0);
    const scPayload = JSON.parse(createSc.stdout);
    expect(scPayload.smartCollection).toMatchObject({
      name: 'Qualitative Papers',
      match: 'all',
      rules: [{ field: 'tag', operator: 'is', value: 'qualitative' }],
    });
    expect(scPayload.matchCount).toBe(2);

    // Evaluate smart collection
    const evalSc = await execCli([
      'smart-collections',
      'eval',
      'Qualitative Papers',
      '--json',
    ]);
    expect(evalSc.exitCode).toBe(0);
    const evalPayload = JSON.parse(evalSc.stdout);
    expect(evalPayload.count).toBe(2);
    expect(
      evalPayload.sources.map((s: { citekey: string }) => s.citekey).sort(),
    ).toEqual(['lee2023', 'smith2024']);

    // Filter sources list using --smart-collection + --unread
    const listRes = await execCli([
      'sources',
      'list',
      '--smart-collection',
      'Qualitative Papers',
      '--unread',
      '--json',
    ]);
    expect(listRes.exitCode).toBe(0);
    expect(JSON.parse(listRes.stdout).count).toBe(2);

    // Update smart collection to also require year after 2023
    const updSc = await execCli([
      'smart-collections',
      'update',
      'Qualitative Papers',
      '--tag',
      'qualitative',
      '--year-after',
      '2023',
      '--json',
    ]);
    expect(updSc.exitCode).toBe(0);
    expect(JSON.parse(updSc.stdout).matchCount).toBe(1);

    // Create collection & assign source via sources update
    const colRes = await execCli([
      'collections',
      'create',
      'Core Qualitative',
      '--json',
    ]);
    expect(colRes.exitCode).toBe(0);
    const colId = JSON.parse(colRes.stdout).collection.id;

    const srcUpd = await execCli([
      'sources',
      'update',
      'lee2023',
      '--read',
      '--add-collection',
      'Core Qualitative',
      '--json',
    ]);
    expect(srcUpd.exitCode).toBe(0);
    expect(JSON.parse(srcUpd.stdout).read).toBe(true);
    expect(JSON.parse(srcUpd.stdout).source.collectionIds).toContain(colId);

    // Verify disk storage and references.bib
    const onDisk = await readWorkspaceFromDisk(workspaceDir);
    expect(onDisk.smartCollections).toHaveLength(1);
    const bibRes = await execCli(['bib', '--write', '--json']);
    expect(bibRes.exitCode).toBe(0);
    const bibDisk = await readFile(
      join(workspaceDir, 'references.bib'),
      'utf8',
    );
    expect(bibDisk).toContain('@article{smith2024');
    expect(bibDisk).toContain('@inproceedings{lee2023');
    expect(bibDisk).toContain('@article{patel2025');

    // Delete smart collection
    const delSc = await execCli([
      'smart-collections',
      'delete',
      'Qualitative Papers',
      '--json',
    ]);
    expect(delSc.exitCode).toBe(0);
    const afterDel = await readWorkspaceFromDisk(workspaceDir);
    expect(afterDel.smartCollections ?? []).toHaveLength(0);
  });
});

async function json(...args: string[]) {
  const result = await execCli([...args, '--json']);
  expect(result.stderr).toBe('');
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout);
}

test('creates a workspace at a relative path, preserves custom instructions and refuses to overwrite', async () => {
  const root = join(workspaceDir, 'sub');
  await mkdir(root);
  await writeFile(join(root, 'AGENTS.md'), 'Custom');
  const result = await json('create', 'sub', '--name', 'Reading');
  expect(result.workspace.path).toBe(root);
  expect((await json('status', '--workspace', 'sub')).counts.sources).toBe(0);
  expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toBe('Custom');
  expect((await execCli(['create', 'sub'])).exitCode).toBe(1);
  expect(WORKSPACE_AGENTS_MD).toContain('directly');
  expect(WORKSPACE_AGENTS_MD).toContain('pdftotext');
});

test('concurrent creates have a single winner and preserve its workspace ID', async () => {
  const results = await Promise.all(
    ['One', 'Two'].map((name) =>
      execCli(['create', 'shared', '--name', name, '--json']),
    ),
  );
  const [success, conflict] = results.sort((a, b) => a.exitCode - b.exitCode);
  expect(success.exitCode).toBe(0);
  expect(conflict.exitCode).toBe(1);
  const winner = JSON.parse(success.stdout).workspace;
  const data = await readWorkspaceFromDisk(join(workspaceDir, 'shared'));
  expect(data.meta).toMatchObject({ id: winner.id, name: winner.name });
  expect(['WORKSPACE_BUSY', 'WORKSPACE_EXISTS']).toContain(
    JSON.parse(conflict.stderr).code,
  );
});

test('adds, edits, renames and safely deletes a reference and its citations', async () => {
  const { source } = await json(
    'sources',
    'add',
    '--title',
    'Field Methods',
    '--author',
    'Jones, Ada',
    '--author',
    'Min Lee',
    '--type',
    'book',
    '--year',
    '2026',
    '--citekey',
    'jones2026',
    '--collection',
    'Methods',
    '--tag',
    'qual',
  );
  expect(source.authors).toHaveLength(2);
  expect((await json('cite', '@jones2026', '--page', '6')).typst).toBe(
    '@jones2026[p. 6]',
  );
  expect((await json('bib', '--source', 'jones2026')).bibtex).not.toContain(
    'smith2024',
  );
  expect(
    (await json('sources', 'list', '--type', 'book', '--year', '2026')).count,
  ).toBe(1);
  await mkdir(join(workspaceDir, 'typst'));
  const note = join(workspaceDir, 'notes', 'methods.md');
  const typst = join(workspaceDir, 'typst', 'paper.typ');
  await writeFile(note, 'See [@jones2026]. `@jones2026`');
  await writeFile(typst, 'See @jones2026. // @jones2026');
  await json(
    'sources',
    'update',
    'jones2026',
    '--citekey',
    'methods',
    '--isbn',
    '123',
    '--editor',
    'Ada Jones',
    '--edition',
    '2',
  );
  expect(await readFile(note, 'utf8')).toBe('See [@methods]. `@jones2026`');
  expect(await readFile(typst, 'utf8')).toBe('See @methods. // @jones2026');
  const updated = await json('sources', 'show', 'methods');
  expect(updated.source).toMatchObject({
    isbn: '123',
    edition: '2',
    editors: [{ last: 'Jones' }],
  });
  expect((await execCli(['sources', 'delete', 'methods'])).exitCode).toBe(2);
  expect(
    (await execCli(['sources', 'delete', 'Field Methods', '--yes'])).exitCode,
  ).toBe(2);
  await json('sources', 'delete', 'methods', '--yes');
  expect(
    await readFile(join(workspaceDir, 'references.bib'), 'utf8'),
  ).not.toContain('@book{methods');
  expect(await readFile(note, 'utf8')).toContain('[@methods]');
});

test('imports bibliography metadata as a batch, rejects collisions and round trips RIS and CSL-JSON', async () => {
  const path = join(workspaceDir, 'incoming.bib');
  await writeFile(
    path,
    '@book{a1,title={First},author={Jones, Ada},file={/private.pdf}}\n@article{smith2024,title={Second}}',
  );
  const invalid = await execCli(['sources', 'import', path, '--json']);
  expect(JSON.parse(invalid.stderr).code).toBe('DUPLICATE_CITEKEY');
  expect((await json('status')).counts.sources).toBe(3);
  await writeFile(
    path,
    '@book{a1,title={First},author={Jones, Ada},file={/private.pdf}}\n@article{a2,title={Second}}',
  );
  const imported = await json(
    'sources',
    'import',
    'incoming.bib',
    '--tag',
    'batch',
  );
  expect(imported.count).toBe(2);
  expect(imported.sources[0].attachments).toEqual([]);
  for (const [format, ext] of [
    ['ris', 'ris'],
    ['csl-json', 'json'],
  ]) {
    const exported = await json('bib', '--source', 'a1', '--format', format);
    await writeFile(join(workspaceDir, `references.${ext}`), exported.content);
    await json('create', format);
    const result = await json(
      'sources',
      'import',
      `references.${ext}`,
      '--workspace',
      format,
    );
    expect(result.sources[0].title).toBe('First');
  }
});

test('reads an unindexed secondary PDF, scopes search and anchors the selected passage', async () => {
  const bytes = buildMinimalPdf(
    [{ width: 612, height: 792 }],
    'Daily notes increased recall by 32%.',
  );
  await writeFile(join(workspaceDir, 'paper.pdf'), bytes);
  const { source } = await json('sources', 'attach', 'smith2024', 'paper.pdf');
  const hash = source.attachments[1].sha256;
  const text = await json(
    'sources',
    'text',
    'smith2024',
    '--attachment',
    'paper.pdf',
    '--query',
    'recall',
  );
  expect(text).toMatchObject({
    engine: 'pdfjs',
    totalMatched: 1,
    passages: [{ index: 0, page: 1, hasBBoxes: true }],
  });
  const search = await json(
    'search',
    'recall',
    '--source',
    'smith2024',
    '--zone',
    'body',
  );
  expect(search.hits[0]).toMatchObject({
    sourceId: 'src-smith',
    citekey: 'smith2024',
    attachmentSha256: hash,
    page: 1,
  });
  const added = await json(
    'highlights',
    'add',
    'smith2024',
    '--attachment',
    hash.slice(0, 8),
    '--passage',
    '0',
  );
  expect(added.highlight.attachmentSha256).toBe(hash);
  expect(added.highlight.anchor.rects[0].x).toBeCloseTo(50 / 612);
  expect(added.embed).toBe(`![[hl:${added.highlight.id}]]`);
  await writeFile(join(workspaceDir, 'notes', 'direct.md'), `${added.embed}\n`);
  expect((await json('highlights', 'show', added.highlight.id)).notes).toEqual([
    'notes/direct.md',
  ]);
  const notes = await json('search', 'recall', '--zone', 'note');
  expect(notes.hits[0].notePath).toBe('notes/direct.md');
  const citation = await json(
    'cite',
    'smith2024',
    '--highlight',
    added.highlight.id,
  );
  expect(citation.link).toContain(hash);
  expect(citation.markdown).toBe('[@smith2024, p. i]');
  expect((await json('highlights', 'list', '--query', 'recall')).count).toBe(1);
});

test('refuses guessed or wrong-page highlights, duplicate quotes and missing embeds', async () => {
  for (const args of [
    ['--text', 'fabricated quote'],
    ['--text', 'citation errors', '--page', '1'],
    ['--text', 'interviews'],
    ['--passage', '99'],
    ['--text', 'q', '--page', '2', '--rect', '0.9,0,0.2,0.5'],
  ]) {
    const failed = await execCli([
      'highlights',
      'add',
      'smith2024',
      ...args,
      '--json',
    ]);
    expect(failed.stdout).toBe('');
    expect(JSON.parse(failed.stderr).ok).toBe(false);
  }
  expect((await json('status')).counts.highlights).toBe(0);
  expect(
    (await execCli(['notes', 'create', 'Missing', '--embed-highlight', 'nope']))
      .exitCode,
  ).toBe(1);
  const result = await json('highlights', 'add', 'smith2024', '--passage', '3');
  expect(
    (await json('highlights', 'list', '--page', '3')).highlights[0].id,
  ).toBe(result.highlight.id);
  expect((await json('sources', 'outline', 'smith2024')).outline[1].title).toBe(
    'Results',
  );
  expect(
    (
      await json(
        'sources',
        'text',
        'smith2024',
        '--offset',
        '1',
        '--limit',
        '1',
      )
    ).passages[0].index,
  ).toBe(1);
});

test('bulk operations count changed sources, intersect filters and preserve saved rules', async () => {
  const tagged = await json(
    'sources',
    'tag',
    '--query',
    'qualitative',
    '--add',
    'a',
    '--add',
    'b',
  );
  expect(tagged.updated).toBe(2);
  expect(
    (await json('sources', 'tag', '--query', 'qualitative', '--add', 'b'))
      .updated,
  ).toBe(0);
  expect(
    (
      await json(
        'sources',
        'tag',
        'smith2024',
        'lee2023',
        '--collection',
        'Methods',
        '--add',
        'x',
      )
    ).updated,
  ).toBe(1);
  await json('smart-collections', 'create', 'Queue', '--tag', 'a', '--unread');
  await json('tags', 'rename', 'a', 'new');
  expect((await json('smart-collections', 'eval', 'Queue')).count).toBe(2);
  await json('sources', 'read', '--smart-collection', 'Queue');
  expect((await json('smart-collections', 'eval', 'Queue')).count).toBe(0);
  await json('sources', 'unread', 'smith2024');
  expect((await json('smart-collections', 'eval', 'Queue')).count).toBe(1);
  expect((await json('tags', 'delete', 'b')).updated).toBe(2);
});

test('keeps note and source trees distinct, prevents cycles and preserves child collections', async () => {
  await json('collections', 'create', 'Methods', '--notes');
  await writeFile(join(workspaceDir, 'notes', 'direct.md'), '# Direct edit');
  await json('collections', 'add', 'Methods', 'direct', '--notes');
  expect((await json('notes', 'list', '--collection', 'Methods')).count).toBe(
    1,
  );
  await json('collections', 'create', 'Child', '--parent', 'Methods');
  expect(
    (await execCli(['collections', 'update', 'Methods', '--parent', 'Child']))
      .exitCode,
  ).toBe(2);
  await json('collections', 'add', 'Methods', 'lee2023', 'patel2025');
  expect((await json('sources', 'list', '--collection', 'Methods')).count).toBe(
    3,
  );
  await json('collections', 'delete', 'Methods');
  expect(
    (await json('collections', 'list')).collections[0].parentId,
  ).toBeUndefined();
  expect(
    (await json('collections', 'list', '--notes')).collections[0].noteCount,
  ).toBe(1);
  expect(
    (await json('sources', 'show', 'lee2023')).source.collectionIds,
  ).toEqual([]);
});

test('rejects unsafe paths, busy writes, invalid arguments and nonlocal bridge URLs', async () => {
  await symlink(scratch, join(workspaceDir, 'notes', 'link'), 'dir');
  expect((await execCli(['notes', 'create', 'link/outside'])).exitCode).toBe(1);
  expect(await Bun.file(join(scratch, 'outside.md')).exists()).toBe(false);
  for (const args of [
    ['status', 'extra'],
    ['sources', 'list', '--limit', '-1'],
    ['sources', 'show', '--workspace'],
    ['sources', 'text', 'smith2024', '--page', '0'],
    ['sources', 'oops', '--help'],
    ['sources', 'list', '--constructor'],
    ['sources', 'update', 'lee2023', '--year'],
    ['status', '--bridge-url', 'https://example.com'],
  ]) {
    const res = await execCli(['--json', ...args]);
    expect(res.exitCode).toBe(2);
    expect(JSON.parse(res.stderr).code).toBeTruthy();
    expect(res.stdout).toBe('');
  }
  await writeFile(
    join(workspaceDir, WORKSPACE_LOCK_PATH),
    JSON.stringify({
      pid: process.pid,
      hostname: hostname(),
      createdAt: Date.now(),
      token: 'live-lock',
    }),
  );
  const res = await execCli(
    ['sources', 'update', 'lee2023', '--read', '--json'],
    {
      env: {
        HOME: scratch,
        XDG_CONFIG_HOME: join(scratch, 'no-cfg'),
        ZIEGEL_LOCK_TIMEOUT_MS: '60',
      },
    },
  );
  expect(JSON.parse(res.stderr).code).toBe('WORKSPACE_BUSY');
  expect((await json('sources', 'show', 'lee2023')).read).toBe(false);

  // Stale lock from a dead PID is recovered automatically.
  const dead = Bun.spawn([process.execPath, '--eval', 'process.exit(0)']);
  await dead.exited;
  await writeFile(
    join(workspaceDir, WORKSPACE_LOCK_PATH),
    JSON.stringify({
      pid: dead.pid,
      hostname: hostname(),
      createdAt: Date.now(),
      token: 'dead-lock',
    }),
  );
  const recovered = await execCli([
    'sources',
    'update',
    'lee2023',
    '--read',
    '--json',
  ]);
  expect(recovered.exitCode).toBe(0);
  expect((await json('sources', 'show', 'lee2023')).read).toBe(true);
});

test('accepts dash-prefixed option values while still rejecting missing values at end of argv', async () => {
  // Dash-prefixed --content (e.g. YAML frontmatter or bullet list) in notes create & append
  const frontmatter = '---\ntitle: Frontmatter Note\n---\n\n- item one';
  const created = await execCli([
    'notes',
    'create',
    'notes/frontmatter.md',
    '--content',
    frontmatter,
    '--json',
  ]);
  expect(created.exitCode).toBe(0);
  expect(
    await readFile(join(workspaceDir, 'notes/frontmatter.md'), 'utf8'),
  ).toBe(`${frontmatter}\n`);

  const appended = await execCli([
    'notes',
    'append',
    'notes/frontmatter.md',
    '--content',
    '- item two',
    '--json',
  ]);
  expect(appended.exitCode).toBe(0);
  expect(
    await readFile(join(workspaceDir, 'notes/frontmatter.md'), 'utf8'),
  ).toContain('- item two');

  // Dash-prefixed --bridge-token (e.g. base64url token starting with '-') is accepted by arg parser
  const dashToken = await execCli([
    'status',
    '--standalone',
    '--force',
    '--bridge-token',
    '-abc_123',
    '--json',
  ]);
  expect(dashToken.exitCode).toBe(0);
  expect(JSON.parse(dashToken.stdout).mode).toBe('standalone');

  // Missing option value at end of argv still returns usage error (exit 2)
  for (const missingArgs of [
    ['--json', 'status', '--bridge-token'],
    ['--json', 'notes', 'create', 'notes/missing.md', '--content'],
  ]) {
    const res = await execCli(missingArgs);
    expect(res.exitCode).toBe(2);
  }
});

test('refuses standalone CLI mutations on read-only or paused synced workspaces while allowing reads and writable synced workspaces', async () => {
  const syncDir = join(workspaceDir, '.ziegel', 'sync');
  await mkdir(syncDir, { recursive: true });
  const dbPath = join(syncDir, 'state.db');

  function writeSyncLink(config: Record<string, unknown>) {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(
        'CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) STRICT;',
      );
      db.prepare('INSERT OR REPLACE INTO config VALUES (?, ?)').run(
        'link',
        JSON.stringify(config),
      );
    } finally {
      db.close();
    }
  }

  // 1. Viewer (read-only) synced workspace blocks mutations even with --force, allows reads.
  writeSyncLink({
    remoteWorkspaceId: 'rem-1',
    endpointUrl: 'https://sync.example.com',
    role: 'viewer',
    blobPolicy: 'on-demand',
  });
  const viewerRead = await execCli(['status', '--json']);
  expect(viewerRead.exitCode).toBe(0);

  const viewerWrite = await execCli([
    'sources',
    'update',
    'lee2023',
    '--read',
    '--force',
    '--json',
  ]);
  expect(viewerWrite.exitCode).toBe(1);
  expect(JSON.parse(viewerWrite.stderr).code).toBe('WORKSPACE_READ_ONLY');

  const viewerInit = await execCli(['init', '--force', '--json']);
  expect(viewerInit.exitCode).toBe(1);
  expect(JSON.parse(viewerInit.stderr).code).toBe('WORKSPACE_READ_ONLY');

  // 2. Paused synced workspace blocks mutations with SYNC_PAUSED.
  writeSyncLink({
    remoteWorkspaceId: 'rem-1',
    endpointUrl: 'https://sync.example.com',
    role: 'owner',
    blobPolicy: 'all',
    paused: true,
    pausedReason: 'git-branch-switched',
  });
  const pausedWrite = await execCli([
    'sources',
    'update',
    'lee2023',
    '--read',
    '--force',
    '--json',
  ]);
  expect(pausedWrite.exitCode).toBe(1);
  expect(JSON.parse(pausedWrite.stderr).code).toBe('SYNC_PAUSED');
  expect(JSON.parse(pausedWrite.stderr).error).toContain('git-branch-switched');

  // 3. updateRequired fenced synced workspace blocks mutations with WORKSPACE_READ_ONLY.
  writeSyncLink({
    remoteWorkspaceId: 'rem-1',
    endpointUrl: 'https://sync.example.com',
    role: 'owner',
    blobPolicy: 'all',
    updateRequired: true,
  });
  const fencedWrite = await execCli([
    'sources',
    'update',
    'lee2023',
    '--read',
    '--json',
  ]);
  expect(fencedWrite.exitCode).toBe(1);
  expect(JSON.parse(fencedWrite.stderr).code).toBe('WORKSPACE_READ_ONLY');

  // 4. Writable (editor, not paused) synced workspace allows standalone mutation when Desktop is closed.
  writeSyncLink({
    remoteWorkspaceId: 'rem-1',
    endpointUrl: 'https://sync.example.com',
    role: 'editor',
    blobPolicy: 'all',
    paused: false,
  });
  const writableRes = await execCli([
    'sources',
    'update',
    'lee2023',
    '--read',
    '--json',
  ]);
  expect(writableRes.exitCode).toBe(0);

  // 5. Fallback .ziegel/sync/config.json with billing-paused also blocks mutations.
  await rm(dbPath, { force: true });
  await writeFile(
    join(syncDir, 'config.json'),
    JSON.stringify({ role: 'owner', status: 'billing-paused' }),
  );
  const billingPaused = await execCli([
    'sources',
    'update',
    'lee2023',
    '--unread',
    '--json',
  ]);
  expect(billingPaused.exitCode).toBe(1);
  expect(JSON.parse(billingPaused.stderr).code).toBe('SYNC_PAUSED');
});

test('lookup previews a BibTeX entry outside a workspace and add preserves explicit overrides', async () => {
  const entry =
    '@book{key,title={Source title},author={Jones, Ada},year={2025}}';
  const preview = await execCli(['sources', 'lookup', entry, '--json'], {
    cwd: scratch,
  });
  expect(preview.stderr).toBe('');
  expect(JSON.parse(preview.stdout).source.title).toBe('Source title');
  const { source } = await json(
    'sources',
    'add',
    '--lookup',
    entry,
    '--title',
    'Edited',
    '--citekey',
    'edited',
  );
  expect(source).toMatchObject({
    title: 'Edited',
    year: '2025',
    citekey: 'edited',
    authors: [{ last: 'Jones' }],
  });
});
