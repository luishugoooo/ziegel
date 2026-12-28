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
import type { NoscoDocument } from '@ziegel/shared';
import { generateCitekey } from '@ziegel/shared';
import { NoscoError, NoscoService } from '../src/main/nosco-service';
import { ProjectIndexService } from '../src/main/project-index-service';
import { ProjectManager } from '../src/main/project-manager';
import type {
  NoteUpdatedEvent,
  PdfIndexUpdatedEvent,
  ProjectChangeEvent,
  SourceUpgradedEvent,
} from '../src/shared/ipc';

import { noscoDocument, noscoInspection } from './fixtures/nosco-v2';

const document = noscoDocument(1, {
  header: {
    schema_version: 2,
    title: 'A Ziegel Reading Study',
    authors: [{ first_name: 'Ada', last_name: 'Smith' }],
    doi: '10.1234/ziegel',
    arxiv_id: '2401.12345',
    abstract_text: 'Ziegel appears here.',
  },
  body: [
    {
      title: 'Methods',
      elements: [{ Paragraph: { text: 'Ziegel appears in the methods too.' } }],
    },
  ],
  references: [
    { schema_version: 2, doi: '10.1234/reference', title: 'Earlier research' },
  ],
});

class TestNosco extends NoscoService {
  version = 'nosco 0.2.0';
  fulltext: NoscoDocument | undefined = document;

  async checkAvailability() {
    return {
      available: true,
      binaryFound: true,
      modelsFound: true,
      modelMode: 'full' as const,
      source: 'external' as const,
      canInspect: true,
      version: this.version,
    };
  }
  async inspectPdf() {
    return noscoInspection({ header: document.header });
  }
  async processFulltext() {
    if (!this.fulltext) throw new Error('Fulltext extraction failed.');
    return this.fulltext;
  }
  async parseCitation() {
    return {
      schema_version: 2 as const,
      title: 'A pasted reference',
      authors: [{ last_name: 'Smith' }],
    };
  }
}

let dir: string;
let root: string;
let pdf: string;
let attached: Promise<unknown>[];
let noteEvents: NoteUpdatedEvent[];
let indexEvents: PdfIndexUpdatedEvent[];
let upgraded: PromiseWithResolvers<SourceUpgradedEvent>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ziegel-index-test-'));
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
      attached.push(projectIndex.indexSource(id, { projectId })),
  });
  const projectIndex = new ProjectIndexService(projects, nosco, (event) =>
    indexEvents.push(event),
  );
  await projects.createProject(root, 'Research');
  return { projects, projectIndex, nosco };
}

test('refreshes existing PDF indices when the Nosco version changes', async () => {
  const { projects, projectIndex, nosco } = await setup();
  const result = await projects.importAttachmentFromPath(pdf);
  if (result.status !== 'imported') throw new Error('Expected local import.');
  const sourceId = result.source.id;
  await Promise.all(attached);
  const original = await projectIndex.getIndex(sourceId);
  expect(original?.noscoVersion).toBe('nosco 0.2.0');

  await projectIndex.indexProjectInBackground();
  expect(await projectIndex.getIndex(sourceId)).toEqual(original);
  expect(indexEvents).toHaveLength(1);

  nosco.version = 'nosco 0.2.1';
  nosco.fulltext = undefined;
  await projectIndex.indexProjectInBackground();
  expect(await projectIndex.getIndex(sourceId)).toEqual(original);
  expect(indexEvents).toHaveLength(1);

  nosco.fulltext = { ...document, references: [] };
  await projectIndex.indexProjectInBackground();
  expect(await projectIndex.getIndex(sourceId)).toMatchObject({
    noscoVersion: 'nosco 0.2.1',
    document: nosco.fulltext,
  });
  expect(indexEvents).toHaveLength(2);
});

