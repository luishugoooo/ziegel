import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceMutationEvent } from '../src/main/workspace-events';
import { WorkspaceManager } from '../src/main/workspace-manager';
import type { NoteUpdatedEvent, WorkspaceChangeEvent } from '../src/shared/ipc';

let scratch: string;
let root: string;
let registryDir: string;
let manager: WorkspaceManager;
let mutations: WorkspaceMutationEvent[];
let workspaceEvents: WorkspaceChangeEvent[];
let noteEvents: NoteUpdatedEvent[];

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-sync-boundary-'));
  root = join(scratch, 'workspace');
  registryDir = join(scratch, 'registry');
  mutations = [];
  workspaceEvents = [];
  noteEvents = [];
  manager = new WorkspaceManager({
    registryDir,
    onWorkspaceChange: (event) => workspaceEvents.push(event),
    onNoteUpdated: (event) => noteEvents.push(event),
  });
  manager.addMutationObserver({
    onWorkspaceMutation: (event) => {
      mutations.push(event);
    },
  });
});

afterEach(async () => {
  await manager.closeWorkspace();
  await rm(scratch, { recursive: true, force: true });
});

test('persists highlight author attribution and preserves it across highlight updates', async () => {
  await manager.createWorkspace(root, 'Collaboration');
  const record = await manager.addSource({ title: 'Distributed Systems' });
  const localFilePath = join(scratch, 'consensus.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const source = await manager.attachFile(record.id, localFilePath);
  const highlight = await manager.addHighlight(source.id, {
    attachmentSha256: source.attachments[0]?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 1,
      rects: [{ x: 0.1, y: 0.2, width: 0.4, height: 0.05 }],
    },
    text: 'Consensus requires quorum',
    color: 'amber',
    author: { id: 'user-1', name: 'Ada Lovelace' },
  });
  expect(highlight.author).toEqual({ id: 'user-1', name: 'Ada Lovelace' });

  const updated = await manager.updateHighlight(source.id, highlight.id, {
    annotation: 'Check proof in section 4',
  });
  expect(updated.author).toEqual({ id: 'user-1', name: 'Ada Lovelace' });

  const persisted = JSON.parse(
    await readFile(join(root, `.ziegel/sources/${source.id}.json`), 'utf8'),
  );
  expect(persisted.highlights[0].author).toEqual({
    id: 'user-1',
    name: 'Ada Lovelace',
  });
  const detached = await manager.detachAttachment(source.id);
  expect(detached.attachments).toEqual([]);
  expect(detached.highlights).toEqual([updated]);
});

test('separates local mutation events from sync-originated projections and enforces assertWritable', async () => {
  const snapshot = await manager.createWorkspace(root, 'Sync Test');
  const workspaceId = snapshot.workspace.meta.id;
  expect(mutations.map((event) => event.type)).toEqual(['workspace:activated']);

  const col = await manager.addCollection({ name: 'Papers' });
  const source = await manager.addSource({
    title: 'Local First Software',
    collectionIds: [col.id],
  });
  await manager.createNote('notes/ideas.md', '# Ideas\n');
  await manager.createTypstFile('typst/main.typ', '= Hello\n');
  expect(mutations.map((event) => event.type)).toEqual([
    'workspace:activated',
    'collection:upserted',
    'source:upserted',
    'note:written',
    'typst:fileWritten',
  ]);

  // Apply a sync-originated projection: updates renderer events with origin 'sync'
  // and does NOT emit local mutation events back to observers.
  const mutationCountBefore = mutations.length;
  const projectedData = structuredClone(snapshot.workspace);
  projectedData.meta.name = 'Renamed Remotely';
  projectedData.collections = [col];
  projectedData.sources = [source];
  await writeFile(
    join(root, 'notes/ideas.md'),
    '# Ideas\n\nRemote paragraph\n',
  );
  await manager.applySyncProjection(workspaceId, {
    data: projectedData,
    updatedNotes: [
      { path: 'notes/ideas.md', content: '# Ideas\n\nRemote paragraph\n' },
    ],
  });

  expect(mutations).toHaveLength(mutationCountBefore);
  expect(workspaceEvents.at(-1)?.origin).toBe('sync');
  expect(workspaceEvents.at(-1)?.metadata?.meta.name).toBe('Renamed Remotely');
  expect(noteEvents.at(-1)).toEqual({
    workspaceId,
    path: 'notes/ideas.md',
    content: '# Ideas\n\nRemote paragraph\n',
    origin: 'sync',
  });

  // Read-only schema fence via assertWritable blocks local writes before touching disk.
  const fenced = true;
  const disposeFence = manager.addMutationObserver({
    assertWritable: (id) => {
      if (fenced && id === workspaceId) {
        throw new Error('Workspace is read-only until Ziegel is updated.');
      }
    },
  });
  await expect(manager.renameWorkspace('Should Fail')).rejects.toThrow(
    'read-only',
  );
  await expect(manager.writeNote('notes/ideas.md', 'Blocked')).rejects.toThrow(
    'read-only',
  );
  disposeFence();
});

