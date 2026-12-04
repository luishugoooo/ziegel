import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { META_DOC_ID } from '@ziegel-app/sync-protocol';
import { LoroDoc } from 'loro-crdt/base64';
import { ProjectManager } from '../src/main/project-manager';
import { SettingsStore } from '../src/main/settings-store';
import { SyncAuthStore } from '../src/main/sync/auth-store';
import { DiskSyncStorage } from '../src/main/sync/storage';
import { SyncService } from '../src/main/sync/sync-service';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAuthStore(registryDir: string) {
  return new SyncAuthStore(registryDir, {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value, 'utf8'),
    decryptString: (value) => value.toString('utf8'),
  });
}

async function setupSyncedProject(options?: {
  role?: 'owner' | 'editor' | 'viewer';
  user?: { id: string; email: string; name: string };
}) {
  const root = await makeTempDir('ziegel-history-');
  const registryDir = join(root, 'registry');
  const projectsDir = join(root, 'projects');
  const projectDir = join(projectsDir, 'paper');

  const manager = new ProjectManager({
    registryDir,
    getProjectsDir: () => projectsDir,
  });
  const settings = new SettingsStore(registryDir);
  const authStore = makeAuthStore(registryDir);
  if (options?.user !== undefined) {
    await authStore.save({
      endpointUrl: 'http://127.0.0.1:41999',
      token: 'bearer-test-token',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      user: options.user,
    });
  } else {
    await authStore.save({
      endpointUrl: 'http://127.0.0.1:41999',
      token: 'bearer-test-token',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      user: {
        id: 'user-ada',
        email: 'ada@example.com',
        name: 'Ada Lovelace',
      },
    });
  }

  const sync = new SyncService({
    manager,
    settings,
    authStore,
    getProjectsDir: () => projectsDir,
    openExternal: async () => {},
    appVersion: '0.1.0',
    endpointOverride: 'http://127.0.0.1:41999',
  });
  await sync.setOnline(false);

  await manager.createProject(projectDir, 'History Paper');
  await manager.createNote('notes/draft.md', '# Draft\n\nVersion 1\n');
  await manager.createTypstFile('typst/main.typ', '= Title\n\nTypst v1\n');
  await manager.closeProject();

  const storage = new DiskSyncStorage(projectDir);
  await storage.saveConfig({
    remoteProjectId: 'remote-history-1',
    role: options?.role ?? 'owner',
    endpointUrl: 'http://127.0.0.1:41999',
    blobPolicy: 'lazy',
  });

  await manager.openProject(projectDir);
  return { root, projectDir, manager, sync, storage, authStore };
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('per-file edit history & restore (desktop main)', () => {
  test('lists, previews, and restores .md and .typ files and notifies open mirrors', async () => {
    const { projectDir, manager, sync } = await setupSyncedProject();
    try {
      // Open a mirror on the note and apply two edits separated by >5 min via Loro timestamps.
      const noteMirror = await sync.openMirror('notes/draft.md');
      expect(noteMirror).not.toBeNull();
      if (!noteMirror) throw new Error('Expected note mirror');

      const remoteDoc = new LoroDoc();
      remoteDoc.setPeerId(5001n);
      remoteDoc.setRecordTimestamp(true);
      remoteDoc.setChangeMergeInterval(60);
      remoteDoc.import(noteMirror.snapshot);
      const baseTs = Math.floor(Date.now() / 1000) + 600;
      const v0 = remoteDoc.oplogVersion();
      remoteDoc.getText('text').update('# Draft\n\nVersion 2\n');
      remoteDoc.commit({ timestamp: baseTs });
      await sync.applyMirrorDelta(
        noteMirror.docId,
        remoteDoc.export({ mode: 'update', from: v0 }),
      );

      const v1 = remoteDoc.oplogVersion();
      remoteDoc.getText('text').update('# Draft\n\nVersion 3\n');
      remoteDoc.commit({ timestamp: baseTs + 500 });
      await sync.applyMirrorDelta(
        noteMirror.docId,
        remoteDoc.export({ mode: 'update', from: v1 }),
      );

      const history = await sync.listFileHistory('notes/draft.md');
      expect(history.readOnly).toBe(false);
      expect(history.revisions.length).toBeGreaterThanOrEqual(3);
      // Author was recorded for peer 5001.
      expect(history.revisions[0].author).toEqual({
        id: 'user-ada',
        name: 'Ada Lovelace',
      });

      const v2Rev = history.revisions[1];
      const preview = await sync.previewFileRevision(
        'notes/draft.md',
        v2Rev.frontiers,
      );
      expect(preview.content).toBe('# Draft\n\nVersion 2\n');
      expect(preview.currentContent).toBe('# Draft\n\nVersion 3\n');
      expect(preview.previousContent).toBe('# Draft\n\nVersion 1\n');

      // Subscribe an open mirror to text-delta before restoring.
      const receivedDeltas: Uint8Array[] = [];
      const off = sync.onTextDelta((docId, delta) => {
        if (docId === noteMirror.docId) receivedDeltas.push(delta);
      });

      const restored = await sync.restoreFileRevision(
        'notes/draft.md',
        v2Rev.frontiers,
      );
      off();

      expect(restored).toEqual({
        restored: true,
        content: '# Draft\n\nVersion 2\n',
      });
      expect(await readFile(join(projectDir, 'notes/draft.md'), 'utf8')).toBe(
        '# Draft\n\nVersion 2\n',
      );

      // Mirror receives the forward restore delta immediately and converges.
      expect(receivedDeltas.length).toBe(1);
      remoteDoc.import(receivedDeltas[0]);
      expect(remoteDoc.getText('text').toString()).toBe(
        '# Draft\n\nVersion 2\n',
      );

      // Restored revision appears at top with isRestore = true.
      const afterRestore = await sync.listFileHistory('notes/draft.md');
      expect(afterRestore.revisions[0].isRestore).toBe(true);

      // Verify .typ file history and restore as well.
      const typstMirror = await sync.openMirror('typst/main.typ');
      expect(typstMirror).not.toBeNull();
      if (!typstMirror) throw new Error('Expected typst mirror');
      const typstDoc = new LoroDoc();
      typstDoc.setPeerId(6001n);
      typstDoc.setRecordTimestamp(true);
      typstDoc.setChangeMergeInterval(60);
      typstDoc.import(typstMirror.snapshot);
      const tv0 = typstDoc.oplogVersion();
      typstDoc.getText('text').update('= Title\n\nTypst v2\n');
      typstDoc.commit({ timestamp: baseTs + 900 });
      await sync.applyMirrorDelta(
        typstMirror.docId,
        typstDoc.export({ mode: 'update', from: tv0 }),
      );

      const typstHistory = await sync.listFileHistory('typst/main.typ');
      expect(typstHistory.revisions.length).toBeGreaterThanOrEqual(2);
      const initialTypst = typstHistory.revisions.at(-1);
      expect(initialTypst).toBeDefined();
      if (!initialTypst) throw new Error('Expected initial typst revision');

      const typstRestored = await sync.restoreFileRevision(
        'typst/main.typ',
        initialTypst.frontiers,
      );
      expect(typstRestored).toEqual({
        restored: true,
        content: '= Title\n\nTypst v1\n',
      });
      expect(await readFile(join(projectDir, 'typst/main.typ'), 'utf8')).toBe(
        '= Title\n\nTypst v1\n',
      );
    } finally {
      await sync.dispose();
      await manager.closeProject();
    }
  });

  test('records peerId -> author idempotently without redundant meta outbox ops', async () => {
    const { manager, sync, storage } = await setupSyncedProject();
    try {
      const mirror = await sync.openMirror('notes/draft.md');
      if (!mirror) throw new Error('Expected mirror');

      const doc = new LoroDoc();
      doc.setPeerId(7001n);
      doc.setRecordTimestamp(true);
      doc.setChangeMergeInterval(60);
      doc.import(mirror.snapshot);

      const v0 = doc.oplogVersion();
      doc.getText('text').update('# Draft\n\nEdit A\n');
      doc.commit({ timestamp: 1_700_000_100 });
      await sync.applyMirrorDelta(
        mirror.docId,
        doc.export({ mode: 'update', from: v0 }),
      );

      const metaOpsAfterFirst = (await storage.listOutbox('')).filter(
        (entry) => entry.docId === META_DOC_ID,
      ).length;

      // Second edit from the same peer must NOT append another meta op.
      const v1 = doc.oplogVersion();
      doc.getText('text').update('# Draft\n\nEdit B\n');
      doc.commit({ timestamp: 1_700_000_600 });
      await sync.applyMirrorDelta(
        mirror.docId,
        doc.export({ mode: 'update', from: v1 }),
      );

      const metaOpsAfterSecond = (await storage.listOutbox('')).filter(
        (entry) => entry.docId === META_DOC_ID,
      ).length;
      expect(metaOpsAfterSecond).toBe(metaOpsAfterFirst);
    } finally {
      await sync.dispose();
      await manager.closeProject();
    }
  });

  test('viewer role can list and preview history but is rejected on restore', async () => {
    const { manager, sync } = await setupSyncedProject({ role: 'viewer' });
    try {
      const history = await sync.listFileHistory('notes/draft.md');
      expect(history.readOnly).toBe(true);
      expect(history.revisions.length).toBeGreaterThanOrEqual(1);

      const preview = await sync.previewFileRevision(
        'notes/draft.md',
        history.revisions[0].frontiers,
      );
      expect(preview.content).toBe('# Draft\n\nVersion 1\n');

      await expect(
        sync.restoreFileRevision(
          'notes/draft.md',
          history.revisions[0].frontiers,
        ),
      ).rejects.toThrow(/read-only/i);
    } finally {
      await sync.dispose();
      await manager.closeProject();
    }
  });

  test('text-only restore on a note with highlights leaves source highlight JSON intact', async () => {
    const { projectDir, manager, sync } = await setupSyncedProject();
    try {
      const localFilePath = join(projectDir, 'highlight.pdf');
      await writeFile(localFilePath, '%PDF-1.7\n');
      const source = await manager.addSource({
        localFilePath,
        title: 'Situated Cognition',
        authors: [{ kind: 'person', first: 'John', last: 'Brown' }],
        year: '1989',
      });
      const { path: notePath } = await manager.ensureLinkedNote(source.id);
      const highlight = await manager.addHighlight(source.id, {
        attachmentSha256: source.attachment?.sha256 ?? '',
        anchor: {
          kind: 'pdf',
          page: 1,
          rects: [{ x: 0.1, y: 0.1, width: 0.5, height: 0.05 }],
        },
        color: 'amber',
        text: 'Knowledge is situated.',
        annotation: 'Key thesis',
      });

      const sourceJsonPath = join(
        projectDir,
        `.ziegel/sources/${source.id}.json`,
      );
      const sourceJsonBefore = await readFile(sourceJsonPath, 'utf8');

      // Edit the note text via mirror with a later timestamp so it creates a distinct revision.
      const mirror = await sync.openMirror(notePath);
      if (!mirror) throw new Error('Expected linked note mirror');
      const doc = new LoroDoc();
      doc.setPeerId(8001n);
      doc.setRecordTimestamp(true);
      doc.setChangeMergeInterval(60);
      doc.import(mirror.snapshot);
      const v0 = doc.oplogVersion();
      doc
        .getText('text')
        .update('# Overwritten Note\n\nAll highlights removed from text.\n');
      doc.commit({ timestamp: 1_800_000_000 });
      await sync.applyMirrorDelta(
        mirror.docId,
        doc.export({ mode: 'update', from: v0 }),
      );

      const history = await sync.listFileHistory(notePath);
      expect(history.revisions.length).toBeGreaterThanOrEqual(2);

      // Restore the previous revision (which still had the highlight embed in markdown).
      const restoreTarget = history.revisions[1];
      const result = await sync.restoreFileRevision(
        notePath,
        restoreTarget.frontiers,
      );
      expect(result.restored).toBe(true);
      expect(await manager.readNote(notePath)).toContain(
        `![[hl:${highlight.id}]]`,
      );

      // Source highlight metadata on disk is completely untouched.
      const sourceJsonAfter = await readFile(sourceJsonPath, 'utf8');
      expect(sourceJsonAfter).toBe(sourceJsonBefore);
      const parsedSource = JSON.parse(sourceJsonAfter);
      expect(parsedSource.highlights).toHaveLength(1);
      expect(parsedSource.highlights[0].id).toBe(highlight.id);
    } finally {
      await sync.dispose();
      await manager.closeProject();
    }
  });
});
