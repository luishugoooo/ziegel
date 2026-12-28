import { createHash } from 'node:crypto';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateRawSync } from 'node:zlib';
import {
  sourceDataPath,
  workspaceFile,
  workspaceFileData,
} from '../main/workspace/workspace-store';
import type { ScenarioSeed } from './fixtures';
import { SAMPLE_PDF_PRIMARY } from './sample-pdf';

type ZipEntry = [string, string | Buffer];

function makeZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of entries) {
    const path = Buffer.from(name);
    const contents = Buffer.from(value);
    const method = name === 'mimetype' ? 0 : 8;
    const compressed = method === 0 ? contents : deflateRawSync(contents);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(contents), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(path.length, 26);
    locals.push(local, path, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    directory.push(central, path);
    offset += local.length + path.length + compressed.length;
  }
  const catalog = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(catalog.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, catalog, end]);
}

const sampleChapters = [
  {
    title: 'Reading with Field Notes',
    paragraphs: [
      [
        'A reading note begins with a question. ',
        'What does the author notice?',
        ' Return to that question when deciding which passages to keep.',
      ],
      [
        'Follow a thread across chapters, and leave enough context to recognize it later.',
      ],
    ],
  },
  {
    title: 'Returning to a Passage',
    paragraphs: [
      [
        'A useful annotation records where your interpretation changed. ',
        'What does the author notice?',
        ' Compare this passage with the opening chapter.',
      ],
    ],
  },
];

const sampleSnapshot = {
  title: 'Writing in the Margins',
  paragraphs: [
    [
      'A marginal note connects a passage to a question. ',
      'Name the connection',
      ' while the details are fresh.',
    ],
    [
      'When you revisit the passage, read it next to the note and see whether the two still belong together.',
    ],
    [
      'Long-form web essays often bury their core claim several screens below the introduction. Archiving a clean reader view removes visual clutter and keeps typography consistent across paper, sepia, and night themes.',
    ],
    [
      'Good annotation tools stay out of the way while you drag across a sentence, then appear right where your selection ends so you can highlight, comment, copy, or grab a citation without losing your place on the page.',
    ],
  ],
};

function sampleEpub() {
  const chapters = sampleChapters.map(({ title, paragraphs }, index) => ({
    id: `chapter${index + 1}`,
    title,
    paragraphs,
  }));
  return makeZip([
    ['mimetype', 'application/epub+zip'],
    [
      'META-INF/container.xml',
      '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ],
    [
      'book.opf',
      `<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Reading with Field Notes</dc:title></metadata>
      <manifest>${chapters.map(({ id }) => `<item id="${id}" href="${id}.xhtml" media-type="application/xhtml+xml"/>`).join('')}</manifest>
      <spine>${chapters.map(({ id }) => `<itemref idref="${id}"/>`).join('')}</spine>
    </package>`,
    ],
    ...chapters.map(
      ({ id, title, paragraphs }): ZipEntry => [
        `${id}.xhtml`,
        `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title></head><body><h1>${title}</h1>
      ${paragraphs.map((text) => `<p>${text.join('')}</p>`).join('')}</body></html>`,
      ],
    ),
  ]);
}

function sampleHtml() {
  return `<!doctype html><html><head><title>${sampleSnapshot.title}</title></head>
    <body><article><h1>${sampleSnapshot.title}</h1>
      ${sampleSnapshot.paragraphs.map((text) => `<p>${text.join('')}</p>`).join('')}
    </article></body></html>`;
}

async function write(path: string, value: string | Uint8Array, date?: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value);
  if (date) await utimes(path, new Date(date), new Date(date));
}

