import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NoscoDocument } from '@maple/shared';
import { NoscoService } from '../src/main/nosco-service';
import { extractPdfFallback } from '../src/main/pdf-fallback';
import { ProjectManager } from '../src/main/project-manager';
import { SemanticIndexService } from '../src/main/semantic-index-service';
import type {
  NoteUpdatedEvent,
  SemanticIndexUpdatedEvent,
  SourceUpgradedEvent,
} from '../src/shared/ipc';

const document: NoscoDocument = {
  header: {
    title: 'A Maple Reading Study',
    authors: [{ first_name: 'Ada', last_name: 'Smith' }],
    doi: '10.1234/maple',
    arxiv_id: '2401.12345',
    abstract_text: 'Maple appears here.',
  },
  page_count: 1,
  body: [
    {
      title: 'Methods',
      elements: [{ Paragraph: { text: 'Maple appears in the methods too.' } }],
    },
  ],
  references: [{ doi: '10.1234/reference', title: 'Earlier research' }],
};

class TestNosco extends NoscoService {
  async checkAvailability() {
    return {
      available: true,
      binaryFound: true,
      modelsFound: true,
      modelMode: 'full' as const,
    };
  }
  async processHeader() {
    return document.header;
  }
  async processFulltext() {
    return document;
  }
  async parseCitation() {
    return { title: 'A pasted reference', authors: [{ last_name: 'Smith' }] };
  }
}

let dir: string;
let root: string;
let pdf: string;
let attached: Promise<unknown>[];
let noteEvents: NoteUpdatedEvent[];
let indexEvents: SemanticIndexUpdatedEvent[];
let upgraded: PromiseWithResolvers<SourceUpgradedEvent>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'maple-semantic-test-'));
  root = join(dir, 'project');
  pdf = join(dir, 'Paper.pdf');
  await writeFile(pdf, '%PDF-1.7\n');
  attached = [];
  noteEvents = [];
  indexEvents = [];
  upgraded = Promise.withResolvers<SourceUpgradedEvent>();
});

afterEach(async () => {
  await Promise.all(attached);
  await rm(dir, { recursive: true, force: true });
});

async function setup(
  fetchImpl = Object.assign(async () => new Response(null, { status: 404 }), {
    preconnect: fetch.preconnect,
  }),
) {
  const nosco = new TestNosco();
  const projects = new ProjectManager({
    nosco,
    registryDir: join(dir, 'registry'),
    fetchImpl,
    onNoteUpdated: (event) => noteEvents.push(event),
    onSourceUpgraded: upgraded.resolve,
    onPdfAttached: (projectId, id) =>
      attached.push(semantic.indexSource(id, { projectId })),
  });
  const semantic = new SemanticIndexService(projects, nosco, (event) =>
    indexEvents.push(event),
  );
  await projects.createProject(root, 'Research');
  return { projects, semantic };
}

test('imports offline, indexes the PDF, and consolidates without overwriting a manual edit', async () => {
  const pending = Promise.withResolvers<Response>();
  const { projects, semantic } = await setup(
    Object.assign(() => pending.promise, { preconnect: fetch.preconnect }),
  );
  const result = await projects.importPdfFromPath(pdf);
  expect(result.status).toBe('imported');
  if (result.status !== 'imported') throw new Error('Expected local import.');
  const source = result.source;
  await projects.updateSource(source.id, { title: 'My edited title' });
  await Promise.all(attached);
  const index = await semantic.getIndex(source.id);
  expect(index).toMatchObject({
    engine: 'nosco',
    sha256: source.pdfSha256,
    document,
  });
  expect(
    JSON.parse(
      await readFile(
        join(root, '.maple', 'cache', `${source.pdfSha256}.json`),
        'utf8',
      ),
    ),
  ).toEqual(index);
  expect(indexEvents).toMatchObject([{ sourceId: source.id }]);

  pending.resolve(
    Response.json({
      message: {
        DOI: '10.1234/maple',
        title: ['Canonical Maple title'],
        publisher: 'Maple Press',
        volume: '12',
        type: 'journal-article',
      },
    }),
  );
  expect(await upgraded.promise).toMatchObject({
    provider: 'crossref',
    source: {
      title: 'My edited title',
      volume: '12',
      publisher: 'Maple Press',
    },
  });
  expect(await readFile(join(root, 'references.bib'), 'utf8')).toContain(
    'Maple Press',
  );
});