test('imports offline, indexes the PDF, and consolidates without overwriting a manual edit', async () => {
  const pending = Promise.withResolvers<Response>();
  const { projects, projectIndex } = await setup(
    Object.assign(() => pending.promise, { preconnect: fetch.preconnect }),
  );
  const result = await projects.importAttachmentFromPath(pdf);
  expect(result.status).toBe('imported');
  if (result.status !== 'imported') throw new Error('Expected local import.');
  const source = result.source;
  const { path: note } = await projects.createNote(
    'notes/comment.md',
    '# My own notes',
  );
  await projects.updateSource(source.id, { title: 'My edited title' });
  await Promise.all(attached);
  const index = await projectIndex.getIndex(source.id);
  expect(index).toMatchObject({
    engine: 'nosco',
    sha256: source.attachments[0]?.sha256,
    document,
  });
  expect(
    JSON.parse(
      await readFile(
        join(root, '.ziegel', 'cache', `${source.attachments[0]?.sha256}.json`),
        'utf8',
      ),
    ),
  ).toEqual(index);
  expect(indexEvents).toMatchObject([{ sourceId: source.id }]);

  pending.resolve(
    Response.json({
      message: {
        DOI: '10.1234/ziegel',
        title: ['Canonical Ziegel title'],
        author: [{ given: 'Ada', family: 'Smith' }],
        publisher: 'Ziegel Press',
        published: { 'date-parts': [[2026]] },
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
      publisher: 'Ziegel Press',
    },
  });
  expect(await projects.deriveBibliography()).toContain('Ziegel Press');
  expect(await projects.readNote(note)).toBe('# My own notes');
});

test('classifies PDFs with an extracted ISBN as books', async () => {
  const projects = new ProjectManager({
    nosco: new (class extends TestNosco {
      async inspectPdf() {
        return noscoInspection({
          header: { schema_version: 2, title: 'A Ziegel Book' },
          identifier_candidates: [
            {
              kind: 'isbn',
              value: '9780140328721',
              origin: 'frontmatter',
              rank: 100,
              page: 1,
            },
          ],
        });
      }
    })(),
    registryDir: join(dir, 'registry'),
    fetchImpl: Object.assign(async () => new Response(null, { status: 404 }), {
      preconnect: fetch.preconnect,
    }),
  });
  await projects.createProject(root, 'Research');
  await writeMetadataPdf(
    'BT /F1 12 Tf 40 100 Td (ISBN 978-0-14-032872-1) Tj ET',
    '/Title (A Ziegel Book)',
  );
  const result = await projects.importAttachmentFromPath(pdf);
  expect(result).toMatchObject({ status: 'imported' });
  if (result.status === 'imported') expect(result.source.type).toBe('book');
});

test('reports preprint and content conflicts, supports forced duplicates and replacement', async () => {
  const { projects } = await setup();
  const preprint = await projects.addSource({
    title: 'A Ziegel Reading Study',
    type: 'preprint',
    arxivId: '2401.12345',
  });
  expect(await projects.importAttachmentFromPath(pdf)).toMatchObject({
    status: 'conflict',
    match: { kind: 'preprint-upgrade' },
    existingSource: { id: preprint.id },
  });
  const upgrade = await projects.importAttachmentFromPath(pdf, {
    replaceSourceId: preprint.id,
  });
  expect(upgrade).toMatchObject({
    status: 'upgraded',
    source: {
      id: preprint.id,
      citekey: preprint.citekey,
      doi: '10.1234/ziegel',
      attachments: [{ kind: 'pdf', sha256: expect.any(String) }],
    },
  });
  expect(await projects.importAttachmentFromPath(pdf)).toMatchObject({
    status: 'conflict',
    match: { kind: 'duplicate', reason: 'Identical attachment content' },
  });
  expect(
    await projects.importAttachmentFromPath(pdf, { forceDuplicate: true }),
  ).toMatchObject({ status: 'imported' });
  expect((await projects.getActiveProjectContext())?.sources).toHaveLength(2);
});

test('parses raw citations, builds a citation graph, and searches selected zones', async () => {
  const { projects, projectIndex } = await setup();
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
  const result = await projects.importAttachmentFromPath(pdf);
  if (result.status !== 'imported') throw new Error('Expected local import.');
  await Promise.all(attached);
  await projects.createNote('notes/reading.md', '# Reading\nZiegel in a note.');
  expect(
    (await projectIndex.getCitationGraph()).referencesBySource[
      result.source.id
    ],
  ).toMatchObject([{ matchedSourceId: reference.id }]);
  expect(await projectIndex.search('Ziegel', ['body'])).toMatchObject([
    { zone: 'body', section: 'Methods' },
  ]);
  expect(await projectIndex.search('Ziegel', ['note'])).toMatchObject([
    { zone: 'note', notePath: 'notes/reading.md' },
  ]);
  expect(await projectIndex.search('Ziegel', ['reference'])).toEqual([]);
});

test('note image import rejects invalid PNGs and symlink escapes', async () => {
  const { projects } = await setup();
  const { path } = await projects.createNote('notes/figures.md', '# Figures');
  const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMl8AAAAASUVORK5CYII=';
  const png = Buffer.from(pngBase64, 'base64');
  const save = () => projects.importNoteImage(path, 'Fig. 2.png', png);
  await expect(
    projects.importNoteImage(path, 'invalid.png', Buffer.from('bad')),
  ).rejects.toThrow();
  await expect(
    projects.importNoteImage('notes/absent.md', 'test.png', png),
  ).rejects.toThrow('Note not found');
  await symlink(
    dir,
    join(root, 'notes', 'assets'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  await expect(save()).rejects.toThrow('Symbolic links');
  await rm(join(root, 'notes', 'assets'));
  const asset = await save();
  expect(await readFile(join(root, asset))).toEqual(png);
  expect(await projects.readNote(path)).toBe('# Figures');
});

async function writeMetadataPdf(text: string | string[], metadata: string) {
  const pages = Array.isArray(text) ? text : [text];
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${4 + index * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...pages.flatMap((content, index) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ]),
    `<< ${metadata} >>`,
  ];
  let data = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = data.length;
    data += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const startxref = data.length;
  data += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets)
    data += `${String(offset).padStart(10, '0')} 00000 n \n`;
  data += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${objects.length} 0 R >>\nstartxref\n${startxref}\n%%EOF\n`;
  await writeFile(pdf, data);
}

const integrationTest = process.env.ZIEGEL_TEST_NOSCO_BIN ? test : test.skip;

integrationTest(
  'runs model-free inspection against a real PDF and reports unreadable files',
  async () => {
    const nosco = new NoscoService({
      binary: process.env.ZIEGEL_TEST_NOSCO_BIN,
      modelsDir: join(dir, 'missing'),
    });
    await expect(nosco.inspectPdf(pdf)).rejects.toMatchObject({
      category: 'parse-failed',
    });
    await writeMetadataPdf(
      'BT /F1 12 Tf 40 100 Td (Reading Ziegel with arXiv: 2401.12345) Tj ET',
      '/Title (Ziegel Metadata) /Author (Ada Smith; Jane Jones)',
    );
    expect(await nosco.inspectPdf(pdf)).toMatchObject({
      header: { title: 'Ziegel Metadata', arxiv_id: '2401.12345' },
      physical_page_count: 1,
      extraction_status: 'complete',
      sampled_paragraphs: [
        { page: 1, text: 'Reading Ziegel with arXiv: 2401.12345' },
      ],
      is_scanned: false,
    });
  },
);

test('upgrades a fresh PDF import with a creation year later than publication', async () => {
  const title = 'A Ziegel Reading Study';
  await writeMetadataPdf(
    'BT /F1 12 Tf 40 100 Td (A Ziegel Reading Study) Tj ET',
    '/Title (A Ziegel Reading Study) /Author (Ada Smith) /CreationDate (D:20160809)',
  );
  class MetadataNosco extends TestNosco {
    async inspectPdf() {
      return noscoInspection({
        header: {
          schema_version: 2,
          title,
          authors: [{ first_name: 'Ada', last_name: 'Smith' }],
        },
      });
    }
  }
  const projects = new ProjectManager({
    nosco: new MetadataNosco(),
    registryDir: join(dir, 'registry'),
    onSourceUpgraded: upgraded.resolve,
    fetchImpl: Object.assign(
      async (input: Parameters<typeof fetch>[0]) =>
        String(input).startsWith('https://api.crossref.org/works?')
          ? Response.json({
              message: {
                items: [
                  {
                    DOI: '10.1234/ziegel',
                    title: [title],
                    author: [{ given: 'Ada', family: 'Smith' }],
                    published: { 'date-parts': [[1996]] },
                    type: 'journal-article',
                  },
                ],
              },
            })
          : new Response(null, { status: 404 }),
      { preconnect: fetch.preconnect },
    ),
  });
  await projects.createProject(root, 'Research');
  const result = await projects.importAttachmentFromPath(pdf);
  expect(result.status).toBe('imported');
  expect(result.source.year).toBeUndefined();
  expect(await upgraded.promise).toMatchObject({
    provider: 'crossref',
    source: { id: result.source.id, doi: '10.1234/ziegel', year: '1996' },
  });
});

const provisionalKey = 'anon2019facilitative';
const enrichedKey = 'mcadam2018politicala';
test.each([
  { scenario: 'no edits', edit: undefined, expectedKey: enrichedKey },
  {
    scenario: 'a tag edit',
    edit: { tags: ['reading'] },
    expectedKey: enrichedKey,
  },
  {
    scenario: 'a manual citekey',
    edit: { citekey: 'chapter-manual' },
    expectedKey: 'chapter-manual',
  },
  {
    scenario: 'a title edit',
    edit: { title: 'My chapter' },
    expectedKey: provisionalKey,
  },
  {
    scenario: 'a year edit',
    edit: { year: '2021' },
    expectedKey: provisionalKey,
  },
  {
    scenario: 'an author edit',
    edit: {
      authors: [{ kind: 'person' as const, first: 'Ada', last: 'Smith' }],
    },
    expectedKey: provisionalKey,
  },
])(
  'keeps citations consistent when PDF metadata arrives after $scenario',
  async ({ edit, expectedKey }) => {
    const doi = '10.1002/9781119168577.ch1';
    class PartCoverNosco extends TestNosco {
      async inspectPdf() {
        return noscoInspection({
          header: {
            schema_version: 2,
            title: 'Facilitative and Constraining Contexts and Conditions',
            publication_date: { year: 2019 },
            doi,
          },
        });
      }
    }
    const pending = Promise.withResolvers<Response>();
    const projects = new ProjectManager({
      nosco: new PartCoverNosco(),
      registryDir: join(dir, 'registry'),
      fetchImpl: Object.assign(() => pending.promise, {
        preconnect: fetch.preconnect,
      }),
      onSourceUpgraded: upgraded.resolve,
    });
    await projects.createProject(root, 'Research');
    const otherPdf = join(dir, 'Other.pdf');
    await writeFile(otherPdf, '%PDF-1.7\n% Other paper\n');
    const other = await projects.addSource({
      title: 'Existing citation',
      localFilePath: otherPdf,
    });
    await projects.updateSource(other.id, { citekey: 'mcadam2018political' });

    const result = await projects.importAttachmentFromPath(pdf);
    if (result.status !== 'imported') throw new Error('Expected local import.');
    const { id, citekey, attachments } = result.source;
    expect(citekey).toBe(provisionalKey);
    // Cite the provisional key while the metadata request is still in flight.
    const note = await projects.createNote(
      'notes/chapter.md',
      `See [@${citekey}, p. 1; @mcadam2018political].`,
    );
    const typst = await projects.createTypstFile(
      'typst/chapter.typ',
      `@${citekey} and #cite(<${citekey}>)`,
    );
    for (const owner of [result.source, other]) {
      await projects.addHighlight(owner.id, {
        attachmentSha256: owner.attachments[0]?.sha256 ?? '',
        anchor: {
          kind: 'pdf',
          page: 1,
          rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
        },
        text: 'Chapter introduction',
        annotation: `Compare @${citekey}.`,
        color: 'amber',
      });
    }
    if (edit) await projects.updateSource(id, edit);
    // Observe only the background commit, excluding any manual key change.
    const updates: ProjectChangeEvent[] = [];
    const unsubscribe = projects.addListener({
      onProjectChange: (event) => updates.push(event),
      onNoteUpdated: (event) => noteEvents.push(event),
    });
    pending.resolve(
      Response.json({
        message: {
          DOI: doi,
          title: ['The Political Context of Social Movements'],
          author: [
            { given: 'Doug', family: 'McAdam' },
            { given: 'Sidney', family: 'Tarrow' },
          ],
          published: { 'date-parts': [[2018]] },
          type: 'book-chapter',
        },
      }),
    );

    const upgrade = await upgraded.promise;
    unsubscribe();
    expect(upgrade).toMatchObject({
      source: {
        ...edit,
        id,
        citekey: expectedKey,
        highlights: [{ annotation: `Compare @${expectedKey}.` }],
        authors: edit?.authors ?? [
          { kind: 'person', first: 'Doug', last: 'McAdam' },
          { kind: 'person', first: 'Sidney', last: 'Tarrow' },
        ],
        attachments,
      },
    });
    const markdown = `See [@${expectedKey}, p. 1; @mcadam2018political].`;
    const typstText = `@${expectedKey} and #cite(<${expectedKey}>)`;
    expect(await projects.readNote(note.path)).toBe(markdown);
    expect(await projects.readTypstFile(typst.path)).toBe(typstText);
    const owner = (await projects.getActiveProject())?.project.sources.find(
      (source) => source.id === other.id,
    );
    expect(owner?.highlights[0].annotation).toBe(`Compare @${expectedKey}.`);
    expect(updates).toHaveLength(1);
    const [delta] = updates;
    expect(delta.kind).toBe('delta');
    expect(delta.upsertedSources).toContainEqual(upgrade.source);
    if (expectedKey === enrichedKey) {
      expect(delta.upsertedSources).toContainEqual(owner);
      expect(delta.upsertedNotes).toMatchObject([{ path: note.path }]);
      expect(delta.updatedTypstFiles).toEqual([
        { path: typst.path, content: typstText },
      ]);
      expect(noteEvents).toMatchObject([
        { path: note.path, content: markdown },
      ]);
    } else {
      expect(delta.upsertedSources).toHaveLength(1);
      expect(delta.upsertedNotes).toHaveLength(0);
      expect(delta.updatedTypstFiles ?? []).toHaveLength(0);
      expect(noteEvents).toHaveLength(0);
    }
    const bibliography = await projects.deriveBibliography();
    expect(bibliography).toContain(`{${expectedKey},`);
    if (expectedKey !== citekey)
      expect(bibliography).not.toContain(`{${citekey},`);
  },
);