async function seedZotero(dataDir: string) {
  // Keep the PDF valid and give it a distinct hash from the workspace fixture.
  await write(
    join(dataDir, 'storage/LAYOUT01/reader.pdf'),
    Buffer.concat([SAMPLE_PDF_PRIMARY, Buffer.from('\n')]),
  );
  const db = new DatabaseSync(join(dataDir, 'zotero.sqlite'));
  try {
    db.exec(`
    CREATE TABLE libraries (libraryID INTEGER PRIMARY KEY, type TEXT NOT NULL);
    CREATE TABLE groups (groupID INTEGER PRIMARY KEY, libraryID INTEGER NOT NULL, name TEXT NOT NULL);
    CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT NOT NULL);
    CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT NOT NULL);
    CREATE TABLE items (
      itemID INTEGER PRIMARY KEY,
      itemTypeID INTEGER NOT NULL,
      dateAdded TEXT,
      dateModified TEXT,
      libraryID INTEGER NOT NULL,
      key TEXT NOT NULL
    );
    CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
    CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
    CREATE TABLE itemData (itemID INTEGER NOT NULL, fieldID INTEGER NOT NULL, valueID INTEGER NOT NULL);
    CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT NOT NULL);
    CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER DEFAULT 0);
    CREATE TABLE itemCreators (itemID INTEGER NOT NULL, creatorID INTEGER NOT NULL, creatorTypeID INTEGER NOT NULL, orderIndex INTEGER NOT NULL);
    CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE itemTags (itemID INTEGER NOT NULL, tagID INTEGER NOT NULL, type INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE collections (
      collectionID INTEGER PRIMARY KEY,
      collectionName TEXT NOT NULL,
      parentCollectionID INTEGER,
      libraryID INTEGER NOT NULL,
      key TEXT NOT NULL
    );
    CREATE TABLE deletedCollections (collectionID INTEGER PRIMARY KEY);
    CREATE TABLE collectionItems (collectionID INTEGER NOT NULL, itemID INTEGER NOT NULL);
    CREATE TABLE itemAttachments (
      itemID INTEGER PRIMARY KEY,
      parentItemID INTEGER,
      linkMode INTEGER NOT NULL,
      contentType TEXT,
      path TEXT
    );
    CREATE TABLE itemAnnotations (
      itemID INTEGER PRIMARY KEY,
      parentItemID INTEGER NOT NULL,
      type INTEGER NOT NULL,
      authorName TEXT,
      text TEXT,
      comment TEXT,
      color TEXT,
      pageLabel TEXT,
      sortIndex TEXT,
      position TEXT
    );
    CREATE TABLE itemNotes (
      itemID INTEGER PRIMARY KEY,
      parentItemID INTEGER,
      note TEXT,
      title TEXT
    );


    INSERT INTO libraries VALUES (1, 'user'), (2, 'group');
    INSERT INTO groups VALUES (10, 2, 'Lab Shared');
    INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment');
    INSERT INTO fields VALUES (1, 'title'), (2, 'date');
    INSERT INTO collections VALUES
      (10, 'Machine Learning', NULL, 1, 'COL00010'),
      (11, 'Transformers', 10, 1, 'COL00011'),
      (20, 'Benchmarks', NULL, 2, 'COL00020');
    INSERT INTO items VALUES
      (100, 1, '2025-01-15', '2025-01-15', 1, 'STUDY001'),
      (101, 2, '2025-01-15', '2025-01-15', 1, 'LAYOUT01'),
      (200, 1, '2026-03-19', '2026-03-19', 2, 'STUDY002');
    INSERT INTO itemDataValues VALUES
      (1, 'Reading Layout Benchmark'), (2, '2025'), (3, 'A Series of Reading Experiments');
    INSERT INTO itemData VALUES (100, 1, 1), (100, 2, 2), (200, 1, 3);
    INSERT INTO collectionItems VALUES (11, 100), (20, 200);
    INSERT INTO itemAttachments VALUES (101, 100, 0, 'application/pdf', 'storage:reader.pdf');
    `);
  } finally {
    db.close();
  }
}

export async function seedWorkspace(root: string, seed: ScenarioSeed) {
  const workspacesDir = join(root, 'workspaces');
  const registryDir = join(root, 'settings');
  const samples = join(root, 'samples');
  const zoteroDir = join(root, 'Zotero');
  await Promise.all(
    Object.values(seed.workspaces).map(async (fixture) => {
      fixture.path = join(workspacesDir, basename(fixture.path));
      for (const dir of [
        'notes',
        'sources',
        'typst',
        '.ziegel/sources',
        ...fixture.typstFolders,
      ]) {
        await mkdir(join(fixture.path, dir), { recursive: true });
      }
      await write(
        join(fixture.path, workspaceFile),
        JSON.stringify(workspaceFileData(fixture.workspace)),
      );
      await Promise.all(
        fixture.workspace.sources.map(async (source) => {
          const primary = source.attachments[0];
          if (primary) {
            const { kind, path } = primary;
            const contents =
              kind === 'epub'
                ? sampleEpub()
                : kind === 'snapshot'
                  ? sampleHtml()
                  : fixture.pdfs[source.id];
            if (!contents) throw new Error(`Missing fixture for ${source.id}`);
            const sha256 = createHash('sha256').update(contents).digest('hex');
            Object.assign(primary, { sha256 });
            for (const highlight of source.highlights) {
              if (highlight.attachmentSha256)
                highlight.attachmentSha256 = sha256;
            }
            await write(join(fixture.path, path), contents);
            const index = fixture.semanticIndices[source.id];
            if (index) {
              index.sha256 = sha256;
              await write(
                join(fixture.path, '.ziegel/cache', `${sha256}.json`),
                JSON.stringify(index),
              );
            }
          }
          await write(
            join(fixture.path, sourceDataPath(source.id)),
            JSON.stringify(source),
          );
        }),
      );
      for (const [path, content] of Object.entries(fixture.noteContents))
        await write(
          join(fixture.path, path),
          content,
          fixture.updatedAtByNote[path],
        );
      for (const [path, content] of Object.entries(fixture.typstContents))
        await write(
          join(fixture.path, path),
          content,
          fixture.updatedAtByTypst[path],
        );
      for (const [path, content] of Object.entries(fixture.typstAssets))
        await write(join(fixture.path, path), content);
    }),
  );
  await write(
    join(registryDir, 'recent-workspaces.json'),
    JSON.stringify(
      seed.recentWorkspaces.map((entry) => ({
        ...entry,
        path: seed.workspaces[entry.id].path,
      })),
    ),
  );
  await Promise.all([
    seedZotero(zoteroDir),
    write(join(samples, 'report.pdf'), SAMPLE_PDF_PRIMARY),
    write(join(samples, 'intro.typ'), '= Imported introduction'),
    write(
      join(samples, 'paper.bib'),
      '@article{fixture, title={A Seeded Reference}, author={Rivera, Alex}, year={2026}}',
    ),
    mkdir(join(root, 'custom-workspace'), { recursive: true }),
    mkdir(join(root, 'managed-workspaces'), { recursive: true }),
  ]);
  return { workspacesDir, registryDir, samples, zoteroDir };
}