test('reports preprint and content conflicts, supports forced duplicates and replacement', async () => {
  const { projects } = await setup();
  const preprint = await projects.addSource({
    title: 'A Maple Reading Study',
    type: 'preprint',
    arxivId: '2401.12345',
  });
  expect(await projects.importPdfFromPath(pdf)).toMatchObject({
    status: 'conflict',
    match: { kind: 'preprint-upgrade' },
    existingSource: { id: preprint.id },
  });
  const upgrade = await projects.importPdfFromPath(pdf, {
    replaceSourceId: preprint.id,
  });
  expect(upgrade).toMatchObject({
    status: 'upgraded',
    source: {
      id: preprint.id,
      citekey: preprint.citekey,
      doi: '10.1234/maple',
      pdfSha256: expect.any(String),
    },
  });
  expect(await projects.importPdfFromPath(pdf)).toMatchObject({
    status: 'conflict',
    match: { kind: 'duplicate', reason: 'Identical PDF content' },
  });
  expect(
    await projects.importPdfFromPath(pdf, { forceDuplicate: true }),
  ).toMatchObject({ status: 'imported' });
  expect((await projects.getActiveProjectContext())?.sources).toHaveLength(2);
});

test('parses raw citations, builds a citation graph, and searches selected zones', async () => {
  const { projects, semantic } = await setup();
  expect(
    await projects.lookupMetadata('Smith. A pasted reference.'),
  ).toMatchObject({
    resolvedFrom: 'citation',
    source: { title: 'A pasted reference' },
  });
  const reference = await projects.addSource({
    title: 'Earlier research',
    doi: '10.1234/reference',
  });
  const result = await projects.importPdfFromPath(pdf);
  if (result.status !== 'imported') throw new Error('Expected local import.');
  await Promise.all(attached);
  await projects.createNote('notes/reading.md', '# Reading\nMaple in a note.');
  expect(
    (await semantic.getCitationGraph()).referencesBySource[result.source.id],
  ).toMatchObject([{ matchedSourceId: reference.id }]);
  expect(await semantic.search('Maple', ['body'])).toMatchObject([
    { zone: 'body', section: 'Methods' },
  ]);
  expect(await semantic.search('Maple', ['note'])).toMatchObject([
    { zone: 'note', notePath: 'notes/reading.md' },
  ]);
  expect(await semantic.search('Maple', ['reference'])).toEqual([]);
});

