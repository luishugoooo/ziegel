import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type ImportProgressEvent,
  LibraryImportService,
} from '../src/main/library-import-service';
import { WorkspaceManager } from '../src/main/workspace-manager';

const minimalPdf = Buffer.from(
  '%PDF-1.4\n' +
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>\nendobj\n' +
    'xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n' +
    'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n190\n%%EOF\n',
  'ascii',
);

async function createZoteroFixture(root: string): Promise<{
  zoteroDir: string;
  linkedDir: string;
}> {
  const zoteroDir = join(root, 'Zotero');
  const linkedDir = join(root, 'LinkedPdfs');
  await mkdir(join(zoteroDir, 'storage/ATT100'), { recursive: true });
  await mkdir(join(zoteroDir, 'storage/ATT103'), { recursive: true });
  await writeFile(
    join(zoteroDir, 'storage/ATT103/appendix.html'),
    '<html><body><main><p>Appendix notes about the machine.</p></main></body></html>',
  );
  await mkdir(join(zoteroDir, 'storage/ATT101'), { recursive: true });
  await mkdir(join(linkedDir, 'lab'), { recursive: true });

  await writeFile(join(zoteroDir, 'storage/ATT100/paper1.pdf'), minimalPdf);
  await writeFile(
    join(zoteroDir, 'storage/ATT101/snap.html'),
    '<!doctype html><html><body><main><p>A key sentence inside the webpage snapshot.</p></main></body></html>',
  );
  await writeFile(join(linkedDir, 'lab/group.pdf'), minimalPdf);

  const db = new DatabaseSync(join(zoteroDir, 'zotero.sqlite'));
  db.exec(`
    CREATE TABLE libraries (libraryID INTEGER PRIMARY KEY, type TEXT NOT NULL);
    CREATE TABLE groups (groupID INTEGER PRIMARY KEY, libraryID INTEGER NOT NULL, name TEXT NOT NULL);
    CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT NOT NULL);
    CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT NOT NULL);
    CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER NOT NULL, dateAdded TEXT, dateModified TEXT, libraryID INTEGER NOT NULL, key TEXT NOT NULL);
    CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
    CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
    CREATE TABLE itemData (itemID INTEGER NOT NULL, fieldID INTEGER NOT NULL, valueID INTEGER NOT NULL);
    CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT NOT NULL);
    CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER DEFAULT 0);
    CREATE TABLE itemCreators (itemID INTEGER NOT NULL, creatorID INTEGER NOT NULL, creatorTypeID INTEGER NOT NULL, orderIndex INTEGER NOT NULL);
    CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE itemTags (itemID INTEGER NOT NULL, tagID INTEGER NOT NULL, type INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT NOT NULL, parentCollectionID INTEGER, libraryID INTEGER NOT NULL, key TEXT NOT NULL);
    CREATE TABLE deletedCollections (collectionID INTEGER PRIMARY KEY);
    CREATE TABLE collectionItems (collectionID INTEGER NOT NULL, itemID INTEGER NOT NULL);
    CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER NOT NULL, contentType TEXT, path TEXT);
    CREATE TABLE itemAnnotations (itemID INTEGER PRIMARY KEY, parentItemID INTEGER NOT NULL, type INTEGER NOT NULL, authorName TEXT, text TEXT, comment TEXT, color TEXT, pageLabel TEXT, sortIndex TEXT, position TEXT);
    CREATE TABLE itemNotes (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, note TEXT, title TEXT);

    INSERT INTO libraries VALUES (1, 'user'), (2, 'group');
    INSERT INTO groups VALUES (1, 2, 'Reading Group');
    INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'webpage'), (3, 'attachment'), (4, 'note'), (5, 'annotation');
    INSERT INTO fields VALUES (1, 'title'), (2, 'date'), (3, 'DOI'), (4, 'extra'), (5, 'url');
    INSERT INTO creatorTypes VALUES (1, 'author');
    INSERT INTO creators VALUES (1, 'Ada', 'Lovelace', 0), (2, 'Grace', 'Hopper', 0);

    INSERT INTO collections VALUES
      (10, 'Foundations', NULL, 1, 'C10'),
      (11, 'Algorithms', 10, 1, 'C11'),
      (20, 'Group Picks', NULL, 2, 'C20');

    INSERT INTO items VALUES
      (100, 1, '2024-01-10 08:00:00', '2024-01-10 08:00:00', 1, 'K100'),
      (101, 2, '2024-01-11 08:00:00', '2024-01-11 08:00:00', 1, 'K101'),
      (102, 1, '2024-01-12 08:00:00', '2024-01-12 08:00:00', 2, 'K102'),
      (200, 3, '2024-01-10 08:00:00', '2024-01-10 08:00:00', 1, 'ATT100'),
      (201, 3, '2024-01-11 08:00:00', '2024-01-11 08:00:00', 1, 'ATT101'),
      (202, 3, '2024-01-12 08:00:00', '2024-01-12 08:00:00', 2, 'ATT102'),
      (203, 3, '2024-01-11 08:00:00', '2024-01-11 08:00:00', 1, 'ATT103'),
      (303, 5, '2024-01-11 09:00:00', '2024-01-11 09:00:00', 1, 'AN303'),
      (300, 5, '2024-01-10 09:00:00', '2024-01-10 09:00:00', 1, 'AN300'),
      (301, 5, '2024-01-10 09:05:00', '2024-01-10 09:05:00', 1, 'AN301'),
      (302, 5, '2024-01-11 09:00:00', '2024-01-11 09:00:00', 1, 'AN302'),
      (400, 4, '2024-01-10 10:00:00', '2024-01-10 10:00:00', 1, 'N400'),
      (401, 4, '2024-01-10 11:00:00', '2024-01-10 11:00:00', 1, 'N401');

    INSERT INTO itemDataValues VALUES
      (1, 'Analytical Engine Notes'),
      (2, '1843'),
      (3, '10.1000/engine'),
      (4, 'Citation Key: lovelace:1843'),
      (5, 'Compiler Design Snapshot'),
      (6, 'https://example.org/compiler'),
      (7, 'Group Seminar Paper'),
      (8, '2024'),
      (9, '10.1000/group-seminar');

    INSERT INTO itemData VALUES
      (100, 1, 1), (100, 2, 2), (100, 3, 3), (100, 4, 4),
      (101, 1, 5), (101, 5, 6),
      (102, 1, 7), (102, 2, 8), (102, 3, 9);

    INSERT INTO itemCreators VALUES (100, 1, 1, 0), (102, 2, 1, 0);
    INSERT INTO tags VALUES (1, 'classic'), (2, 'auto-noise');
    INSERT INTO itemTags VALUES (100, 1, 0), (100, 2, 1);
    INSERT INTO collectionItems VALUES (11, 100), (20, 102), (10, 401);

    INSERT INTO itemAttachments VALUES
      (200, 100, 0, 'application/pdf', 'storage:paper1.pdf'),
      (203, 100, 1, 'text/html','storage:appendix.html'),
      (201, 101, 1, 'text/html', 'storage:snap.html'),
      (202, 102, 2, 'application/pdf', 'attachments:lab/group.pdf');

    INSERT INTO itemAnnotations VALUES
      (300, 200, 1, NULL, 'Engine weaves algebraic patterns.', 'Iconic quote', '#ffd400', '1', '00001|00001',
       '{"pageIndex":0,"rects":[[60,600,300,700]]}'),
      (301, 200, 4, NULL, '', '', '#ff6666', '1', '00001|00002',
       '{"pageIndex":0,"paths":[[60,400,180,500]],"width":3}'),
      (303, 203, 1, NULL,'Appendix notes about the machine.', 'Supplementary comment','#5fb236',NULL,'00001|00001','{}'),
      (302, 201, 1, NULL, 'key sentence inside the webpage snapshot', 'Worth revisiting', '#5fb236', NULL, '00001|00001',
       '{}');

    INSERT INTO itemNotes VALUES
      (400, 100, '<p>Child note about <strong>Bernoulli numbers</strong>.</p>', 'Bernoulli'),
      (401, NULL, '<h1>Workspace Overview</h1><p>Standalone research note.</p>', 'Workspace Overview');
  `);
  db.close();
  return { zoteroDir, linkedDir };
}