test('returns a cache miss immediately, deduplicates PDFs, and limits fulltext jobs', async () => {
  const projects = new ProjectManager({ registryDir: join(dir, 'registry') });
  await projects.createProject(root, 'Research');
  const paths = [pdf, join(dir, 'Second.pdf'), join(dir, 'Third.pdf')];
  await writeFile(paths[1], '%PDF-1.6\n');
  await writeFile(paths[2], '%PDF-1.5\n');
  const sources = await Promise.all(
    [...paths, pdf].map((localFilePath, index) =>
      projects.addSource({ title: `Paper ${index}`, localFilePath }),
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
  const projectIndex = new ProjectIndexService(projects, new GatedNosco());
  expect(await projectIndex.getIndex(sources[0].id)).toBeNull();
  const indexing = projectIndex.indexProjectInBackground();
  await firstStarted.promise;
  release.resolve();
  await indexing;
  expect(calls).toBe(3);
  expect(maxRunning).toBe(1);
  expect(await projectIndex.getIndex(sources[0].id)).toEqual(
    await projectIndex.getIndex(sources[3].id),
  );
  expect(await projectIndex.getIndex(sources[0].id)).toMatchObject({
    engine: 'nosco',
  });
  expect(await readFile(join(root, '.ziegel/cache/.gitignore'), 'utf8')).toBe(
    '*\n',
  );
});

test('upgrades a cached failure when Nosco becomes available', async () => {
  const projects = new ProjectManager({ registryDir: join(dir, 'registry') });
  await projects.createProject(root, 'Research');
  const source = await projects.addSource({
    title: 'Paper',
    localFilePath: pdf,
  });
  const withoutNosco = new ProjectIndexService(
    projects,
    new NoscoService({ binary: join(dir, 'missing-nosco'), env: {} }),
  );
  expect(await withoutNosco.indexSource(source.id)).toMatchObject({
    engine: 'unavailable',
    extractionStatus: 'failed',
    failureCategory: 'binary-missing',
  });

  const withNosco = new ProjectIndexService(projects, new TestNosco());
  await withNosco.indexProjectInBackground();
  expect(await withNosco.getIndex(source.id)).toMatchObject({
    engine: 'nosco',
    document,
  });
});

test('reuses disk-parsed PDFs and citation graphs, then updates search incrementally', async () => {
  const projects = new ProjectManager({ registryDir: join(dir, 'registry') });
  const project = await projects.createProject(root, 'Research');
  const source = await projects.addSource({
    title: 'Paper',
    localFilePath: pdf,
  });
  const cache = join(
    root,
    '.ziegel/cache',
    `${source.attachments[0]?.sha256}.json`,
  );
  const writer = new ProjectIndexService(projects, new TestNosco());
  await writer.reindex(source.id);
  const projectIndex = new ProjectIndexService(projects, new TestNosco());
  const index = await projectIndex.getIndex(source.id);
  expect(index?.document).toEqual(document);
  await rm(cache);
  expect(await projectIndex.getIndex(source.id)).toBe(index);
  const graph = await projectIndex.getCitationGraph();
  expect(await projectIndex.getCitationGraph()).toBe(graph);
  await projects.createNote('notes/background.md', '# Notes\nPaleobotany');
  expect(await projectIndex.getCitationGraph()).toBe(graph);
  expect(await projectIndex.search('Paleobotany', ['note'])).toHaveLength(1);
  expect(await projectIndex.search('Ziegel', ['body'])).toHaveLength(1);

  // Removing the backing files outside Ziegel makes a full rebuild observable.
  await rm(join(root, 'notes/background.md'));
  const reference = await projects.addSource({
    title: 'Earlier research',
    doi: '10.1234/reference',
  });
  const updatedGraph = await projectIndex.getCitationGraph();
  expect(updatedGraph).not.toBe(graph);
  expect(updatedGraph.referencesBySource[source.id]).toMatchObject([
    { matchedSourceId: reference.id },
  ]);
  const reading = await projects.createNote(
    'notes/reading.md',
    '# Fieldwork\nDendrochronology',
  );
  expect(await projectIndex.search('Dendrochronology', ['note'])).toHaveLength(
    1,
  );
  expect(await projectIndex.search('Paleobotany', ['note'])).toHaveLength(1);
  const highlight = await projects.addHighlight(source.id, {
    attachmentSha256: source.attachments[0]?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 1,
      rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
    },
    text: 'Evergreen',
    color: 'amber',
  });
  expect(await projectIndex.search('Evergreen', ['highlight'])).toHaveLength(1);
  await projects.updateHighlight(source.id, highlight.id, {
    text: 'Deciduous',
  });
  expect(await projectIndex.search('Evergreen', ['highlight'])).toEqual([]);
  expect(await projectIndex.search('Deciduous', ['highlight'])).toHaveLength(1);
  expect(await projectIndex.getCitationGraph()).toBe(updatedGraph);
  await projects.renameNote(reading.path, 'notes/fieldwork.md');
  expect(await projectIndex.search('Dendrochronology', ['note'])).toMatchObject(
    [{ notePath: 'notes/fieldwork.md' }],
  );
  await projects.deleteNote('notes/fieldwork.md');
  expect(await projectIndex.search('Dendrochronology', ['note'])).toEqual([]);

  class UpdatedNosco extends TestNosco {
    async processFulltext() {
      return {
        ...document,
        body: [{ elements: [{ Paragraph: { text: 'Photosynthesis' } }] }],
      };
    }
  }
  // A second source with new PDF content exercises completion on an already-built search index.
  const latestPdf = join(dir, 'updated.pdf');
  await writeFile(latestPdf, '%PDF-1.6\n');
  const latest = await projects.addSource({
    title: 'Second paper',
    localFilePath: latestPdf,
  });
  const live = new ProjectIndexService(projects, new UpdatedNosco());
  expect(await live.search('Photosynthesis', ['body'])).toEqual([]);
  const beforeParse = await live.getCitationGraph();
  await live.reindex(latest.id);
  expect(await live.search('Photosynthesis', ['body'])).toMatchObject([
    { sourceId: latest.id },
  ]);
  expect(await live.getCitationGraph()).not.toBe(beforeParse);
  await projects.closeProject();
  expect(await live.search('Photosynthesis')).toEqual([]);
  expect(await live.getIndex(latest.id)).toBeNull();
  await projects.openRecent(project.project.meta.id);
  expect(await live.search('Photosynthesis', ['body'])).toHaveLength(1);
  expect(await projectIndex.search('Paleobotany', ['note'])).toEqual([]);
});

test('copies sources with cached PDFs and rebased highlights independently of notes', async () => {
  const registryDir = join(dir, 'registry');
  let parses = 0;
  const attachedIds: string[] = [];
  class CountingNosco extends TestNosco {
    async processFulltext() {
      parses++;
      return document;
    }
  }
  const projects = new ProjectManager({
    registryDir,
    getProjectsDir: () => join(dir, 'managed'),
    onPdfAttached: (projectId, sourceId) => {
      attachedIds.push(sourceId);
      attached.push(projectIndex.indexSource(sourceId, { projectId }));
    },
  });
  const projectIndex = new ProjectIndexService(projects, new CountingNosco());
  const origin = await projects.createManagedProject('Origin');
  const original = await projects.addSource({
    title: 'A red ziegel',
    doi: '10.1234/origin',
    localFilePath: pdf,
    tags: ['tree'],
  });
  const edited = await projects.updateSource(original.id, {
    title: 'A revised red ziegel',
    authors: [{ kind: 'person', last: 'Example' }],
    year: '2026',
  });
  const plain = await projects.addSource({ title: 'Paper without a PDF' });
  const highlight = await projects.addHighlight(original.id, {
    attachmentSha256: original.attachments[0]?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 2,
      rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
    },
    text: 'Quoted observation',
    color: 'amber',
  });
  await projects.createNote('notes/reading.md', `![[hl:${highlight.id}]]`);
  await Promise.all(attached);
  expect(parses).toBe(1);

  const destination = await projects.createProject(root, 'Destination');
  const collection = await projects.addCollection({ name: 'Copied' });
  const collision = await projects.addSource({
    title: 'Unrelated source',
  });
  const generated = generateCitekey(edited);
  await projects.updateSource(collision.id, { citekey: generated });
  const occupiedPdf = `sources/${generated}a.pdf`;
  const occupiedNote = `notes/${generated}a.md`;
  await writeFile(join(root, occupiedPdf), 'existing PDF');
  await projects.createNote(occupiedNote, '# Existing note');
  await rm(join(registryDir, 'recent-projects.json'));
  expect(await projectIndex.search('Ziegel')).toEqual([]);

  const input = {
    fromProjectId: origin.project.meta.id,
    sourceIds: [original.id, original.id, plain.id],
    targetCollectionId: collection.id,
  };
  const result = await projects.copySourcesFromProject(input);
  expect(result.skipped).toEqual([]);
  expect(result.copied).toHaveLength(2);
  const [source] = result.copied;
  expect(source).toMatchObject({
    title: edited.title,
    doi: original.doi,
    tags: ['tree'],
    collectionIds: [collection.id],
    attachments: [{ kind: 'pdf', sha256: original.attachments[0]?.sha256 }],
  });
  expect(source.id).not.toBe(original.id);
  expect(source.attachments[0]?.path).not.toBe(occupiedPdf);
  expect(await projects.readNote(occupiedNote)).toBe('# Existing note');
  expect(await readFile(join(root, occupiedPdf), 'utf8')).toBe('existing PDF');
  expect(
    await readFile(join(root, source.attachments[0]?.path ?? ''), 'utf8'),
  ).toBe(await readFile(pdf, 'utf8'));
  const relativeCache = `.ziegel/cache/${original.attachments[0]?.sha256}.json`;
  expect(await readFile(join(root, relativeCache), 'utf8')).toBe(
    await readFile(join(origin.path, relativeCache), 'utf8'),
  );
  expect(await readFile(join(root, '.ziegel/cache/.gitignore'), 'utf8')).toBe(
    '*\n',
  );
  expect(attachedIds).toEqual([original.id]);
  expect(await projectIndex.search('Ziegel', ['body'])).toMatchObject([
    { sourceId: source.id },
  ]);
  expect(parses).toBe(1);
  const [copiedHighlight] = source.highlights;
  expect(copiedHighlight).toMatchObject({
    sourceId: source.id,
    text: highlight.text,
  });
  expect(copiedHighlight.id).not.toBe(highlight.id);
  expect(source.citekey).toBe(`${generated}a`);
  expect(await projects.listNotes()).toHaveLength(1);

  const duplicating = { ...input, sourceIds: [original.id] };
  expect(await projects.copySourcesFromProject(duplicating)).toEqual({
    copied: [],
    skipped: [
      {
        sourceId: original.id,
        title: edited.title,
        reason: 'Identical attachment content',
        existingSourceId: source.id,
      },
    ],
  });
  const graph = await projectIndex.getCitationGraph();
  const existingFiles = await readdir(join(root, 'sources'));
  await expect(
    projects.copySourcesFromProject({
      ...duplicating,
      forceDuplicate: true,
      sourceIds: [original.id, 'missing'],
    }),
  ).rejects.toThrow('Source not found');
  expect(await readdir(join(root, 'sources'))).toEqual(existingFiles);
  expect(await projectIndex.getCitationGraph()).toBe(graph);
  const replacementIndex = {
    ...JSON.parse(await readFile(join(origin.path, relativeCache), 'utf8')),
    document: {
      ...document,
      body: [{ elements: [{ Paragraph: { text: 'Xylem transport' } }] }],
    },
  };
  await writeFile(
    join(origin.path, relativeCache),
    JSON.stringify(replacementIndex),
  );
  const withoutHighlights = (
    await projects.copySourcesFromProject({
      ...duplicating,
      forceDuplicate: true,
      includeHighlights: false,
    })
  ).copied[0];
  expect(await projectIndex.getCitationGraph()).not.toBe(graph);
  expect(await projectIndex.search('Ziegel', ['body'])).toEqual([]);
  expect(await projectIndex.search('Xylem', ['body'])).toMatchObject([
    { sourceId: source.id },
    { sourceId: withoutHighlights.id },
  ]);
  expect(withoutHighlights.citekey).not.toBe(source.citekey);
  expect(withoutHighlights.highlights).toEqual([]);
  expect(await projects.listNotes()).toHaveLength(1);
  expect(attachedIds).toEqual([original.id]);
  expect(
    await projects.listProjectSources(destination.project.meta.id),
  ).toHaveLength(4);
  await expect(
    projects.copySourcesFromProject({
      ...input,
      targetCollectionId: 'missing',
    }),
  ).rejects.toThrow('Collection not found');
  await expect(
    projects.copySourcesFromProject({
      ...input,
      fromProjectId: destination.project.meta.id,
    }),
  ).rejects.toThrow('Choose a different source project.');
});

