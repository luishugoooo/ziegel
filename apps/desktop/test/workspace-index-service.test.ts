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
import { WorkspaceIndexService } from '../src/main/workspace-index-service';
import { WorkspaceManager } from '../src/main/workspace-manager';
import type {
  NoteUpdatedEvent,
  PdfIndexUpdatedEvent,
  SourceUpgradedEvent,
  WorkspaceChangeEvent,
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
  root = join(dir, 'workspace');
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
  const workspaces = new WorkspaceManager({
    nosco,
    registryDir: join(dir, 'registry'),
    fetchImpl,
    onNoteUpdated: (event) => noteEvents.push(event),
    onSourceUpgraded: upgraded.resolve,
    onPdfAttached: (workspaceId, id) =>
      attached.push(workspaceIndex.indexSource(id, { workspaceId })),
  });
  const workspaceIndex = new WorkspaceIndexService(workspaces, nosco, (event) =>
    indexEvents.push(event),
  );
  await workspaces.createWorkspace(root, 'Research');
  return { workspaces, workspaceIndex, nosco };
}

test('refreshes existing PDF indices when the Nosco version changes', async () => {
  const { workspaces, workspaceIndex, nosco } = await setup();
  const result = await workspaces.importAttachmentFromPath(pdf);
  if (result.status !== 'imported') throw new Error('Expected local import.');
  const sourceId = result.source.id;
  await Promise.all(attached);
  const original = await workspaceIndex.getIndex(sourceId);
  expect(original?.noscoVersion).toBe('nosco 0.2.0');

  await workspaceIndex.indexWorkspaceInBackground();
  expect(await workspaceIndex.getIndex(sourceId)).toEqual(original);
  expect(indexEvents).toHaveLength(1);

  nosco.version = 'nosco 0.2.1';
  nosco.fulltext = undefined;
  await workspaceIndex.indexWorkspaceInBackground();
  expect(await workspaceIndex.getIndex(sourceId)).toEqual(original);
  expect(indexEvents).toHaveLength(1);

  nosco.fulltext = { ...document, references: [] };
  await workspaceIndex.indexWorkspaceInBackground();
  expect(await workspaceIndex.getIndex(sourceId)).toMatchObject({
    noscoVersion: 'nosco 0.2.1',
    document: nosco.fulltext,
  });
  expect(indexEvents).toHaveLength(2);
});

test('imports offline, indexes the PDF, and consolidates without overwriting a manual edit', async () => {
  const pending = Promise.withResolvers<Response>();
  const { workspaces, workspaceIndex } = await setup(
    Object.assign(() => pending.promise, { preconnect: fetch.preconnect }),
  );
  const result = await workspaces.importAttachmentFromPath(pdf);
  expect(result.status).toBe('imported');
  if (result.status !== 'imported') throw new Error('Expected local import.');
  const source = result.source;
  const { path: note } = await workspaces.createNote(
    'notes/comment.md',
    '# My own notes',
  );
  await workspaces.updateSource(source.id, { title: 'My edited title' });
  await Promise.all(attached);
  const index = await workspaceIndex.getIndex(source.id);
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
  expect(await workspaces.deriveBibliography()).toContain('Ziegel Press');
  expect(await workspaces.readNote(note)).toBe('# My own notes');
});

