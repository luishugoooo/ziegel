import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateAndSanitizeSnapshotBytes } from '../src/main/publications/publication-service';
import {
  anchorTextQuote,
  convertZoteroAnnotations,
} from '../src/main/zotero/annotation-anchoring';
import {
  discoverZoteroInstallations,
  parsePrefsJs,
  parseProfilesIni,
  resolveZoteroDir,
} from '../src/main/zotero/zotero-discovery';
import {
  inspectZoteroLibrary,
  readZoteroSelection,
} from '../src/main/zotero/zotero-reader';

const minimalTwoPagePdf = Buffer.from(
  '%PDF-1.4\n' +
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n' +
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>\nendobj\n' +
    '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>\nendobj\n' +
    'xref\n0 5\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000121 00000 n \n0000000196 00000 n \n' +
    'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n271\n%%EOF\n',
  'ascii',
);

function createSyntheticZoteroDb(
  sqlitePath: string,
  options?: { useWal?: boolean },
) {
  const db = new DatabaseSync(sqlitePath);
  if (options?.useWal) db.exec('PRAGMA journal_mode = WAL;');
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

    INSERT INTO libraries VALUES (1, 'user'), (2, 'group'), (3, 'feed');
    INSERT INTO groups VALUES (10, 2, 'Lab Reading Group');

    INSERT INTO itemTypes VALUES
      (1, 'journalArticle'),
      (2, 'webpage'),
      (3, 'attachment'),
      (4, 'note'),
      (5, 'annotation');

    INSERT INTO fields VALUES
      (1, 'title'),
      (2, 'date'),
      (3, 'publicationTitle'),
      (4, 'DOI'),
      (5, 'extra'),
      (6, 'url');

    INSERT INTO creatorTypes VALUES (1, 'author'), (2, 'editor'), (3, 'interviewer');
    INSERT INTO creators VALUES (1, 'Ashish', 'Vaswani', 0), (2, '', 'W3C', 1), (3, 'Noise', 'Interviewer', 0);

    -- Collections: nested in Personal Library + one in Group Library + one deleted
    INSERT INTO collections VALUES
      (10, 'ML Papers', NULL, 1, 'COL00010'),
      (11, 'Transformers', 10, 1, 'COL00011'),
      (12, 'Deleted Folder', NULL, 1, 'COL00012'),
      (20, 'Weekly Picks', NULL, 2, 'COL00020');
    INSERT INTO deletedCollections VALUES (12);

    -- Items:
    -- 100: Journal article in Transformers with managed PDF + cross-page highlight + ink + child note + embedded attachment note + manual/auto tags
    -- 101: Webpage unfiled in My Library with missing PDF + available HTML snapshot (snapshot must win!) + snapshot highlight
    -- 102: Deleted article (must be skipped)
    -- 103: Group library article with ZotFile linked PDF
    -- 104: Article with symlink-escape managed PDF (must be rejected as missing!)
    -- 200..204: Attachments
    -- 300..302: Annotations
    -- 400..401: Notes (child + standalone)
    INSERT INTO items VALUES
      (100, 1, '2024-02-01 10:00:00', '2024-02-02 10:00:00', 1, 'ITEM0100'),
      (101, 2, '2024-03-01 12:00:00', '2024-03-01 12:00:00', 1, 'ITEM0101'),
      (102, 1, '2024-01-01 00:00:00', '2024-01-01 00:00:00', 1, 'ITEM0102'),
      (103, 1, '2024-04-01 09:00:00', '2024-04-01 09:00:00', 2, 'ITEM0103'),
      (104, 1, '2024-05-01 09:00:00', '2024-05-01 09:00:00', 1, 'ITEM0104'),
      (200, 3, '2024-02-01 10:00:00', '2024-02-01 10:00:00', 1, 'ATT00200'),
      (201, 3, '2024-03-01 12:00:00', '2024-03-01 12:00:00', 1, 'ATT00201'),
      (202, 3, '2024-04-01 09:00:00', '2024-04-01 09:00:00', 2, 'ATT00202'),
      (203, 3, '2024-05-01 09:00:00', '2024-05-01 09:00:00', 1, 'ATT00203'),
      (204, 3, '2024-03-01 12:00:00', '2024-03-01 12:00:00', 1, 'ATT00204'),
      (300, 5, '2024-02-03 10:00:00', '2024-02-03 10:00:00', 1, 'ANN00300'),
      (301, 5, '2024-02-03 11:00:00', '2024-02-03 11:00:00', 1, 'ANN00301'),
      (302, 5, '2024-03-02 10:00:00', '2024-03-02 10:00:00', 1, 'ANN00302'),
      (400, 4, '2024-02-04 10:00:00', '2024-02-04 10:00:00', 1, 'NOT00400'),
      (401, 4, '2024-02-05 10:00:00', '2024-02-05 10:00:00', 1, 'NOT00401');

    INSERT INTO deletedItems VALUES (102);

    INSERT INTO itemDataValues VALUES
      (1, 'Attention Is All You Need'),
      (2, '2017-06-12'),
      (3, 'NeurIPS'),
      (4, '10.48550/arXiv.1706.03762'),
      (5, 'arXiv: 1706.03762\nPMID: 11223344'),
      (6, 'Web Architecture Notes'),
      (7, 'https://example.org/arch'),
      (8, 'Deleted Paper'),
      (9, 'Linked PDF Paper'),
      (10, 'Symlink Escape Paper');

    INSERT INTO itemData VALUES
      (100, 1, 1), (100, 2, 2), (100, 3, 3), (100, 4, 4), (100, 5, 5),
      (101, 1, 6), (101, 6, 7),
      (102, 1, 8),
      (103, 1, 9),
      (104, 1, 10);

    INSERT INTO itemCreators VALUES
      (100, 1, 1, 0),
      (101, 2, 1, 0),
      (103, 3, 3, 0);

    INSERT INTO tags VALUES (1, 'core-reading'), (2, 'noisy-auto-tag');
    INSERT INTO itemTags VALUES (100, 1, 0), (100, 2, 1);

    INSERT INTO collectionItems VALUES
      (11, 100),
      (12, 100),
      (20, 103),
      (10, 401);

    INSERT INTO itemAttachments VALUES
      (200, 100, 0, 'application/pdf', 'storage:attention.pdf'),
      (201, 101, 1, 'text/html', 'storage:snapshot.html'),
      (204, 101, 0, 'application/pdf', 'storage:missing-cloud.pdf'),
      (202, 103, 2, 'application/pdf', 'attachments:linked/group-paper.pdf'),
      (203, 104, 0, 'application/pdf', 'storage:escape.pdf');

    INSERT INTO itemAnnotations VALUES
      (300, 200, 1, 'Alice', 'Attention is all you need.', 'Crucial claim', '#ffd400', '1', '00001|00001|00001',
       '{"pageIndex":0,"rects":[[60,600,300,700]],"nextPageRects":[[60,700,240,760]]}'),
      (301, 200, 4, 'Alice', '', '', '#ff6666', '1', '00001|00002|00001',
       '{"pageIndex":0,"paths":[[60,400,180,500]],"width":3}'),
      (302, 201, 1, 'Alice', 'important web insight', 'Good summary', '#5fb236', NULL, '00001|00001|00001',
       '{}');

    -- Note 200 has itemID=200 (the attachment!) with NULL parentItemID -> embedded attachment note,
    -- must route to parent item 100 rather than standaloneNotes!
    INSERT INTO itemNotes VALUES
      (400, 100, '<h1>Summary</h1><p>Self-attention replaces recurrence.</p>', 'Summary'),
      (200, NULL, '<p>Embedded attachment note.</p>', 'Attachment Note'),
      (401, NULL, '<h1>Reading Plan</h1><p>Start with transformers.</p>', 'Reading Plan');
  `);
  return db;
}

function createSyntheticBbtDb(sqlitePath: string) {
  const db = new DatabaseSync(sqlitePath);
  db.exec(`
    CREATE TABLE citationkey (libraryID INTEGER, itemKey TEXT, citationKey TEXT);
    INSERT INTO citationkey VALUES (1, 'ITEM0100', 'vaswani_bbt_2017');
  `);
  db.close();
}

describe('Zotero discovery, reader, and annotation anchoring', () => {
  test('parses profiles.ini, prefs.js, honors default profile precedence, and avoids unrelated baseAttachmentPath', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ziegel-zotero-disc-'));
    try {
      const home = join(root, 'home');
      const configDir = join(home, '.zotero/zotero');
      const nonDefaultProfile = join(configDir, 'aaa.other');
      const defaultProfile = join(configDir, 'bbb.default');
      const customDataDir = join(root, 'CustomZotero');
      const manualDataDir = join(root, 'ManualZotero');
      const wrongLinkedDir = join(root, 'WrongLinked');
      const defaultLinkedDir = join(root, 'DefaultLinked');
      await mkdir(nonDefaultProfile, { recursive: true });
      await mkdir(defaultProfile, { recursive: true });
      await mkdir(customDataDir, { recursive: true });
      await mkdir(manualDataDir, { recursive: true });
      await mkdir(wrongLinkedDir, { recursive: true });
      await mkdir(defaultLinkedDir, { recursive: true });

      const profilesIni = [
        '[Profile0]',
        'Name=other',
        'IsRelative=1',
        'Path=aaa.other',
        '',
        '[Profile1]',
        'Name=default',
        'IsRelative=1',
        'Path=bbb.default',
        'Default=1',
      ].join('\n');
      expect(parseProfilesIni(profilesIni, configDir, 'linux')).toEqual([
        { name: 'other', path: nonDefaultProfile, isDefault: false },
        { name: 'default', path: defaultProfile, isDefault: true },
      ]);

      await writeFile(join(configDir, 'profiles.ini'), profilesIni);
      await writeFile(
        join(nonDefaultProfile, 'prefs.js'),
        [
          'user_pref("extensions.zotero.useDataDir", true);',
          `user_pref("extensions.zotero.dataDir", ${JSON.stringify(customDataDir)});`,
          `user_pref("extensions.zotero.baseAttachmentPath", ${JSON.stringify(wrongLinkedDir)});`,
        ].join('\n'),
      );
      await writeFile(
        join(defaultProfile, 'prefs.js'),
        [
          'user_pref("extensions.zotero.useDataDir", true);',
          `user_pref("extensions.zotero.dataDir", ${JSON.stringify(customDataDir)});`,
          `user_pref("extensions.zotero.baseAttachmentPath", ${JSON.stringify(defaultLinkedDir)});`,
        ].join('\n'),
      );

      expect(
        parsePrefsJs(
          `user_pref("extensions.zotero.useDataDir", true);\nuser_pref("extensions.zotero.baseAttachmentPath", ${JSON.stringify(defaultLinkedDir)});`,
        ),
      ).toEqual({
        useDataDir: true,
        baseAttachmentPath: defaultLinkedDir,
      });

      const db1 = createSyntheticZoteroDb(join(customDataDir, 'zotero.sqlite'));
      db1.close();
      const db2 = createSyntheticZoteroDb(join(manualDataDir, 'zotero.sqlite'));
      db2.close();

      const installations = await discoverZoteroInstallations({
        platform: 'linux',
        homeDir: home,
      });
      expect(installations).toHaveLength(1);
      // Default profile's baseAttachmentPath wins even though non-default appeared first.
      expect(installations[0].baseAttachmentPath).toBe(defaultLinkedDir);
      expect(installations[0].profileName).toBe('default');

      // Manual selection of an unrelated Zotero dir must NOT inherit the default profile's baseAttachmentPath.
      const manual = await resolveZoteroDir(manualDataDir, {
        platform: 'linux',
        homeDir: home,
      });
      expect(manual.dataDir).toBe(manualDataDir);
      expect(manual.baseAttachmentPath).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('reads live WAL DB safely, blocks symlink escapes, ranks available attachments first, and preserves cross-page/fallback annotations', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ziegel-zotero-read-'));
    try {
      const dataDir = join(root, 'Zotero');
      const linkedDir = join(root, 'LinkedPdfs');
      const outsideSecret = join(root, 'outside.pdf');
      await mkdir(join(dataDir, 'storage/ATT00200'), { recursive: true });
      await mkdir(join(dataDir, 'storage/ATT00201'), { recursive: true });
      await mkdir(join(dataDir, 'storage/ATT00203'), { recursive: true });
      await mkdir(join(linkedDir, 'linked'), { recursive: true });

      const pdfPath = join(dataDir, 'storage/ATT00200/attention.pdf');
      const snapPath = join(dataDir, 'storage/ATT00201/snapshot.html');
      const linkedPdfPath = join(linkedDir, 'linked/group-paper.pdf');
      await writeFile(pdfPath, minimalTwoPagePdf);
      await writeFile(outsideSecret, minimalTwoPagePdf);
      await symlink(
        outsideSecret,
        join(dataDir, 'storage/ATT00203/escape.pdf'),
      );
      await writeFile(
        snapPath,
        '<!doctype html><html><body><article><p>This article shares an important web insight for readers.</p></article></body></html>',
      );
      await writeFile(linkedPdfPath, minimalTwoPagePdf);

      const liveDb = createSyntheticZoteroDb(join(dataDir, 'zotero.sqlite'), {
        useWal: true,
      });
      createSyntheticBbtDb(join(dataDir, 'better-bibtex.sqlite'));

      try {
        const installation = await resolveZoteroDir(dataDir, {
          baseAttachmentPath: linkedDir,
        });
        const inspection = await inspectZoteroLibrary(installation);
        expect(inspection.hasBetterBibtex).toBe(true);
        expect(inspection.libraries).toHaveLength(2);

        const personal = inspection.libraries[0];
        expect(personal.name).toBe('My Library');
        expect(personal.totalItems).toBe(3); // excludes deleted item 102
        expect(personal.pdfCount).toBe(1);
        expect(personal.snapshotCount).toBe(1); // available snapshot beats missing PDF on item 101!
        expect(personal.missingAttachmentCount).toBe(1); // item 104 symlink escape rejected as missing
        expect(personal.noteCount).toBe(2); // child note 400 + embedded attachment note 200
        expect(personal.standaloneNoteCount).toBe(1); // only 401!

        // Explicit empty libraryIds selects zero libraries
        const emptyRead = await readZoteroSelection(installation, {
          libraryIds: [],
        });
        expect(emptyRead.libraries).toEqual([]);

        // Selecting parent collection 10 recursively includes item 100 in child collection 11
        const parentSelection = await readZoteroSelection(installation, {
          libraryIds: [1],
          collectionIdsByLibrary: { 1: [10] },
          includeUnfiled: false,
        });
        expect(parentSelection.libraries[0].items.map((i) => i.key)).toEqual([
          'ITEM0100',
        ]);

        const read = await readZoteroSelection(installation, {
          includeAutomaticTags: false,
        });
        const personalRead = read.libraries[0];
        const attention = personalRead.items.find((i) => i.key === 'ITEM0100');
        expect(attention?.source.citekey).toBe('vaswani_bbt_2017');
        expect(attention?.source.tags).toEqual(['core-reading']);
        expect(attention?.notes).toHaveLength(2); // child note + embedded attachment note

        // Item 101 picks available HTML snapshot over missing cloud PDF
        const webpage = personalRead.items.find((i) => i.key === 'ITEM0101');
        expect(webpage?.attachment?.kind).toBe('snapshot');

        // Item 104's symlink escape is rejected
        const symlinkItem = personalRead.items.find(
          (i) => i.key === 'ITEM0104',
        );
        expect(symlinkItem?.attachment).toBeUndefined();
        expect(symlinkItem?.missingAttachment).toBe(true);

        // Group item 103 has only an `interviewer` creator -> must NOT become primary author
        const groupItem = read.libraries[1].items[0];
        expect(groupItem.source.authors).toEqual([]);
        expect(groupItem.attachment?.localPath).toBe(linkedPdfPath);

        // Convert PDF cross-page highlight (emits page 1 + page 2) + freehand ink
        const pdfSha = createHash('sha256')
          .update(minimalTwoPagePdf)
          .digest('hex');
        const convertedPdf = await convertZoteroAnnotations({
          sourceId: 'src-100',
          attachmentKind: 'pdf',
          attachmentPath: pdfPath,
          attachmentSha256: pdfSha,
          annotations: attention?.annotations ?? [],
          fallbackTimestamp: '2024-02-01T10:00:00.000Z',
        });
        expect(convertedPdf.highlights).toHaveLength(3); // page 1 + page 2 continuation + ink
        expect(
          convertedPdf.highlights[0].anchor.kind === 'pdf' &&
            convertedPdf.highlights[0].anchor.page,
        ).toBe(1);
        expect(
          convertedPdf.highlights[1].anchor.kind === 'pdf' &&
            convertedPdf.highlights[1].anchor.page,
        ).toBe(2);

        // Invalid BBT file must not abort inspection
        await writeFile(
          join(dataDir, 'better-bibtex.sqlite'),
          'not a sqlite db',
        );
        const resilientInspection = await inspectZoteroLibrary(installation);
        expect(resilientInspection.hasBetterBibtex).toBe(false);
        expect(resilientInspection.libraries).toHaveLength(2);

        // Repeated quote anchoring: ambiguous without hint, exact past 25th occurrence with hint
        const repeated = Array.from(
          { length: 35 },
          (_, idx) => `Section ${idx}: repeat phrase.`,
        ).join(' ');
        expect(anchorTextQuote(repeated, 'repeat phrase')).toBeUndefined();
        const thirtieth = repeated.indexOf('Section 30: repeat phrase');
        const anchored = anchorTextQuote(
          repeated,
          'repeat phrase',
          thirtieth + 12,
        );
        expect(anchored?.start).toBe(thirtieth + 'Section 30: '.length);

        // Snapshot highlight converts cleanly
        const sanitized = validateAndSanitizeSnapshotBytes(
          new TextEncoder().encode(
            '<!doctype html><html><body><article><p>This article shares an important web insight for readers.</p></article></body></html>',
          ),
        );
        const snapSha = createHash('sha256')
          .update(sanitized.bytes)
          .digest('hex');
        const convertedSnap = await convertZoteroAnnotations({
          sourceId: 'src-101',
          attachmentKind: 'snapshot',
          attachmentPath: snapPath,
          attachmentSha256: snapSha,
          annotations: webpage?.annotations ?? [],
          snapshotCanonicalText: sanitized.canonicalText,
          fallbackTimestamp: '2024-03-01T12:00:00.000Z',
        });
        expect(convertedSnap.highlights).toHaveLength(1);
      } finally {
        liveDb.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