describe('LibraryImportService', () => {
  test('supports per-library, per-collection (top-level & every), monoworkspace, and current-workspace with idempotent skip/merge/keep-both', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ziegel-import-e2e-'));
    try {
      const { zoteroDir, linkedDir } = await createZoteroFixture(root);
      const registryDir = join(root, 'registry');
      const workspacesDir = join(root, 'workspaces');
      await mkdir(registryDir, { recursive: true });
      await mkdir(workspacesDir, { recursive: true });

      const pm = new WorkspaceManager({
        registryDir,
        getWorkspacesDir: () => workspacesDir,
      });
      const events: ImportProgressEvent[] = [];
      const service = new LibraryImportService(pm, (e) => events.push(e));

      // 1. per-library mode
      const perLib = await service.runZoteroImport({
        dataDir: zoteroDir,
        baseAttachmentPath: linkedDir,
        mode: 'per-library',
      });
      expect(perLib.workspaces).toHaveLength(2);
      expect(perLib.totals.workspacesCreated).toBe(2);
      expect(perLib.totals.importedSources).toBe(3);
      expect(perLib.totals.attachmentsImported).toBe(4);
      expect(perLib.totals.highlightsImported).toBe(4); // PDF rect + ink + two snapshot highlights
      expect(perLib.totals.notesImported).toBe(2);
      expect(events.some((e) => e.stage === 'done')).toBe(true);

      // Verify active opened workspace (My Library) has citekey with colon preserved,
      // Anchored highlights live on the source. Written notes are separate files.
      const active = await pm.getActiveWorkspace();
      expect(active?.workspace.meta.name).toBe('My Library');
      expect(active?.workspace.collections.map((c) => c.name)).toEqual([
        'Foundations',
        'Algorithms',
      ]);
      const engine = active?.workspace.sources.find(
        (s) => s.citekey === 'lovelace:1843',
      );
      expect(engine).toBeDefined();
      expect(engine?.attachments[0]?.path).toBe('sources/lovelace_1843.pdf');
      expect(engine?.highlights).toHaveLength(3);
      expect(engine?.attachments).toHaveLength(2);
      expect(
        engine?.highlights.find((hl) => hl.anchor.kind === 'snapshot')
          ?.attachmentSha256,
      ).toBe(engine?.attachments[1]?.sha256);
      const imported = active?.notes.find((note) =>
        note.path.toLowerCase().includes('bernoulli'),
      );
      if (!imported) throw new Error('Missing imported child note');
      const body = await pm.readNote(imported.path);
      const textHighlight = engine?.highlights.find((h) => h.text.trim());
      expect(textHighlight?.text).toContain(
        'Engine weaves algebraic patterns.',
      );
      expect(textHighlight?.annotation).toContain('Iconic quote');
      expect(body).toContain('Bernoulli numbers');
      expect(body).toContain('[@lovelace:1843]');
      expect(body).not.toContain('![[hl:');
      expect(active?.notes).toHaveLength(2);
      expect(active?.notes.every((n) => !n.collectionIds.length)).toBe(true);
      expect(active?.workspace.noteCollectionIds).toEqual({});
      // Re-import must preserve user edits.
      const userEditedNote = `${body}\nMy custom personal insight.\n`;
      await pm.writeNote(imported.path, userEditedNote);

      // 2. current-workspace re-import with `skip`
      const skipRes = await service.runZoteroImport({
        dataDir: zoteroDir,
        baseAttachmentPath: linkedDir,
        mode: 'current-workspace',
        libraryIds: [1],
        duplicatePolicy: 'skip',
      });
      expect(skipRes.totals.importedSources).toBe(0);
      expect(skipRes.totals.skippedDuplicates).toBe(2);

      // 3. current-workspace re-import with `merge` + automatic tags enabled
      const mergeRes = await service.runZoteroImport({
        dataDir: zoteroDir,
        baseAttachmentPath: linkedDir,
        mode: 'current-workspace',
        libraryIds: [1],
        includeAutomaticTags: true,
        duplicatePolicy: 'merge',
      });
      expect(mergeRes.totals.mergedSources).toBe(1); // item 100 gains auto-noise tag
      const afterMerge = await pm.getActiveWorkspace();
      const mergedEngine = afterMerge?.workspace.sources.find(
        (s) => s.citekey === 'lovelace:1843',
      );
      expect(mergedEngine?.tags).toContain('auto-noise');
      expect(mergedEngine?.attachments).toHaveLength(2);
      expect(mergedEngine?.highlights).toHaveLength(3); // no duplicate highlights!
      expect(await pm.readNote(imported.path)).toBe(userEditedNote);
      expect(afterMerge?.notes).toHaveLength(2);

      // 4. per-collection (top-level) mode
      const perColTop = await service.runZoteroImport({
        dataDir: zoteroDir,
        baseAttachmentPath: linkedDir,
        mode: 'per-collection',
        collectionGranularity: 'top-level',
        includeUnfiled: true,
        openResultWorkspace: false,
      });
      // Foundations (contains Algorithms subcollection), Unfiled (for My Library), Group Picks (for Reading Group)
      expect(perColTop.workspaces.map((p) => p.name)).toEqual([
        'Foundations (My Library)',
        'My Library (Unfiled)',
        'Group Picks (Reading Group)',
      ]);

      // 4b. per-collection (every) mode
      const perColEvery = await service.runZoteroImport({
        dataDir: zoteroDir,
        baseAttachmentPath: linkedDir,
        mode: 'per-collection',
        collectionGranularity: 'every',
        includeUnfiled: false,
        openResultWorkspace: false,
      });
      expect(perColEvery.workspaces.map((p) => p.name)).toEqual([
        'Algorithms (My Library)',
        'Foundations (My Library)',
        'Group Picks (Reading Group)',
      ]);

      // 5. monoworkspace mode
      const mono = await service.runZoteroImport({
        dataDir: zoteroDir,
        baseAttachmentPath: linkedDir,
        mode: 'monoworkspace',
        monoworkspaceName: 'Master Library',
        openResultWorkspace: true,
      });
      expect(mono.workspaces).toHaveLength(1);
      expect(mono.workspaces[0].name).toBe('Master Library');
      expect(mono.totals.importedSources).toBe(3);
      const monoSnap = await pm.getActiveWorkspace();
      expect(monoSnap?.workspace.collections.map((c) => c.name)).toContain(
        'My Library',
      );
      expect(monoSnap?.workspace.collections.map((c) => c.name)).toContain(
        'Reading Group',
      );

      // 6. Cancellation on last item rolls back the unpublished workspace cleanly!
      const beforeRecentCount = (await pm.listRecentWorkspaces()).length;
      const cancelJobId = 'cancel-test-job';
      const cancelService = new LibraryImportService(pm, (ev) => {
        if (ev.stage === 'importing' && ev.current === ev.total) {
          cancelService.cancel(cancelJobId);
        }
      });
      await expect(
        cancelService.runZoteroImport({
          jobId: cancelJobId,
          dataDir: zoteroDir,
          baseAttachmentPath: linkedDir,
          mode: 'monoworkspace',
          monoworkspaceName: 'Should Be Rolled Back',
          openResultWorkspace: false,
        }),
      ).rejects.toThrow(/cancelled/i);
      expect((await pm.listRecentWorkspaces()).length).toBe(beforeRecentCount);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('imports .bib (with relative PDF, reserved citekey CON, & conflicting-DOI dedup guard), .ris, and .json', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ziegel-ref-import-'));
    try {
      const registryDir = join(root, 'registry');
      const workspacesDir = join(root, 'workspaces');
      const exportDir = join(root, 'export');
      await mkdir(registryDir, { recursive: true });
      await mkdir(workspacesDir, { recursive: true });
      await mkdir(join(exportDir, 'files'), { recursive: true });

      const outsidePdf = join(root, 'outside.pdf');
      await writeFile(outsidePdf, minimalPdf);
      await writeFile(join(exportDir, 'files/demo.pdf'), minimalPdf);
      const bibPath = join(exportDir, 'refs.bib');
      const risPath = join(exportDir, 'refs.ris');
      const cslPath = join(exportDir, 'refs.json');

      await writeFile(
        bibPath,
        [
          `@article{CON,\n  title = {Same Title Different DOI},\n  author = {Doe, Jane},\n  year = {2024},\n  doi = {10.1000/demo-a},\n  file = {PDF:files/demo.pdf:application/pdf},\n  groups = {Imported Bib}\n}`,
          `@article{demo2024b,\n  title = {Same Title Different DOI},\n  author = {Doe, Jane},\n  year = {2024},\n  doi = {10.1000/demo-b},\n  file = {Escape:../outside.pdf:application/pdf}\n}`,
        ].join('\n\n'),
      );
      await writeFile(
        risPath,
        `TY  - JOUR\nTI  - RIS Journal Paper\nAU  - Turing, Alan\nPY  - 1950\nDO  - 10.1000/turing\nER  - \n`,
      );
      await writeFile(
        cslPath,
        JSON.stringify([
          {
            id: 'http://zotero.org/users/1/items/XYZ',
            type: 'book',
            title: 'CSL Book Title',
            author: [{ family: 'Knuth', given: 'Donald' }],
            issued: { 'date-parts': [[1968]] },
          },
        ]),
      );

      const pm = new WorkspaceManager({
        registryDir,
        getWorkspacesDir: () => workspacesDir,
      });
      await pm.createManagedWorkspace('Test Ref Import');
      const service = new LibraryImportService(pm);

      const summary = await service.importReferenceFiles({
        filePaths: [bibPath, risPath, cslPath],
        duplicatePolicy: 'skip',
      });
      // Both conflicting-DOI entries import cleanly (neither dropped!), CON gets safe filename, ../outside.pdf blocked!
      expect(summary.importedSources).toBe(4);
      expect(summary.attachmentsImported).toBe(1);
      expect(summary.collectionsCreated).toBe(1);

      const snap = await pm.getActiveWorkspace();
      expect(snap?.workspace.sources).toHaveLength(4);
      const conSource = snap?.workspace.sources.find(
        (s) => s.citekey === 'CON',
      );
      expect(conSource?.attachments[0]?.path).toBe('sources/CON_.pdf');
      const escapedSource = snap?.workspace.sources.find(
        (s) => s.citekey === 'demo2024b',
      );
      expect(escapedSource?.attachments).toEqual([]);

      // Stale targetCollectionId is rejected explicitly
      await expect(
        service.importReferenceFiles({
          filePaths: [risPath],
          targetCollectionId: 'non-existent-collection',
        }),
      ).rejects.toThrow(/collection not found/i);

      // Re-importing with keep-both duplicates cleanly
      const keepBoth = await service.importReferenceFiles({
        filePaths: [risPath],
        duplicatePolicy: 'keep-both',
      });
      expect(keepBoth.importedSources).toBe(1);
      expect((await pm.getActiveWorkspace())?.workspace.sources).toHaveLength(
        5,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test('keeps managed import workspaces undiscoverable until their batch commits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ziegel-import-stage-'));
  const manager = new WorkspaceManager({
    registryDir: root,
    getWorkspacesDir: () => join(root, 'workspaces'),
  });
  try {
    const staged =
      await manager.stageManagedImportWorkspace('Imported library');
    expect(await manager.listRecentWorkspaces()).toEqual([]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      manager.bulkImportIntoWorkspace(
        staged.id,
        { collections: [], sources: [] },
        {
          signal: controller.signal,
        },
      ),
    ).rejects.toThrow('Import cancelled.');
    await manager.discardManagedImportWorkspace(staged.id);
    expect(await manager.listRecentWorkspaces()).toEqual([]);

    const next = await manager.stageManagedImportWorkspace('Imported library');
    const result = await manager.bulkImportIntoWorkspace(next.id, {
      collections: [],
      sources: [],
    });
    expect(result.workspacePath).not.toBe(next.path);
    expect(await manager.listRecentWorkspaces()).toMatchObject([
      { id: next.id, path: result.workspacePath },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('imports the inspected Zotero snapshot even after the live database changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ziegel-zotero-session-'));
  const workspaces = new WorkspaceManager({
    registryDir: join(root, 'registry'),
    getWorkspacesDir: () => join(root, 'workspaces'),
  });
  const service = new LibraryImportService(workspaces);
  try {
    const { zoteroDir, linkedDir } = await createZoteroFixture(root);
    const inspection = await service.inspectZoteroPath(zoteroDir, linkedDir);
    expect(inspection.sessionId).toBeString();

    const liveDb = new DatabaseSync(join(zoteroDir, 'zotero.sqlite'));
    try {
      liveDb.exec(
        "UPDATE itemDataValues SET value = 'Edited after inspection' WHERE valueID = 1",
      );
    } finally {
      liveDb.close();
    }

    const request = {
      dataDir: zoteroDir,
      sessionId: inspection.sessionId,
      mode: 'monoworkspace' as const,
    };
    const result = await service.runZoteroImport(request);
    const sources = await workspaces.listWorkspaceSources(
      result.workspaces[0].id,
    );
    expect(
      sources.some(({ title }) => title === 'Analytical Engine Notes'),
    ).toBe(true);
    expect(
      sources.some(({ title }) => title === 'Edited after inspection'),
    ).toBe(false);
    await expect(service.runZoteroImport(request)).rejects.toThrow(
      'inspection expired',
    );
    const cancelled = await service.inspectZoteroPath(zoteroDir);
    if (!cancelled.sessionId) throw new Error('Missing inspection ID');
    await service.cancelInspection(cancelled.sessionId);
    await expect(
      service.runZoteroImport({ ...request, sessionId: cancelled.sessionId }),
    ).rejects.toThrow('inspection expired');
  } finally {
    await service.dispose();
    await workspaces.closeWorkspace();
    await rm(root, { force: true, recursive: true });
  }
});

test('overlapping skip imports claim standalone-note and source origins inside the commit queue', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ziegel-overlapping-imports-'));
  const workspaces = new WorkspaceManager({
    registryDir: join(root, 'registry'),
  });
  try {
    const snapshot = await workspaces.createWorkspace(
      join(root, 'workspace'),
      'Concurrent imports',
    );
    const pdf = join(root, 'source.pdf');
    await writeFile(pdf, minimalPdf);
    const bothStaged = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let staged = 0;
    const run = (title: string) =>
      workspaces.bulkImportIntoWorkspace(snapshot.workspace.meta.id, {
        duplicatePolicy: 'skip',
        sources: [
          {
            originKey: 'fixture-item-1',
            fields: { title },
            attachment: { kind: 'pdf', localFilePath: pdf },
            async resolveHighlights() {
              if (++staged === 2) bothStaged.resolve();
              await release.promise;
              return { highlights: [], fallbackNoteQuotes: [] };
            },
          },
        ],
        standaloneNotes: [
          {
            stableKey: 'fixture-note-1',
            title: 'Imported note',
            markdown: 'A single copy.',
          },
        ],
      });
    const first = run('First title');
    const second = run('Different title for same origin');
    await bothStaged.promise;
    release.resolve();
    const results = await Promise.all([first, second]);
    expect(results.map(({ notesImported }) => notesImported).sort()).toEqual([
      0, 1,
    ]);
    expect(
      results.map(({ importedSources }) => importedSources).sort(),
    ).toEqual([0, 1]);
    expect(await workspaces.listNotes()).toHaveLength(1);
    expect(
      (await workspaces.getActiveWorkspace())?.workspace.sources,
    ).toHaveLength(1);
    const result = await workspaces.bulkImportIntoWorkspace(
      snapshot.workspace.meta.id,
      {
        duplicatePolicy: 'skip',
        sources: [
          {
            originKey: 'fixture-item-1',
            fields: { title: 'Third title without attachment' },
          },
        ],
      },
    );
    expect(result.skippedDuplicates).toBe(1);
  } finally {
    await workspaces.closeWorkspace();
    await rm(root, { force: true, recursive: true });
  }
});