test('supports external watcher handoff via setExternalWatcherManaged and notifyTypstFsChanges', async () => {
  manager.setExternalWatcherManaged(true);
  const snapshot = await manager.createWorkspace(root, 'Watcher Handoff');
  const workspaceId = snapshot.workspace.meta.id;
  workspaceEvents = [];

  await writeFile(join(root, 'typst/external.typ'), '= External\n');
  await writeFile(join(root, 'notes/ignore-me.md'), '# Not Typst\n');
  await manager.notifyTypstFsChanges(workspaceId, {
    paths: new Set([
      'typst\\external.typ',
      'notes/ignore-me.md',
      'typst/.ziegel-tmp.typ',
    ]),
  });

  expect(workspaceEvents.at(-1)?.typstEntries?.typstFiles).toMatchObject([
    { path: 'typst/external.typ', name: 'external' },
  ]);
  expect(workspaceEvents.at(-1)?.typstEntries?.typstAssets).toEqual([]);
  manager.setExternalWatcherManaged(false);
});

test('runs serialized sync projection callback, pre-snapshot opening hook, and pre-dispose close on deleteWorkspace', async () => {
  const snapshot = await manager.createWorkspace(root, 'Lifecycle');
  const workspaceId = snapshot.workspace.meta.id;

  // Serialized callback projection executes disk write + in-memory update together
  await manager.applySyncProjection(workspaceId, async ({ path, data }) => {
    await writeFile(join(path, 'notes/remote.md'), '# Remote\n');
    data.meta.name = 'Projected Atomically';
    return {
      data,
      updatedNotes: [{ path: 'notes/remote.md', content: '# Remote\n' }],
    };
  });
  expect((await manager.getActiveWorkspace())?.workspace.meta.name).toBe(
    'Projected Atomically',
  );

  // deleteWorkspace closes before dispose runs, and reactivates if user cancels
  const order: string[] = [];
  const disposeOrderObserver = manager.addMutationObserver({
    onWorkspaceMutation: (event) => {
      if (
        event.type === 'workspace:closed' ||
        event.type === 'workspace:activated'
      ) {
        order.push(event.type);
      }
    },
  });
  await manager.deleteWorkspace(workspaceId, async () => {
    order.push('dispose-cancelled');
    return false;
  });
  expect(order).toEqual([
    'workspace:closed',
    'dispose-cancelled',
    'workspace:activated',
  ]);
  disposeOrderObserver();

  // Reopening with onWorkspaceOpening returning { reload: true } reflects repaired disk state
  await manager.closeWorkspace();
  const disposeOpening = manager.addMutationObserver({
    onWorkspaceOpening: async ({ workspacePath }) => {
      const file = join(workspacePath, '.ziegel/workspace.json');
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      parsed.meta.name = 'Repaired On Open';
      await writeFile(file, `${JSON.stringify(parsed, null, 2)}\n`);
      return { reload: true };
    },
  });
  const reopened = await manager.openWorkspace(root);
  expect(reopened.workspace.meta.name).toBe('Repaired On Open');
  disposeOpening();
});

test('applySyncProjection skips redundant WORKSPACE_UPDATED events when projection is a no-op', async () => {
  const snapshot = await manager.createWorkspace(root, 'Steady Workspace');
  const workspaceId = snapshot.workspace.meta.id;
  await manager.addSource({ title: 'Stable Paper' });
  const current = await manager.getActiveWorkspace();
  if (!current) throw new Error('Expected active workspace');

  workspaceEvents = [];
  await manager.applySyncProjection(workspaceId, {
    data: structuredClone(current.workspace),
  });
  expect(workspaceEvents).toHaveLength(0);

  const changed = structuredClone(current.workspace);
  changed.meta.name = 'Actually Changed';
  await manager.applySyncProjection(workspaceId, { data: changed });
  expect(workspaceEvents).toHaveLength(1);
  expect(workspaceEvents[0]?.metadata?.meta.name).toBe('Actually Changed');
});