test('requests indexing after committing a copied PDF with no source cache', async () => {
  let indexCopies = false;
  let parses = 0;
  class CountingNosco extends TestNosco {
    async processFulltext() {
      parses++;
      return document;
    }
  }
  const projects = new ProjectManager({
    registryDir: join(dir, 'registry'),
    onPdfAttached: (projectId, sourceId) => {
      if (indexCopies)
        attached.push(projectIndex.indexSource(sourceId, { projectId }));
    },
  });
  const projectIndex = new ProjectIndexService(projects, new CountingNosco());
  const origin = await projects.createProject(join(dir, 'origin'), 'Origin');
  const source = await projects.addSource({
    title: 'Unindexed paper',
    localFilePath: pdf,
  });
  await projects.createProject(root, 'Destination');
  indexCopies = true;
  const {
    copied: [copy],
  } = await projects.copySourcesFromProject({
    fromProjectId: origin.project.meta.id,
    sourceIds: [source.id],
  });
  expect(attached).toHaveLength(1);
  await Promise.all(attached);
  expect(parses).toBe(1);
  expect(await projectIndex.getIndex(copy.id)).toMatchObject({
    engine: 'nosco',
    sha256: copy.attachments[0]?.sha256,
  });
});

test('uses Nosco inspection to enrich direct PDF imports and persist labels', async () => {
  class DirectPdfNosco extends TestNosco {
    async inspectPdf() {
      return noscoInspection({
        header: {
          schema_version: 2,
          title: 'The Ziegel Research Handbook',
          authors: [{ organization: 'Ziegel Research Group' }],
        },
        identifier_candidates: [
          {
            kind: 'doi',
            value: '10.1234/cited',
            origin: 'frontmatter',
            rank: 10,
            page: 1,
          },
          {
            kind: 'doi',
            value: '10.1234/ziegel',
            origin: 'xmp',
            rank: 100,
            page: null,
          },
        ],
        page_labels: ['iv'],
      });
    }
  }
  const manager = new ProjectManager({
    nosco: new DirectPdfNosco(),
    registryDir: join(dir, 'registry'),
    fetchImpl: Object.assign(async () => new Response(null, { status: 404 }), {
      preconnect: fetch.preconnect,
    }),
  });
  await manager.createProject(root, 'Research');
  const imported = await manager.importSource(
    {
      source: { title: 'paper.pdf', type: 'webpage' },
      isDirectPdf: true,
    },
    { path: pdf, kind: 'pdf' },
  );
  expect(imported).toMatchObject({
    attachedKind: 'pdf',
    source: {
      title: 'The Ziegel Research Handbook',
      doi: '10.1234/ziegel',
      authors: [{ kind: 'org', name: 'Ziegel Research Group' }],
      attachments: [{ pageLabels: ['iv'] }],
    },
  });
});