test('classifies PDFs with an extracted ISBN as books', async () => {
  const workspaces = new WorkspaceManager({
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
  await workspaces.createWorkspace(root, 'Research');
  await writeMetadataPdf(
    'BT /F1 12 Tf 40 100 Td (ISBN 978-0-14-032872-1) Tj ET',
    '/Title (A Ziegel Book)',
  );
  const result = await workspaces.importAttachmentFromPath(pdf);
  expect(result).toMatchObject({ status: 'imported' });
  if (result.status === 'imported') expect(result.source.type).toBe('book');
});

test('reports preprint and content conflicts, supports forced duplicates and replacement', async () => {
  const { workspaces } = await setup();
  const preprint = await workspaces.addSource({
    title: 'A Ziegel Reading Study',
    type: 'preprint',
    arxivId: '2401.12345',
  });
  expect(await workspaces.importAttachmentFromPath(pdf)).toMatchObject({
    status: 'conflict',
    match: { kind: 'preprint-upgrade' },
    existingSource: { id: preprint.id },
  });
  const upgrade = await workspaces.importAttachmentFromPath(pdf, {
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
  expect(await workspaces.importAttachmentFromPath(pdf)).toMatchObject({
    status: 'conflict',
    match: { kind: 'duplicate', reason: 'Identical attachment content' },
  });
  expect(
    await workspaces.importAttachmentFromPath(pdf, { forceDuplicate: true }),
  ).toMatchObject({ status: 'imported' });
  expect((await workspaces.getActiveWorkspaceContext())?.sources).toHaveLength(
    2,
  );
});

test('parses raw citations, builds a citation graph, and searches selected zones', async () => {
  const { workspaces, workspaceIndex } = await setup();
  expect(
    await workspaces.lookupMetadata('Smith. A pasted reference.'),
  ).toMatchObject({
    resolvedFrom: 'citation',
    source: { title: 'A pasted reference' },
  });
  const reference = await workspaces.addSource({
    title: 'Earlier research',
    doi: '10.1234/reference',
  });
  const result = await workspaces.importAttachmentFromPath(pdf);
  if (result.status !== 'imported') throw new Error('Expected local import.');
  await Promise.all(attached);
  await workspaces.createNote(
    'notes/reading.md',
    '# Reading\nZiegel in a note.',
  );
  expect(
    (await workspaceIndex.getCitationGraph()).referencesBySource[
      result.source.id
    ],
  ).toMatchObject([{ matchedSourceId: reference.id }]);
  expect(await workspaceIndex.search('Ziegel', ['body'])).toMatchObject([
    { zone: 'body', section: 'Methods' },
  ]);
  expect(await workspaceIndex.search('Ziegel', ['note'])).toMatchObject([
    { zone: 'note', notePath: 'notes/reading.md' },
  ]);
  expect(await workspaceIndex.search('Ziegel', ['reference'])).toEqual([]);
});

test('note image import rejects invalid PNGs and symlink escapes', async () => {
  const { workspaces } = await setup();
  const { path } = await workspaces.createNote('notes/figures.md', '# Figures');
  const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMl8AAAAASUVORK5CYII=';
  const png = Buffer.from(pngBase64, 'base64');
  const save = () => workspaces.importNoteImage(path, 'Fig. 2.png', png);
  await expect(
    workspaces.importNoteImage(path, 'invalid.png', Buffer.from('bad')),
  ).rejects.toThrow();
  await expect(
    workspaces.importNoteImage('notes/absent.md', 'test.png', png),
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
  expect(await workspaces.readNote(path)).toBe('# Figures');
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
  const workspaces = new WorkspaceManager({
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
  await workspaces.createWorkspace(root, 'Research');
  const result = await workspaces.importAttachmentFromPath(pdf);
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
    const workspaces = new WorkspaceManager({
      nosco: new PartCoverNosco(),
      registryDir: join(dir, 'registry'),
      fetchImpl: Object.assign(() => pending.promise, {
        preconnect: fetch.preconnect,
      }),
      onSourceUpgraded: upgraded.resolve,
    });
    await workspaces.createWorkspace(root, 'Research');
    const otherPdf = join(dir, 'Other.pdf');
    await writeFile(otherPdf, '%PDF-1.7\n% Other paper\n');
    const other = await workspaces.addSource({
      title: 'Existing citation',
      localFilePath: otherPdf,
    });
    await workspaces.updateSource(other.id, { citekey: 'mcadam2018political' });

    const result = await workspaces.importAttachmentFromPath(pdf);
    if (result.status !== 'imported') throw new Error('Expected local import.');
    const { id, citekey, attachments } = result.source;
    expect(citekey).toBe(provisionalKey);
    // Cite the provisional key while the metadata request is still in flight.
    const note = await workspaces.createNote(
      'notes/chapter.md',
      `See [@${citekey}, p. 1; @mcadam2018political].`,
    );
    const typst = await workspaces.createTypstFile(
      'typst/chapter.typ',
      `@${citekey} and #cite(<${citekey}>)`,
    );
    for (const owner of [result.source, other]) {
      await workspaces.addHighlight(owner.id, {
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
    if (edit) await workspaces.updateSource(id, edit);
    // Observe only the background commit, excluding any manual key change.
    const updates: WorkspaceChangeEvent[] = [];
    const unsubscribe = workspaces.addListener({
      onWorkspaceChange: (event) => updates.push(event),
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
    expect(await workspaces.readNote(note.path)).toBe(markdown);
    expect(await workspaces.readTypstFile(typst.path)).toBe(typstText);
    const owner = (
      await workspaces.getActiveWorkspace()
    )?.workspace.sources.find((source) => source.id === other.id);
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
    const bibliography = await workspaces.deriveBibliography();
    expect(bibliography).toContain(`{${expectedKey},`);
    if (expectedKey !== citekey)
      expect(bibliography).not.toContain(`{${citekey},`);
  },
);

test('returns a cache miss immediately, deduplicates PDFs, and limits fulltext jobs', async () => {
  const workspaces = new WorkspaceManager({
    registryDir: join(dir, 'registry'),
  });
  await workspaces.createWorkspace(root, 'Research');
  const paths = [pdf, join(dir, 'Second.pdf'), join(dir, 'Third.pdf')];
  await writeFile(paths[1], '%PDF-1.6\n');
  await writeFile(paths[2], '%PDF-1.5\n');
  const sources = await Promise.all(
    [...paths, pdf].map((localFilePath, index) =>
      workspaces.addSource({ title: `Paper ${index}`, localFilePath }),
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
  const workspaceIndex = new WorkspaceIndexService(
    workspaces,
    new GatedNosco(),
  );
  expect(await workspaceIndex.getIndex(sources[0].id)).toBeNull();
  const indexing = workspaceIndex.indexWorkspaceInBackground();
  await firstStarted.promise;
  release.resolve();
  await indexing;
  expect(calls).toBe(3);
  expect(maxRunning).toBe(1);
  expect(await workspaceIndex.getIndex(sources[0].id)).toEqual(
    await workspaceIndex.getIndex(sources[3].id),
  );
  expect(await workspaceIndex.getIndex(sources[0].id)).toMatchObject({
    engine: 'nosco',
  });
  expect(await readFile(join(root, '.ziegel/cache/.gitignore'), 'utf8')).toBe(
    '*\n',
  );
});

test('upgrades a cached failure when Nosco becomes available', async () => {
  const workspaces = new WorkspaceManager({
    registryDir: join(dir, 'registry'),
  });
  await workspaces.createWorkspace(root, 'Research');
  const source = await workspaces.addSource({
    title: 'Paper',
    localFilePath: pdf,
  });
  const withoutNosco = new WorkspaceIndexService(
    workspaces,
    new NoscoService({ binary: join(dir, 'missing-nosco'), env: {} }),
  );
  expect(await withoutNosco.indexSource(source.id)).toMatchObject({
    engine: 'unavailable',
    extractionStatus: 'failed',
    failureCategory: 'binary-missing',
  });

  const withNosco = new WorkspaceIndexService(workspaces, new TestNosco());
  await withNosco.indexWorkspaceInBackground();
  expect(await withNosco.getIndex(source.id)).toMatchObject({
    engine: 'nosco',
    document,
  });
});

test('reuses disk-parsed PDFs and citation graphs, then updates search incrementally', async () => {
  const workspaces = new WorkspaceManager({
    registryDir: join(dir, 'registry'),
  });
  const workspace = await workspaces.createWorkspace(root, 'Research');
  const source = await workspaces.addSource({
    title: 'Paper',
    localFilePath: pdf,
  });
  const cache = join(
    root,
    '.ziegel/cache',
    `${source.attachments[0]?.sha256}.json`,
  );
  const writer = new WorkspaceIndexService(workspaces, new TestNosco());
  await writer.reindex(source.id);
  const workspaceIndex = new WorkspaceIndexService(workspaces, new TestNosco());
  const index = await workspaceIndex.getIndex(source.id);
  expect(index?.document).toEqual(document);
  await rm(cache);
  expect(await workspaceIndex.getIndex(source.id)).toBe(index);
  const graph = await workspaceIndex.getCitationGraph();
  expect(await workspaceIndex.getCitationGraph()).toBe(graph);
  await workspaces.createNote('notes/background.md', '# Notes\nPaleobotany');
  expect(await workspaceIndex.getCitationGraph()).toBe(graph);
  expect(await workspaceIndex.search('Paleobotany', ['note'])).toHaveLength(1);
  expect(await workspaceIndex.search('Ziegel', ['body'])).toHaveLength(1);

  // Removing the backing files outside Ziegel makes a full rebuild observable.
  await rm(join(root, 'notes/background.md'));
  const reference = await workspaces.addSource({
    title: 'Earlier research',
    doi: '10.1234/reference',
  });
  const updatedGraph = await workspaceIndex.getCitationGraph();
  expect(updatedGraph).not.toBe(graph);
  expect(updatedGraph.referencesBySource[source.id]).toMatchObject([
    { matchedSourceId: reference.id },
  ]);
  const reading = await workspaces.createNote(
    'notes/reading.md',
    '# Fieldwork\nDendrochronology',
  );
  expect(
    await workspaceIndex.search('Dendrochronology', ['note']),
  ).toHaveLength(1);
  expect(await workspaceIndex.search('Paleobotany', ['note'])).toHaveLength(1);
  const highlight = await workspaces.addHighlight(source.id, {
    attachmentSha256: source.attachments[0]?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 1,
      rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
    },
    text: 'Evergreen',
    color: 'amber',
  });
  expect(await workspaceIndex.search('Evergreen', ['highlight'])).toHaveLength(
    1,
  );
  await workspaces.updateHighlight(source.id, highlight.id, {
    text: 'Deciduous',
  });
  expect(await workspaceIndex.search('Evergreen', ['highlight'])).toEqual([]);
  expect(await workspaceIndex.search('Deciduous', ['highlight'])).toHaveLength(
    1,
  );
  expect(await workspaceIndex.getCitationGraph()).toBe(updatedGraph);
  await workspaces.renameNote(reading.path, 'notes/fieldwork.md');
  expect(
    await workspaceIndex.search('Dendrochronology', ['note']),
  ).toMatchObject([{ notePath: 'notes/fieldwork.md' }]);
  await workspaces.deleteNote('notes/fieldwork.md');
  expect(await workspaceIndex.search('Dendrochronology', ['note'])).toEqual([]);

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
  const latest = await workspaces.addSource({
    title: 'Second paper',
    localFilePath: latestPdf,
  });
  const live = new WorkspaceIndexService(workspaces, new UpdatedNosco());
  expect(await live.search('Photosynthesis', ['body'])).toEqual([]);
  const beforeParse = await live.getCitationGraph();
  await live.reindex(latest.id);
  expect(await live.search('Photosynthesis', ['body'])).toMatchObject([
    { sourceId: latest.id },
  ]);
  expect(await live.getCitationGraph()).not.toBe(beforeParse);
  await workspaces.closeWorkspace();
  expect(await live.search('Photosynthesis')).toEqual([]);
  expect(await live.getIndex(latest.id)).toBeNull();
  await workspaces.openRecent(workspace.workspace.meta.id);
  expect(await live.search('Photosynthesis', ['body'])).toHaveLength(1);
  expect(await workspaceIndex.search('Paleobotany', ['note'])).toEqual([]);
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
  const workspaces = new WorkspaceManager({
    registryDir,
    getWorkspacesDir: () => join(dir, 'managed'),
    onPdfAttached: (workspaceId, sourceId) => {
      attachedIds.push(sourceId);
      attached.push(workspaceIndex.indexSource(sourceId, { workspaceId }));
    },
  });
  const workspaceIndex = new WorkspaceIndexService(
    workspaces,
    new CountingNosco(),
  );
  const origin = await workspaces.createManagedWorkspace('Origin');
  const original = await workspaces.addSource({
    title: 'A red ziegel',
    doi: '10.1234/origin',
    localFilePath: pdf,
    tags: ['tree'],
  });
  const edited = await workspaces.updateSource(original.id, {
    title: 'A revised red ziegel',
    authors: [{ kind: 'person', last: 'Example' }],
    year: '2026',
  });
  const plain = await workspaces.addSource({ title: 'Paper without a PDF' });
  const highlight = await workspaces.addHighlight(original.id, {
    attachmentSha256: original.attachments[0]?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 2,
      rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
    },
    text: 'Quoted observation',
    color: 'amber',
  });
  await workspaces.createNote('notes/reading.md', `![[hl:${highlight.id}]]`);
  await Promise.all(attached);
  expect(parses).toBe(1);

  const destination = await workspaces.createWorkspace(root, 'Destination');
  const collection = await workspaces.addCollection({ name: 'Copied' });
  const collision = await workspaces.addSource({
    title: 'Unrelated source',
  });
  const generated = generateCitekey(edited);
  await workspaces.updateSource(collision.id, { citekey: generated });
  const occupiedPdf = `sources/${generated}a.pdf`;
  const occupiedNote = `notes/${generated}a.md`;
  await writeFile(join(root, occupiedPdf), 'existing PDF');
  await workspaces.createNote(occupiedNote, '# Existing note');
  await rm(join(registryDir, 'recent-workspaces.json'));
  expect(await workspaceIndex.search('Ziegel')).toEqual([]);

  const input = {
    fromWorkspaceId: origin.workspace.meta.id,
    sourceIds: [original.id, original.id, plain.id],
    targetCollectionId: collection.id,
  };
  const result = await workspaces.copySourcesFromWorkspace(input);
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
  expect(await workspaces.readNote(occupiedNote)).toBe('# Existing note');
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
  expect(await workspaceIndex.search('Ziegel', ['body'])).toMatchObject([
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
  expect(await workspaces.listNotes()).toHaveLength(1);

  const duplicating = { ...input, sourceIds: [original.id] };
  expect(await workspaces.copySourcesFromWorkspace(duplicating)).toEqual({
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
  const graph = await workspaceIndex.getCitationGraph();
  const existingFiles = await readdir(join(root, 'sources'));
  await expect(
    workspaces.copySourcesFromWorkspace({
      ...duplicating,
      forceDuplicate: true,
      sourceIds: [original.id, 'missing'],
    }),
  ).rejects.toThrow('Source not found');
  expect(await readdir(join(root, 'sources'))).toEqual(existingFiles);
  expect(await workspaceIndex.getCitationGraph()).toBe(graph);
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
    await workspaces.copySourcesFromWorkspace({
      ...duplicating,
      forceDuplicate: true,
      includeHighlights: false,
    })
  ).copied[0];
  expect(await workspaceIndex.getCitationGraph()).not.toBe(graph);
  expect(await workspaceIndex.search('Ziegel', ['body'])).toEqual([]);
  expect(await workspaceIndex.search('Xylem', ['body'])).toMatchObject([
    { sourceId: source.id },
    { sourceId: withoutHighlights.id },
  ]);
  expect(withoutHighlights.citekey).not.toBe(source.citekey);
  expect(withoutHighlights.highlights).toEqual([]);
  expect(await workspaces.listNotes()).toHaveLength(1);
  expect(attachedIds).toEqual([original.id]);
  expect(
    await workspaces.listWorkspaceSources(destination.workspace.meta.id),
  ).toHaveLength(4);
  await expect(
    workspaces.copySourcesFromWorkspace({
      ...input,
      targetCollectionId: 'missing',
    }),
  ).rejects.toThrow('Collection not found');
  await expect(
    workspaces.copySourcesFromWorkspace({
      ...input,
      fromWorkspaceId: destination.workspace.meta.id,
    }),
  ).rejects.toThrow('Choose a different source workspace.');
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
  const workspaces = new WorkspaceManager({
    registryDir: join(dir, 'registry'),
    onPdfAttached: (workspaceId, sourceId) => {
      if (indexCopies)
        attached.push(workspaceIndex.indexSource(sourceId, { workspaceId }));
    },
  });
  const workspaceIndex = new WorkspaceIndexService(
    workspaces,
    new CountingNosco(),
  );
  const origin = await workspaces.createWorkspace(
    join(dir, 'origin'),
    'Origin',
  );
  const source = await workspaces.addSource({
    title: 'Unindexed paper',
    localFilePath: pdf,
  });
  await workspaces.createWorkspace(root, 'Destination');
  indexCopies = true;
  const {
    copied: [copy],
  } = await workspaces.copySourcesFromWorkspace({
    fromWorkspaceId: origin.workspace.meta.id,
    sourceIds: [source.id],
  });
  expect(attached).toHaveLength(1);
  await Promise.all(attached);
  expect(parses).toBe(1);
  expect(await workspaceIndex.getIndex(copy.id)).toMatchObject({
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
  const manager = new WorkspaceManager({
    nosco: new DirectPdfNosco(),
    registryDir: join(dir, 'registry'),
    fetchImpl: Object.assign(async () => new Response(null, { status: 404 }), {
      preconnect: fetch.preconnect,
    }),
  });
  await manager.createWorkspace(root, 'Research');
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
    const workspaces = new WorkspaceManager({
      registryDir: join(dir, 'registry'),
    });
    await workspaces.createWorkspace(root, 'Research');
    const source = await workspaces.addSource({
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
    const workspaceIndex = new WorkspaceIndexService(
      workspaces,
      new InspectOnly(),
    );
    expect(await workspaceIndex.indexSource(source.id)).toMatchObject({
      version: 2,
      engine: 'inspect',
      extractionStatus: status,
      failureCategory: category,
      pageLabels: ['ii'],
    });
    expect(
      (await workspaces.getActiveWorkspace())?.workspace.sources[0]
        .attachments[0]?.pageLabels,
    ).toEqual(['ii']);
  },
);

test('supplemental PDFs have independent search hits and leave the citation graph on the primary', async () => {
  const { workspaces, workspaceIndex, nosco } = await setup();
  const source = await workspaces.addSource({
    title: 'Paper',
    localFilePath: pdf,
  });
  await Promise.all(attached);
  expect(await workspaceIndex.search('Ziegel', ['body'])).toHaveLength(1);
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
  const result = await workspaces.attachFile(source.id, file);
  await Promise.all(attached);
  const extra = result.attachments[1];
  if (!extra) throw new Error('Missing supplement');
  expect(await workspaceIndex.search('Photosynthesis', ['body'])).toMatchObject(
    [
      {
        sourceId: source.id,
        attachmentSha256: extra.sha256,
        title: 'Paper · extra.pdf',
      },
    ],
  );
  expect((await workspaceIndex.getIndex(source.id, extra.sha256))?.sha256).toBe(
    extra.sha256,
  );
  expect(await workspaceIndex.search('Ziegel', ['body'])).toHaveLength(1);
  expect(
    (await workspaceIndex.getCitationGraph()).referencesBySource[source.id],
  ).toHaveLength(1);
  await workspaces.detachAttachment(source.id, extra.sha256);
  expect(await workspaceIndex.search('Photosynthesis', ['body'])).toEqual([]);
});

test('buildSearch reconciles concurrent note create, edit, move, and delete mutations', async () => {
  const { workspaces, workspaceIndex } = await setup();
  await workspaces.createNote('notes/keep.md', '# Keep\nInitial alpha');
  await workspaces.createNote('notes/edit-me.md', '# Edit\nOld beta');
  await workspaces.createNote(
    'notes/delete-me.md',
    '# Delete\nVanishing gamma',
  );
  await workspaces.createNote('notes/move-me.md', '# Move\nRelocating delta');

  // Pause buildSearch() right after it snapshots the initial workspace state.
  const originalGetActiveWorkspace =
    workspaces.getActiveWorkspace.bind(workspaces);
  const snapshotTaken = Promise.withResolvers<void>();
  const resumeBuild = Promise.withResolvers<void>();
  let intercepted = false;
  workspaces.getActiveWorkspace = async () => {
    const snapshot = await originalGetActiveWorkspace();
    if (!intercepted) {
      intercepted = true;
      snapshotTaken.resolve();
      await resumeBuild.promise;
    }
    return snapshot;
  };

  const pendingSearch = workspaceIndex.search('alpha', ['note']);
  await snapshotTaken.promise;

  // Mutate notes while buildSearch() is in flight with active.search === null.
  await workspaces.createNote('notes/created.md', '# Created\nFresh epsilon');
  await workspaces.writeNote('notes/edit-me.md', '# Edit\nUpdated zeta');
  await workspaces.deleteNote('notes/delete-me.md');
  await workspaces.renameNote('notes/move-me.md', 'notes/moved.md');

  resumeBuild.resolve();
  expect(await pendingSearch).toMatchObject([
    { zone: 'note', notePath: 'notes/keep.md' },
  ]);

  expect(await workspaceIndex.search('epsilon', ['note'])).toMatchObject([
    { zone: 'note', notePath: 'notes/created.md' },
  ]);
  expect(await workspaceIndex.search('zeta', ['note'])).toMatchObject([
    { zone: 'note', notePath: 'notes/edit-me.md' },
  ]);
  expect(await workspaceIndex.search('beta', ['note'])).toEqual([]);
  expect(await workspaceIndex.search('gamma', ['note'])).toEqual([]);
  expect(await workspaceIndex.search('delta', ['note'])).toMatchObject([
    { zone: 'note', notePath: 'notes/moved.md' },
  ]);
});

test('buildSearch reconciles newly added and updated PDFs from disk cache after LRU eviction', async () => {
  const { workspaces, nosco } = await setup();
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
    const source = await workspaces.addSource({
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

  // Use a fresh WorkspaceIndexService so active.search is null and active.pdfs LRU is empty.
  const freshIndex = new WorkspaceIndexService(workspaces, nosco);
  const originalGetActiveWorkspace =
    workspaces.getActiveWorkspace.bind(workspaces);
  const snapshotTaken = Promise.withResolvers<void>();
  const resumeBuild = Promise.withResolvers<void>();
  let intercepted = false;
  workspaces.getActiveWorkspace = async () => {
    const snapshot = await originalGetActiveWorkspace();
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
  const added = await workspaces.addSource({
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
