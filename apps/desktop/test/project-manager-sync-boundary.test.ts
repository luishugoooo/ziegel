import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectMutationEvent } from '../src/main/project-events';
import { ProjectManager } from '../src/main/project-manager';
import type { NoteUpdatedEvent, ProjectUpdatedEvent } from '../src/shared/ipc';

let scratch: string;
let root: string;
let registryDir: string;
let manager: ProjectManager;
let mutations: ProjectMutationEvent[];
let projectEvents: ProjectUpdatedEvent[];
let noteEvents: NoteUpdatedEvent[];

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-sync-boundary-'));
  root = join(scratch, 'project');
  registryDir = join(scratch, 'registry');
  mutations = [];
  projectEvents = [];
  noteEvents = [];
  manager = new ProjectManager({
    registryDir,
    onProjectUpdated: (event) => projectEvents.push(event),
    onNoteUpdated: (event) => noteEvents.push(event),
  });
  manager.addMutationObserver({
    onProjectMutation: (event) => {
      mutations.push(event);
    },
  });
});

afterEach(async () => {
  await manager.closeProject();
  await rm(scratch, { recursive: true, force: true });
});

test('persists highlight author attribution and preserves it across highlight updates', async () => {
  await manager.createProject(root, 'Collaboration');
  const record = await manager.addSource({ title: 'Distributed Systems' });
  const localFilePath = join(scratch, 'consensus.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const source = await manager.attachFile(record.id, localFilePath);
  const highlight = await manager.addHighlight(source.id, {
    attachmentSha256: source.attachment?.sha256 ?? '',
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
  expect(detached.attachment).toBeUndefined();
  expect(detached.highlights).toEqual([updated]);
});

test('separates local mutation events from sync-originated projections and enforces assertWritable', async () => {
  const snapshot = await manager.createProject(root, 'Sync Test');
  const projectId = snapshot.project.meta.id;
  expect(mutations.map((event) => event.type)).toEqual(['project:activated']);

  const col = await manager.addCollection({ name: 'Papers' });
  const source = await manager.addSource({
    title: 'Local First Software',
    collectionIds: [col.id],
  });
  await manager.createNote('notes/ideas.md', '# Ideas\n');
  await manager.createTypstFile('typst/main.typ', '= Hello\n');
  expect(mutations.map((event) => event.type)).toEqual([
    'project:activated',
    'collection:upserted',
    'source:upserted',
    'note:written',
    'typst:fileWritten',
  ]);

  // Apply a sync-originated projection: updates renderer events with origin 'sync'
  // and does NOT emit local mutation events back to observers.
  const mutationCountBefore = mutations.length;
  const projectedData = structuredClone(snapshot.project);
  projectedData.meta.name = 'Renamed Remotely';
  projectedData.collections = [col];
  projectedData.sources = [source];
  await writeFile(
    join(root, 'notes/ideas.md'),
    '# Ideas\n\nRemote paragraph\n',
  );
  await manager.applySyncProjection(projectId, {
    data: projectedData,
    updatedNotes: [
      { path: 'notes/ideas.md', content: '# Ideas\n\nRemote paragraph\n' },
    ],
  });

  expect(mutations).toHaveLength(mutationCountBefore);
  expect(projectEvents.at(-1)?.origin).toBe('sync');
  expect(projectEvents.at(-1)?.snapshot?.project.meta.name).toBe(
    'Renamed Remotely',
  );
  expect(noteEvents.at(-1)).toEqual({
    projectId,
    path: 'notes/ideas.md',
    content: '# Ideas\n\nRemote paragraph\n',
    origin: 'sync',
  });

  // Read-only schema fence via assertWritable blocks local writes before touching disk.
  const fenced = true;
  const disposeFence = manager.addMutationObserver({
    assertWritable: (id) => {
      if (fenced && id === projectId) {
        throw new Error('Project is read-only until Ziegel is updated.');
      }
    },
  });
  await expect(manager.renameProject('Should Fail')).rejects.toThrow(
    'read-only',
  );
  await expect(manager.writeNote('notes/ideas.md', 'Blocked')).rejects.toThrow(
    'read-only',
  );
  disposeFence();
});

test('supports external watcher handoff via setExternalWatcherManaged and notifyTypstFsChanges', async () => {
  manager.setExternalWatcherManaged(true);
  const snapshot = await manager.createProject(root, 'Watcher Handoff');
  const projectId = snapshot.project.meta.id;
  projectEvents = [];

  await writeFile(join(root, 'typst/external.typ'), '= External\n');
  await writeFile(join(root, 'notes/ignore-me.md'), '# Not Typst\n');
  await manager.notifyTypstFsChanges(projectId, {
    paths: new Set([
      'typst\\external.typ',
      'notes/ignore-me.md',
      'typst/.ziegel-tmp.typ',
    ]),
  });

  expect(projectEvents.at(-1)?.snapshot?.typstFiles).toMatchObject([
    { path: 'typst/external.typ', name: 'external' },
  ]);
  expect(projectEvents.at(-1)?.snapshot?.typstAssets).toEqual([]);
  manager.setExternalWatcherManaged(false);
});

test('runs serialized sync projection callback, pre-snapshot opening hook, and pre-dispose close on deleteProject', async () => {
  const snapshot = await manager.createProject(root, 'Lifecycle');
  const projectId = snapshot.project.meta.id;

  // Serialized callback projection executes disk write + in-memory update together
  await manager.applySyncProjection(projectId, async ({ path, data }) => {
    await writeFile(join(path, 'notes/remote.md'), '# Remote\n');
    data.meta.name = 'Projected Atomically';
    return {
      data,
      updatedNotes: [{ path: 'notes/remote.md', content: '# Remote\n' }],
    };
  });
  expect((await manager.getActiveProject())?.project.meta.name).toBe(
    'Projected Atomically',
  );

  // deleteProject closes before dispose runs, and reactivates if user cancels
  const order: string[] = [];
  const disposeOrderObserver = manager.addMutationObserver({
    onProjectMutation: (event) => {
      if (
        event.type === 'project:closed' ||
        event.type === 'project:activated'
      ) {
        order.push(event.type);
      }
    },
  });
  await manager.deleteProject(projectId, async () => {
    order.push('dispose-cancelled');
    return false;
  });
  expect(order).toEqual([
    'project:closed',
    'dispose-cancelled',
    'project:activated',
  ]);
  disposeOrderObserver();

  // Reopening with onProjectOpening returning { reload: true } reflects repaired disk state
  await manager.closeProject();
  const disposeOpening = manager.addMutationObserver({
    onProjectOpening: async ({ projectPath }) => {
      const file = join(projectPath, '.ziegel/project.json');
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      parsed.meta.name = 'Repaired On Open';
      await writeFile(file, `${JSON.stringify(parsed, null, 2)}\n`);
      return { reload: true };
    },
  });
  const reopened = await manager.openProject(root);
  expect(reopened.project.meta.name).toBe('Repaired On Open');
  disposeOpening();
});

test('applySyncProjection skips redundant PROJECT_UPDATED events when projection is a no-op', async () => {
  const snapshot = await manager.createProject(root, 'Steady Project');
  const projectId = snapshot.project.meta.id;
  await manager.addSource({ title: 'Stable Paper' });
  const current = await manager.getActiveProject();
  if (!current) throw new Error('Expected active project');

  projectEvents = [];
  await manager.applySyncProjection(projectId, {
    data: structuredClone(current.project),
  });
  expect(projectEvents).toHaveLength(0);

  const changed = structuredClone(current.project);
  changed.meta.name = 'Actually Changed';
  await manager.applySyncProjection(projectId, { data: changed });
  expect(projectEvents).toHaveLength(1);
  expect(projectEvents[0]?.snapshot?.project.meta.name).toBe(
    'Actually Changed',
  );
});