test.each([
  { status: 'failed', scanned: false, category: 'parse-failed' },
  { status: 'complete', scanned: true, category: 'scanned' },
  { status: 'complete', scanned: false, category: 'low-text' },
] as const)(
  'reports $category from an inspection index',
  async ({ status, scanned, category }) => {
    const projects = new ProjectManager({ registryDir: join(dir, 'registry') });
    await projects.createProject(root, 'Research');
    const source = await projects.addSource({
      title: 'Paper',
      localFilePath: pdf,
    });
    class InspectOnly extends TestNosco {
      async processFulltext(): Promise<never> {
        throw new NoscoError('models-missing', 'No full-text models.');
      }

      async inspectPdf() {
        return noscoInspection({
          extraction_status: status,
          is_scanned: scanned,
          page_labels: ['ii'],
        });
      }
    }
    const projectIndex = new ProjectIndexService(projects, new InspectOnly());
    expect(await projectIndex.indexSource(source.id)).toMatchObject({
      version: 2,
      engine: 'inspect',
      extractionStatus: status,
      failureCategory: category,
      pageLabels: ['ii'],
    });
    expect(
      (await projects.getActiveProject())?.project.sources[0].attachments[0]
        ?.pageLabels,
    ).toEqual(['ii']);
  },
);

test('supplemental PDFs have independent search hits and leave the citation graph on the primary', async () => {
  const { projects, projectIndex, nosco } = await setup();
  const source = await projects.addSource({
    title: 'Paper',
    localFilePath: pdf,
  });
  await Promise.all(attached);
  expect(await projectIndex.search('Ziegel', ['body'])).toHaveLength(1);
  const file = join(dir, 'extra.pdf');
  await writeFile(file, '%PDF-1.7\nAdditional content');
  nosco.fulltext = noscoDocument(1, {
    body: [
      {
        title: 'Appendix',
        elements: [
          { Paragraph: { text: 'Photosynthesis experiment details' } },
        ],
      },
    ],
  });
  const result = await projects.attachFile(source.id, file);
  await Promise.all(attached);
  const extra = result.attachments[1];
  if (!extra) throw new Error('Missing supplement');
  expect(await projectIndex.search('Photosynthesis', ['body'])).toMatchObject([
    {
      sourceId: source.id,
      attachmentSha256: extra.sha256,
      title: 'Paper · extra.pdf',
    },
  ]);
  expect((await projectIndex.getIndex(source.id, extra.sha256))?.sha256).toBe(
    extra.sha256,
  );
  expect(await projectIndex.search('Ziegel', ['body'])).toHaveLength(1);
  expect(
    (await projectIndex.getCitationGraph()).referencesBySource[source.id],
  ).toHaveLength(1);
  await projects.detachAttachment(source.id, extra.sha256);
  expect(await projectIndex.search('Photosynthesis', ['body'])).toEqual([]);
});