test('clips a PNG into a linked note and rejects invalid PNGs and symlink escapes', async () => {
  const { projects, semantic } = await setup();
  const source = await projects.addSource({ title: 'Paper' });
  const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMl8AAAAASUVORK5CYII=';
  const input = {
    sourceId: source.id,
    page: 3,
    label: 'Fig. 2',
    caption: 'Maple leaf',
    pngBase64,
  };
  await expect(
    semantic.clipFigure({ ...input, pngBase64: '../bad' }),
  ).rejects.toThrow('base64 PNG');
  await expect(
    semantic.clipFigure({ ...input, sourceId: '../outside' }),
  ).rejects.toThrow('Source not found');
  await symlink(
    dir,
    join(root, 'notes', 'assets'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  await expect(semantic.clipFigure(input)).rejects.toThrow('Symbolic links');
  await rm(join(root, 'notes', 'assets'));
  const result = await semantic.clipFigure({
    ...input,
    pngBase64: `data:image/png;base64,${pngBase64}`,
  });
  expect(result.imagePath).toMatch(/^notes\/assets\/.*-fig-2-[\da-f]{8}\.png$/);
  expect(await readFile(join(root, result.imagePath))).toEqual(
    Buffer.from(pngBase64, 'base64'),
  );
  const markdown = await projects.readNote(result.notePath);
  expect(markdown).toContain(
    `![Fig. 2](${result.imagePath.slice('notes/'.length)})`,
  );
  expect(markdown).toContain(
    `*Fig. 2: Maple leaf* ([p. 3](maple://source/${source.id}?page=3))`,
  );
  expect(noteEvents.at(-1)).toMatchObject({
    path: result.notePath,
    content: markdown,
  });
});

test('extracts real PDF metadata, first-page identifiers and text, and tolerates a malformed file', async () => {
  const malformed = await extractPdfFallback(pdf);
  expect(malformed).toMatchObject({
    header: { title: 'Paper' },
    document: { page_count: 0 },
    isScanned: false,
  });

  const text =
    'BT /F1 12 Tf 40 100 Td (Reading Maple with arXiv: 2401.12345) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Title (Maple Metadata) /Author (Ada Smith; Jane Jones) /Subject (DOI: 10.1234/test) /CreationDate (D:20240101) >>',
  ];
  let data = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = data.length;
    data += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const startxref = data.length;
  data += 'xref\n0 7\n0000000000 65535 f \n';
  for (const offset of offsets)
    data += `${String(offset).padStart(10, '0')} 00000 n \n`;
  data += `trailer\n<< /Size 7 /Root 1 0 R /Info 6 0 R >>\nstartxref\n${startxref}\n%%EOF\n`;
  await writeFile(pdf, data);
  expect(await extractPdfFallback(pdf)).toMatchObject({
    header: {
      title: 'Maple Metadata',
      authors: [{ raw_name: 'Ada Smith' }, { raw_name: 'Jane Jones' }],
      doi: '10.1234/test',
      arxiv_id: '2401.12345',
      dates: [{ year: 2024 }],
    },
    document: {
      page_count: 1,
      body: [
        {
          elements: [
            { Paragraph: { text: 'Reading Maple with arXiv: 2401.12345' } },
          ],
        },
      ],
    },
    isScanned: false,
  });
});

test('returns a cache miss immediately, deduplicates PDFs, and limits fulltext jobs', async () => {
  const projects = new ProjectManager({ registryDir: join(dir, 'registry') });
  await projects.createProject(root, 'Research');
  const paths = [pdf, join(dir, 'Second.pdf'), join(dir, 'Third.pdf')];
  await writeFile(paths[1], '%PDF-1.6\n');
  await writeFile(paths[2], '%PDF-1.5\n');
  const sources = await Promise.all(
    [...paths, pdf].map((localPdfPath, index) =>
      projects.addSource({ title: `Paper ${index}`, localPdfPath }),
    ),
  );
  const release = Promise.withResolvers<void>();
  const firstStarted = Promise.withResolvers<void>();
  let calls = 0;
  let running = 0;
  let maxRunning = 0;
  class GatedNosco extends TestNosco {
    async processFulltext() {
      calls++;
      maxRunning = Math.max(maxRunning, ++running);
      if (calls === 1) firstStarted.resolve();
      await release.promise;
      running--;
      return document;
    }
  }
  const semantic = new SemanticIndexService(projects, new GatedNosco());
  expect(await semantic.getIndex(sources[0].id)).toBeNull();
  const indexing = semantic.indexProjectInBackground();
  await firstStarted.promise;
  release.resolve();
  await indexing;
  expect(calls).toBe(3);
  expect(maxRunning).toBe(1);
  expect(await semantic.getIndex(sources[0].id)).toEqual(
    await semantic.getIndex(sources[3].id),
  );
  expect(await semantic.getIndex(sources[0].id)).toMatchObject({
    engine: 'nosco',
  });
  expect(await readFile(join(root, '.maple/cache/.gitignore'), 'utf8')).toBe(
    '*\n',
  );
});
