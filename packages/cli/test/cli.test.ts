import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isValidSourceHighlight,
  PROJECT_AGENTS_MD,
  PROJECT_FORMAT_VERSION,
  type ProjectFileData,
  type SemanticPdfIndex,
  type SourceItem,
} from '@ziegel/shared';
import {
  computePdfHighlightAnchor,
  parsePdfPageBoxesFromBytes,
  readProjectFromDisk,
  runCli,
} from '../src/index';

function buildMinimalPdf(
  pages: Array<{ width: number; height: number; rotate?: number }>,
): Uint8Array {
  const header = Buffer.from('%PDF-1.7\n%âãÏÓ\n', 'latin1');
  const pageIds = pages.map((_, idx) => 3 + idx);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    ...pages.map(
      ({ width, height, rotate }) =>
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}]${rotate ? ` /Rotate ${rotate}` : ''} /Resources << >> >>`,
    ),
  ];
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
let projectDir: string;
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
    cwd: options.cwd ?? projectDir,
    env: options.env ?? {
      HOME: scratch,
      XDG_CONFIG_HOME: join(scratch, 'cfg'),
    },
  });
  return { exitCode, stdout, stderr };
}

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-cli-test-'));
  projectDir = join(scratch, 'research-project');
  await mkdir(join(projectDir, '.ziegel', 'sources'), { recursive: true });
  await mkdir(join(projectDir, '.ziegel', 'cache'), { recursive: true });
  await mkdir(join(projectDir, 'sources'), { recursive: true });
  await mkdir(join(projectDir, 'notes'), { recursive: true });

  const pdfBytes = buildMinimalPdf([
    { width: 612, height: 792 },
    { width: 612, height: 792 },
    { width: 612, height: 792 },
  ]);
  pdfSha256 = createHash('sha256').update(pdfBytes).digest('hex');
  await writeFile(join(projectDir, 'sources', 'smith2024.pdf'), pdfBytes);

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
    join(projectDir, '.ziegel', 'cache', `${pdfSha256}.json`),
    JSON.stringify(semanticIndex, null, 2),
  );

  const projectFile: ProjectFileData = {
    meta: {
      id: 'proj-test-1',
      name: 'Qualitative Synthesis',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      version: PROJECT_FORMAT_VERSION,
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
    join(projectDir, '.ziegel', 'project.json'),
    JSON.stringify(projectFile, null, 2),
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
      join(projectDir, '.ziegel', 'sources', `${source.id}.json`),
      JSON.stringify(source, null, 2),
    );
  }
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe('CLI parsing, help, and project discovery', () => {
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

  test('resolves nearest ancestor project from nested subdirectory and reports status', async () => {
    const nested = join(projectDir, 'typst', 'chapters');
    await mkdir(nested, { recursive: true });
    const res = await execCli(['status', '--json'], { cwd: nested });
    expect(res.exitCode).toBe(0);
    const data = JSON.parse(res.stdout);
    expect(data).toMatchObject({
      mode: 'standalone',
      project: {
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
    expect(await readFile(join(projectDir, 'AGENTS.md'), 'utf8')).toBe(
      PROJECT_AGENTS_MD,
    );

    // Idempotent second run
    const second = await execCli(['agents-md', '--json']);
    expect(second.exitCode).toBe(0);
    expect(JSON.parse(second.stdout).status).toBe('unchanged');

    // Protect custom AGENTS.md
    await writeFile(join(projectDir, 'AGENTS.md'), '# Custom Instructions\n');
    const blocked = await execCli(['init', '--json']);
    expect(blocked.exitCode).toBe(1);
    expect(JSON.parse(blocked.stderr).code).toBe('AGENTS_MD_EXISTS');

    const forced = await execCli(['init', '--force', '--json']);
    expect(forced.exitCode).toBe(0);
    expect(JSON.parse(forced.stdout).status).toBe('updated');
    expect(await readFile(join(projectDir, 'AGENTS.md'), 'utf8')).toBe(
      PROJECT_AGENTS_MD,
    );
  });
});

describe('Demo 1: read paper text and highlight key results with accurate PDF bounding rects', () => {
  test('parses PDF MediaBox and computes normalized rects from Nosco bboxes', () => {
    const pdf = buildMinimalPdf([
      { width: 612, height: 792 },
      { width: 595, height: 842, rotate: 90 },
    ]);
    const boxes = parsePdfPageBoxesFromBytes(pdf);
    expect(boxes.get(1)).toEqual({ view: [0, 0, 612, 792], rotate: 0 });
    expect(boxes.get(2)).toEqual({ view: [0, 0, 595, 842], rotate: 90 });

    const fallback = computePdfHighlightAnchor({
      text: 'Some quote',
      page: 2,
      color: 'yellow',
    });
    expect(fallback.anchorMethod).toBe('fallback');
    expect(fallback.color).toBe('amber');
    expect(fallback.page).toBe(2);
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
    const onDisk = await readProjectFromDisk(projectDir);
    expect(onDisk.smartCollections).toHaveLength(1);
    const bibRes = await execCli(['bib', '--write', '--json']);
    expect(bibRes.exitCode).toBe(0);
    const bibDisk = await readFile(join(projectDir, 'references.bib'), 'utf8');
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
    const afterDel = await readProjectFromDisk(projectDir);
    expect(afterDel.smartCollections ?? []).toHaveLength(0);
  });
});