test('buildSearch reconciles concurrent note create, edit, move, and delete mutations', async () => {
  const { projects, projectIndex } = await setup();
  await projects.createNote('notes/keep.md', '# Keep\nInitial alpha');
  await projects.createNote('notes/edit-me.md', '# Edit\nOld beta');
  await projects.createNote('notes/delete-me.md', '# Delete\nVanishing gamma');
  await projects.createNote('notes/move-me.md', '# Move\nRelocating delta');

  // Pause buildSearch() right after it snapshots the initial project state.
  const originalGetActiveProject = projects.getActiveProject.bind(projects);
  const snapshotTaken = Promise.withResolvers<void>();
  const resumeBuild = Promise.withResolvers<void>();
  let intercepted = false;
  projects.getActiveProject = async () => {
    const snapshot = await originalGetActiveProject();
    if (!intercepted) {
      intercepted = true;
      snapshotTaken.resolve();
      await resumeBuild.promise;
    }
    return snapshot;
  };

  const pendingSearch = projectIndex.search('alpha', ['note']);
  await snapshotTaken.promise;

  // Mutate notes while buildSearch() is in flight with active.search === null.
  await projects.createNote('notes/created.md', '# Created\nFresh epsilon');
  await projects.writeNote('notes/edit-me.md', '# Edit\nUpdated zeta');
  await projects.deleteNote('notes/delete-me.md');
  await projects.renameNote('notes/move-me.md', 'notes/moved.md');

  resumeBuild.resolve();
  expect(await pendingSearch).toMatchObject([
    { zone: 'note', notePath: 'notes/keep.md' },
  ]);

  expect(await projectIndex.search('epsilon', ['note'])).toMatchObject([
    { zone: 'note', notePath: 'notes/created.md' },
  ]);
  expect(await projectIndex.search('zeta', ['note'])).toMatchObject([
    { zone: 'note', notePath: 'notes/edit-me.md' },
  ]);
  expect(await projectIndex.search('beta', ['note'])).toEqual([]);
  expect(await projectIndex.search('gamma', ['note'])).toEqual([]);
  expect(await projectIndex.search('delta', ['note'])).toMatchObject([
    { zone: 'note', notePath: 'notes/moved.md' },
  ]);
});

test('buildSearch reconciles newly added and updated PDFs from disk cache after LRU eviction', async () => {
  const { projects, nosco } = await setup();
  // Seed 26 distinct sources with disk-cached PDFs (> 24-item in-memory LRU).
  const initialSources = [];
  for (let i = 0; i < 26; i++) {
    const file = join(dir, `paper-${i}.pdf`);
    await writeFile(file, `%PDF-1.7\n% Paper number ${i}\n`);
    nosco.fulltext = noscoDocument(1, {
      body: [
        {
          title: 'Body',
          elements: [{ Paragraph: { text: `BaselineToken${i}` } }],
        },
      ],
    });
    const source = await projects.addSource({
      title: `Paper ${i}`,
      localFilePath: file,
    });
    initialSources.push(source);
  }
  await Promise.all(attached);

  // Prepare an extra PDF whose cache already exists on disk (never loaded into LRU).
  const extraPdf = join(dir, 'reconciled-extra.pdf');
  const extraContent = '%PDF-1.7\n% Reconciled extra PDF\n';
  await writeFile(extraPdf, extraContent);
  const { createHash } = await import('node:crypto');
  const extraSha = createHash('sha256').update(extraContent).digest('hex');
  await mkdir(join(root, '.ziegel', 'cache'), { recursive: true });
  await writeFile(
    join(root, '.ziegel', 'cache', `${extraSha}.json`),
    JSON.stringify({
      version: 2,
      sha256: extraSha,
      extractedAt: new Date().toISOString(),
      engine: 'nosco',
      noscoVersion: nosco.version,
      extractionStatus: 'complete',
      physicalPageCount: 1,
      failedPages: [],
      pageLabels: null,
      document: noscoDocument(1, {
        body: [
          {
            title: 'Appendix',
            elements: [{ Paragraph: { text: 'DiskCachedExtraToken' } }],
          },
        ],
      }),
    }),
  );

  // Use a fresh ProjectIndexService so active.search is null and active.pdfs LRU is empty.
  const freshIndex = new ProjectIndexService(projects, nosco);
  const originalGetActiveProject = projects.getActiveProject.bind(projects);
  const snapshotTaken = Promise.withResolvers<void>();
  const resumeBuild = Promise.withResolvers<void>();
  let intercepted = false;
  projects.getActiveProject = async () => {
    const snapshot = await originalGetActiveProject();
    if (!intercepted) {
      intercepted = true;
      snapshotTaken.resolve();
      await resumeBuild.promise;
    }
    return snapshot;
  };

  const pendingSearch = freshIndex.search('BaselineToken0', ['body']);
  await snapshotTaken.promise;

  // 1. Re-index source #0 with updated content while buildSearch is paused.
  //    When buildSearch resumes and reads 26 PDFs, source #0's cache will be
  //    evicted from the 24-item LRU before reconciliation runs.
  nosco.fulltext = noscoDocument(1, {
    body: [
      {
        title: 'Updated',
        elements: [{ Paragraph: { text: 'ReindexedEvictedToken' } }],
      },
    ],
  });
  await freshIndex.reindex(initialSources[0].id);

  // 2. Add a brand-new source whose PDF cache is only on disk (not in LRU).
  const added = await projects.addSource({
    title: 'Concurrent Disk Cached Paper',
    localFilePath: extraPdf,
  });

  resumeBuild.resolve();
  await pendingSearch;

  expect(
    await freshIndex.search('ReindexedEvictedToken', ['body']),
  ).toMatchObject([{ sourceId: initialSources[0].id }]);
  expect(
    await freshIndex.search('DiskCachedExtraToken', ['body']),
  ).toMatchObject([{ sourceId: added.id }]);
});
