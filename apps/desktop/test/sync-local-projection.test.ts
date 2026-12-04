import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  APP_SCHEMA_VERSION,
  MetaCrdtDoc,
  projectMetadata,
  TextCrdtDoc,
} from '@ziegel/sync-core';
import { META_DOC_ID } from '@ziegel-app/sync-protocol';
import { ProjectManager } from '../src/main/project-manager';
import { SettingsStore } from '../src/main/settings-store';
import {
  DiskSyncStorage,
  installLocalSync,
  type LocalSyncEvent,
} from '../src/main/sync';
import type { HighlightInput } from '../src/shared/ipc';

const config = {
  remoteProjectId: 'remote-project',
  endpointUrl: 'https://sync.example.test',
  role: 'owner',
  blobPolicy: 'lazy',
} as const;

let scratch: string;
let root: string;
let manager: ProjectManager;
let sync: ReturnType<typeof installLocalSync>;
let storage: DiskSyncStorage;
let events: LocalSyncEvent[];
let cleanups: Array<() => Promise<void>>;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-local-sync-'));
  root = join(scratch, 'project');
  events = [];
  cleanups = [];
  ({ manager, sync } = createManager('registry'));
  storage = new DiskSyncStorage(root);
  await manager.createProject(root, 'Local Sync');
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await rm(scratch, { recursive: true, force: true });
});

function createManager(registry: string) {
  const registryDir = join(scratch, registry);
  const settings = new SettingsStore(registryDir);
  const manager = new ProjectManager({
    registryDir,
    getHighlightInsertionOrder: () => settings.getHighlightInsertionOrder(),
  });
  const sync = installLocalSync(manager, (event) => events.push(event));
  cleanups.push(async () => {
    await manager.closeProject();
    await sync.dispose();
  });
  return { manager, sync };
}

async function enable() {
  await manager.closeProject();
  await storage.saveConfig(config);
  return manager.openProject(root);
}

function active() {
  const session = sync.session;
  if (!session) throw new Error('Sync session unavailable');
  return session;
}

async function until(predicate: () => Promise<boolean> | boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await predicate()) return;
    await Bun.sleep(30);
  }
  throw new Error(
    `Timed out waiting for watcher. Events: ${JSON.stringify(events)}`,
  );
}

function replica() {
  const remote = new MetaCrdtDoc();
  remote.import(active().meta.exportSnapshot());
  return remote;
}

function nodeAt(meta: MetaCrdtDoc, docId: string) {
  return meta.manifest.nodes().find((node) => node.data.get('docId') === docId)
    ?.id;
}

function textAt(path: string) {
  const entry = projectMetadata(active().meta).entries.find(
    (item) => item.path === path,
  );
  if (!entry) throw new Error(`Missing manifest entry: ${path}`);
  return entry.docId;
}

async function textReplica(path: string) {
  const docId = textAt(path);
  const remote = new TextCrdtDoc(docId);
  const snapshot = await active().exportTextSnapshot(docId);
  if (!snapshot) throw new Error(`Missing text doc: ${docId}`);
  remote.import(snapshot);
  return remote;
}

test('stores documents under injective paths and preserves ordered outbox across restart', async () => {
  await expect(
    readFile(join(root, '.ziegel/sync/config.json')),
  ).rejects.toThrow();
  const ids = [
    '../../escape',
    'Case',
    'case',
    '\uD800',
    '\uFFFD',
    '',
    'long'.repeat(400),
  ];
  await Promise.all(
    ids.map((id, seq) =>
      storage.saveDocument('p', id, {
        historyGeneration: 'gen-3',
        seq,
        snapshot: Uint8Array.of(seq),
        recoverySnapshot: Uint8Array.of(seq, 255),
      }),
    ),
  );
  await Promise.all(
    ids.map((docId, seq) =>
      storage.appendOutbox('p', {
        docId,
        clientOpId: String(seq),
        payload: Uint8Array.of(seq),
      }),
    ),
  );
  const reopened = new DiskSyncStorage(root);
  expect(await readFile(join(root, '.ziegel/sync/.gitignore'), 'utf8')).toBe(
    '*\n',
  );
  for (const [seq, id] of ids.entries()) {
    const record = await reopened.loadDocument('p', id);
    expect([
      record?.historyGeneration,
      record?.seq,
      ...(record?.snapshot ?? []),
    ]).toEqual(['gen-3', seq, seq]);
    expect(record?.recoverySnapshot).toEqual(Uint8Array.of(seq, 255));
  }
  await reopened.removeOutbox('p', '2');
  expect((await reopened.listOutbox('p')).map(({ docId }) => docId)).toEqual(
    ids.filter((_, index) => index !== 2),
  );
  await expect(readFile(join(root, 'escape'))).rejects.toThrow();
});

test('quarantines untrusted manifest and source paths while projecting valid siblings', async () => {
  await enable();
  const outside = join(scratch, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'track.typ'), '= Outside\n');
  await symlink(outside, join(root, 'typst/link'), 'junction');
  const remote = replica();
  const typst = remote.manifest
    .roots()
    .find((node) => node.data.get('name') === 'typst');
  if (!typst) throw new Error('Missing typst root');
  for (const [id, name] of [
    ['traversal', '../../outside/track.typ'],
    ['reserved', 'CON.typ'],
    ['reserved-spaced', 'LPT1 .typ'],
    ['temporary', '.ziegel-junk.typ'],
  ]) {
    const node = typst.createNode();
    node.data.set('docId', id);
    node.data.set('name', name);
    node.data.set('kind', 'text');
  }
  for (const name of ['other', 'references.bib', '.ziegel']) {
    const node = remote.manifest.createNode();
    node.data.set('docId', name);
    node.data.set('name', name);
    node.data.set('kind', 'folder');
  }
  remote.sources
    .ensureMergeableMap('../project')
    .set('title', 'Invalid source');
  remote.setSource({
    id: 'bad-author',
    title: 'Bad author',
    type: 'article',
    citekey: 'bad',
    authors: [null] as never,
    tags: [],
    createdAt: '',
    updatedAt: '',
  });
  const link = remote.createManifestEntry(
    { name: 'link', docId: 'link-folder', kind: 'folder' },
    typst.id,
  );
  remote.createManifestEntry(
    { name: 'track.typ', docId: 'linked-text', kind: 'text' },
    link,
  );
  remote.createManifestEntry(
    { name: 'valid.typ', docId: 'valid-text', kind: 'text' },
    typst.id,
  );
  remote.createManifestEntry(
    { name: 'chapters', docId: 'empty-dir', kind: 'folder' },
    typst.id,
  );
  for (const id of ['valid-text', 'linked-text']) {
    const doc = new TextCrdtDoc(id);
    doc.text.insert(0, '= Remote\n');
    await active().applyRemoteTextUpdate(manager, id, doc.exportUpdates());
  }
  await active().applyRemoteMetaUpdate(manager, remote.exportUpdates());
  expect(await readFile(join(root, 'typst/valid.typ'), 'utf8')).toBe(
    '= Remote\n',
  );
  expect(await readFile(join(outside, 'track.typ'), 'utf8')).toBe(
    '= Outside\n',
  );
  expect((await storage.loadProjectedHashes()).folders).toContain(
    'typst/chapters',
  );
  await expect(readFile(join(root, 'typst/CON.typ'))).rejects.toThrow();
  expect(
    events.filter(({ type }) => type === 'warning').length,
  ).toBeGreaterThanOrEqual(10);
});

test('repairs an interrupted projection before parsing ProjectManager metadata or starting the watcher', async () => {
  await manager.createNote('notes/ideas.md', 'Durable note\n');
  const snapshot = await enable();
  await manager.closeProject();
  const count = (await storage.listOutbox(snapshot.project.meta.id)).length;
  await storage.beginProjection();
  await writeFile(join(root, '.ziegel/project.json'), '{"meta":');
  await writeFile(join(root, 'notes/ideas.md'), 'Stale note\n');
  const temporary = 'notes/.ziegel-f0c9fb44-6e28-4a6b-82f9-130ab9e6986a';
  await writeFile(join(root, temporary), 'Interrupted staging');
  const reopened = await manager.openRecent(snapshot.project.meta.id);
  expect(reopened.project.meta.name).toBe('Local Sync');
  expect(await readFile(join(root, 'notes/ideas.md'), 'utf8')).toBe(
    'Durable note\n',
  );
  expect(await storage.hasProjectionJournal()).toBe(false);
  await expect(readFile(join(root, temporary))).rejects.toThrow();
  await Bun.sleep(230);
  expect(await storage.listOutbox(snapshot.project.meta.id)).toHaveLength(
    count,
  );
});

test('ingests external text and structural edits, keeps empty folders, and ignores projections', async () => {
  const source = await manager.addSource({
    title: 'A Paper',
    tags: ['original'],
  });
  const collection = await manager.addCollection({
    name: 'Original collection',
  });
  await manager.createNote('notes/ideas.md', 'first middle last\n');
  await manager.createTypstFile('typst/main.typ', '= Old heading\n');
  await manager.createTypstFolder('typst/chapters');
  const snapshot = await enable();
  const remote = await textReplica('notes/ideas.md');
  const before = remote.versionVector();
  const last = remote.text.getCursor('first middle '.length);
  remote.text.insert('first middle '.length, 'remote ');
  const note = join(root, 'notes/ideas.md');
  const typst = join(root, 'typst/main.typ');
  const sourcePath = join(root, `.ziegel/sources/${source.id}.json`);
  const projectPath = join(root, '.ziegel/project.json');
  const metadata = JSON.parse(await readFile(projectPath, 'utf8'));
  metadata.collections = [{ ...collection, name: 'External collection' }];
  await Promise.all([
    writeFile(note, 'FIRST middle last\n'),
    writeFile(typst, '= New heading\n'),
    writeFile(sourcePath, JSON.stringify({ ...source, tags: ['external'] })),
    writeFile(projectPath, JSON.stringify(metadata)),
    writeFile(join(root, 'typst/data.csv'), 'x,y\n1,2\n'),
    rm(join(root, 'typst/chapters'), { recursive: true }),
  ]);
  await active().applyRemoteTextUpdate(
    manager,
    remote.docId,
    remote.exportUpdates(before),
  );
  await until(async () => {
    const project = (await manager.getActiveProject())?.project;
    return (
      project?.sources[0]?.tags[0] === 'external' &&
      project.collections[0]?.name === 'External collection' &&
      (await storage.loadProjectedHashes()).files['typst/data.csv']?.kind ===
        'blob' &&
      (await textReplica('typst/main.typ')).text.toString() ===
        '= New heading\n'
    );
  });
  expect(await readFile(note, 'utf8')).toBe('FIRST middle remote last\n');
  expect(
    projectMetadata(active().meta).entries.some(
      (entry) => entry.path === 'typst/chapters',
    ),
  ).toBe(true);
  const after = await textReplica('notes/ideas.md');
  expect(last && after.loro.getCursorPos(last).offset).toBeGreaterThanOrEqual(
    'FIRST middle '.length,
  );
  const count = (await storage.listOutbox(snapshot.project.meta.id)).length;
  await Bun.sleep(300);
  expect(await storage.listOutbox(snapshot.project.meta.id)).toHaveLength(
    count,
  );

  // A complete edit made while closed is ingested on the next open.
  await manager.closeProject();
  await writeFile(note, 'FIRST middle remote last\nOffline paragraph\n');
  await manager.openProject(root);
  expect((await textReplica('notes/ideas.md')).text.toString()).toEndWith(
    'Offline paragraph\n',
  );
});

for (const worktree of [false, true]) {
  test(`pauses before enqueueing another branch's files (${worktree ? 'worktree' : 'standard Git repository'})`, async () => {
    const gitDir = worktree
      ? join(scratch, 'worktree-admin')
      : join(root, '.git');
    await mkdir(gitDir);
    if (worktree)
      await writeFile(join(root, '.git'), 'gitdir: ../worktree-admin\n');
    const head = join(gitDir, 'HEAD');
    await writeFile(head, 'ref: refs/heads/main\n');
    await manager.createNote('notes/ideas.md', 'main branch\n');
    const snapshot = await enable();
    const count = (await storage.listOutbox(snapshot.project.meta.id)).length;
    const indexLock = join(gitDir, 'index.lock');
    await writeFile(indexLock, '');
    await writeFile(join(root, 'notes/ideas.md'), 'other branch\n');
    await Bun.sleep(280);
    expect(await storage.listOutbox(snapshot.project.meta.id)).toHaveLength(
      count,
    );
    const lock = join(dirname(head), 'HEAD.lock');
    await writeFile(lock, 'ref: refs/heads/other\n');
    await rename(lock, head);
    await rm(indexLock);
    await until(() =>
      events.some(({ type }) => type === 'git-branch-switched'),
    );
    expect(events).toContainEqual({
      type: 'git-branch-switched',
      projectId: snapshot.project.meta.id,
      previous: 'ref: refs/heads/main',
      next: 'ref: refs/heads/other',
    });
    expect(active().canPush).toBe(false);
    expect((await storage.loadConfig())?.paused).toBe(true);
    await Bun.sleep(250);
    expect(await storage.listOutbox(snapshot.project.meta.id)).toHaveLength(
      count,
    );
    expect((await textReplica('notes/ideas.md')).text.toString()).toBe(
      'main branch\n',
    );
  });
}

test('originating highlight edits are targeted and remote highlight and text updates apply independently', async () => {
  const localFilePath = join(scratch, 'highlight.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const source = await manager.addSource({ localFilePath, title: 'A Paper' });
  const { path } = await manager.ensureLinkedNote(source.id);
  const input = {
    attachmentSha256: source.attachment?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 3,
      rects: [{ x: 0.1, y: 0.1, width: 0.3, height: 0.1 }],
    },
    text: 'A portion of the text',
    color: 'amber',
  } satisfies HighlightInput;
  const later = await manager.addHighlight(source.id, input);
  const snapshot = await enable();
  const cloneRoot = join(scratch, 'second-project');
  await cp(root, cloneRoot, { recursive: true });
  const second = createManager('second-registry');
  await second.manager.openProject(cloneRoot);
  const secondSession = second.sync.session;
  if (!secondSession) throw new Error('Missing second session');
  const docId = textAt(path);
  const noteBefore = await readFile(join(root, path), 'utf8');
  const initialCount = (
    await secondSession.storage.listOutbox(snapshot.project.meta.id)
  ).length;
  const beforeMeta = active().meta.versionVector();
  const beforeText = (await textReplica(path)).versionVector();
  const mutations: string[] = [];
  second.manager.addMutationObserver({
    onProjectMutation(event) {
      mutations.push(event.type);
    },
  });
  const highlight = await manager.addHighlight(source.id, {
    ...input,
    anchor: { ...input.anchor, page: 1 },
    text: 'An earlier portion of the text',
  });
  const firstDoc = await textReplica(path);
  const orderedNote = firstDoc.text.toString();
  expect(orderedNote).toBe(await readFile(join(root, path), 'utf8'));
  expect(orderedNote.match(/<!-- ziegel:hl:[^ ]+ -->/g)).toEqual([
    `<!-- ziegel:hl:${highlight.id} -->`,
    `<!-- ziegel:hl:${later.id} -->`,
  ]);
  await secondSession.applyRemoteMetaUpdate(
    second.manager,
    active().meta.exportUpdates(beforeMeta),
  );
  expect(
    (await second.manager.getActiveProject())?.project.sources[0]?.highlights,
  ).toEqual(expect.arrayContaining([later, highlight]));
  expect(await readFile(join(cloneRoot, path), 'utf8')).toBe(noteBefore);
  await secondSession.applyRemoteTextUpdate(
    second.manager,
    docId,
    firstDoc.exportUpdates(beforeText),
  );
  expect(await readFile(join(cloneRoot, path), 'utf8')).toBe(
    firstDoc.text.toString(),
  );
  await Bun.sleep(220);
  expect(mutations).toEqual([]);
  expect(
    await secondSession.storage.listOutbox(snapshot.project.meta.id),
  ).toHaveLength(initialCount);
});

test('preserves document identity through Typst moves and only deletes previously projected paths', async () => {
  await manager.createTypstFile('typst/old/main.typ', '= chapter\n');
  await enable();
  const id = textAt('typst/old/main.typ');
  await manager.moveTypstEntry('typst/old', 'typst/moved');
  expect(textAt('typst/moved/main.typ')).toBe(id);
  const remote = replica();
  const entry = projectMetadata(remote).entries.find(
    (node) => node.path === 'typst/moved',
  );
  const folder = entry && nodeAt(remote, entry.docId);
  if (!folder) throw new Error('Missing moved folder');
  const unrelated = join(root, 'typst/moved/.git');
  await writeFile(unrelated, 'unrelated user data\n');
  remote.deleteManifestEntry(folder);
  await active().applyRemoteMetaUpdate(manager, remote.exportUpdates());
  await expect(readFile(join(root, 'typst/moved/main.typ'))).rejects.toThrow();
  expect(await readFile(unrelated, 'utf8')).toBe('unrelated user data\n');
});

test('higher remote schema fences ProjectManager writes and survives reopening', async () => {
  await manager.createNote('notes/ideas.md', 'Original\n');
  await enable();
  const remote = replica();
  remote.meta.set('appSchemaVersion', APP_SCHEMA_VERSION + 1);
  remote.setProjectMeta({ name: 'Future project' });
  await active().applyRemoteMetaUpdate(manager, remote.exportUpdates());
  await expect(
    manager.writeNote('notes/ideas.md', 'Forbidden'),
  ).rejects.toThrow('read-only');
  await expect(manager.renameProject('Forbidden')).rejects.toThrow('read-only');
  expect(await readFile(join(root, 'notes/ideas.md'), 'utf8')).toBe(
    'Original\n',
  );
  await manager.closeProject();
  await manager.openProject(root);
  await expect(manager.createTypstFolder('typst/forbidden')).rejects.toThrow(
    'read-only',
  );
  expect(
    (await storage.loadDocument('', META_DOC_ID))?.snapshot.byteLength,
  ).toBeGreaterThan(0);
});

test('reconciles offline duplicate sources and citekey collisions during remote projection', async () => {
  const original = await manager.addSource({ title: 'A Repeated Paper' });
  const { path } = await manager.ensureLinkedNote(original.id);
  await manager.writeNote(path, 'Existing observations');
  const snapshot = await enable();
  const remote = replica();
  const notes = remote.manifest
    .roots()
    .find((node) => node.data.get('name') === 'notes');
  if (!notes) throw new Error('Missing notes root');

  const duplicate = new TextCrdtDoc('duplicate-note');
  duplicate.text.insert(0, 'Offline observations');
  remote.createManifestEntry(
    { name: 'duplicate.md', kind: 'text', docId: duplicate.docId },
    notes.id,
  );
  await active().applyRemoteTextUpdate(
    manager,
    duplicate.docId,
    duplicate.exportUpdates(),
  );
  remote.setSource({
    ...original,
    id: '0-duplicate',
    citekey: 'duplicate2026',
    notePath: 'notes/duplicate.md',
  });
  remote.setSourceDocuments('0-duplicate', { noteDocId: duplicate.docId });
  for (const [id, title] of [
    ['collision-a', 'A Distinct Paper'],
    ['collision-b', 'An Unrelated Paper'],
  ]) {
    remote.setSource({ ...original, id, title, citekey: 'same2026' });
  }
  const count = (await storage.listOutbox(snapshot.project.meta.id)).length;
  await active().applyRemoteMetaUpdate(manager, remote.exportUpdates());

  const sources = (await manager.getActiveProject())?.project.sources ?? [];
  expect(sources.map((source) => source.id).sort()).toEqual([
    '0-duplicate',
    'collision-a',
    'collision-b',
  ]);
  expect(sources.find(({ id }) => id === 'collision-b')?.citekey).toBe(
    'same2026b',
  );
  expect(await readFile(join(root, 'notes/duplicate.md'), 'utf8')).toBe(
    'Offline observations\n\nExisting observations',
  );
  await expect(readFile(join(root, path))).rejects.toThrow();
  expect(events).toContainEqual({
    type: 'citekey-collision',
    projectId: snapshot.project.meta.id,
    sourceId: 'collision-b',
    previous: 'same2026',
    next: 'same2026b',
  });
  expect(
    (await storage.listOutbox(snapshot.project.meta.id)).length,
  ).toBeGreaterThan(count);
});

test('missing references.bib does not erase offline note edits, empty text files project, and unlinked highlights stay unlinked', async () => {
  const localFilePath = join(scratch, 'highlight.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const source = await manager.addSource({
    localFilePath,
    title: 'Regression Study',
  });
  const highlight = await manager.addHighlight(source.id, {
    attachmentSha256: source.attachment?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 1,
      rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
    },
    text: 'Quoted text',
    color: 'amber',
  });
  const notePath = `notes/${source.citekey}.md`;
  // Unlink the highlight block from the note, then edit the PDF highlight.
  await manager.writeNote(notePath, '# Custom Note\n\nManual text only.\n');
  await manager.updateHighlight(source.id, highlight.id, {
    annotation: 'Updated on PDF only',
  });
  expect(await readFile(join(root, notePath), 'utf8')).toBe(
    '# Custom Note\n\nManual text only.\n',
  );

  // Enable sync, create an empty Typst file, close, delete references.bib + edit note offline.
  await enable();
  await manager.createTypstFile('typst/empty.typ', '');
  const emptyDocId = projectMetadata(active().meta).entries.find(
    (entry) => entry.path === 'typst/empty.typ',
  )?.docId;
  expect(emptyDocId).toBeDefined();
  expect(await active().exportTextSnapshot(emptyDocId as string)).toBeDefined();

  await manager.closeProject();
  await rm(join(root, 'references.bib'));
  await writeFile(
    join(root, notePath),
    '# Custom Note\n\nOffline edit preserved.\n',
  );
  await manager.openProject(root);
  expect(await readFile(join(root, notePath), 'utf8')).toContain(
    'Offline edit preserved.',
  );
  expect(await readFile(join(root, 'references.bib'), 'utf8')).toContain(
    source.citekey,
  );
  expect(await readFile(join(root, 'typst/empty.typ'), 'utf8')).toBe('');
});

test('scoped crash recovery repairs only journaled paths and preserves unrelated offline edits', async () => {
  await manager.createNote('notes/a.md', 'Original A\n');
  await manager.createNote('notes/b.md', 'Original B\n');
  const snapshot = await enable();
  await manager.closeProject();
  const hashes = await storage.loadProjectedHashes();
  await storage.beginProjection({
    files: {
      'notes/a.md': {
        previous: hashes.files['notes/a.md']?.sha256,
        next: '0'.repeat(64),
      },
    },
  });
  await writeFile(join(root, 'notes/b.md'), 'Offline edit to B\n');
  await manager.openRecent(snapshot.project.meta.id);
  expect(await readFile(join(root, 'notes/a.md'), 'utf8')).toBe('Original A\n');
  expect(await readFile(join(root, 'notes/b.md'), 'utf8')).toBe(
    'Offline edit to B\n',
  );
  expect((await textReplica('notes/b.md')).text.toString()).toBe(
    'Offline edit to B\n',
  );
  expect(await storage.hasProjectionJournal()).toBe(false);
});

test('duplicate-source reconciliation rewrites highlight links in an inherited retained note', async () => {
  const localFilePath = join(scratch, 'highlight.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const losing = await manager.addSource({
    localFilePath,
    title: 'Shared Study',
    doi: '10.1000/inherited-note',
  });
  const hl = await manager.addHighlight(losing.id, {
    attachmentSha256: losing.attachment?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 2,
      rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
    },
    text: 'Key finding',
    color: 'amber',
  });
  const { path } = await manager.ensureLinkedNote(losing.id);
  await enable();
  const remote = replica();
  // Winning source has lexicographically smaller ID and NO notePath, so it inherits `path`.
  remote.setSource({
    ...losing,
    id: '000-winner',
    citekey: 'winner2026',
    notePath: undefined,
  });
  await active().applyRemoteMetaUpdate(manager, remote.exportUpdates());
  const content = await readFile(join(root, path), 'utf8');
  expect(content).toContain(`ziegel://source/000-winner?hl=${hl.id}`);
  expect(content).not.toContain(`ziegel://source/${losing.id}?`);
});

test('registers a snapshot blob before publishing its source and removes the last detached reference', async () => {
  await enable();
  const file = join(scratch, 'observation.html');
  await writeFile(
    file,
    '<!doctype html><title>Observation</title><p>Field notes</p>',
  );
  const result = await manager.importAttachmentFromPath(file);
  if (result.status !== 'imported' || !result.source.attachment)
    throw new Error('Expected a new snapshot source with an attachment');
  const { attachment } = result.source;
  const source = await manager.updateSource(result.source.id, {
    doi: '10.1234/first',
  });
  const initial = projectMetadata(active().meta);
  const entry = initial.entries.find(({ path }) => path === attachment.path);
  expect(
    initial.project.sources.find(({ id }) => id === source.id)?.attachment,
  ).toEqual(attachment);
  expect(entry).toMatchObject({ kind: 'blob', blobId: attachment.sha256 });
  if (!entry) throw new Error('Expected a manifest entry');
  expect(await readFile(await storage.blobPath(attachment.sha256))).toEqual(
    await readFile(join(root, attachment.path)),
  );

  const remote = replica();
  const secondId = 'second-snapshot-source';
  remote.setSource({
    ...source,
    id: secondId,
    title: 'Second snapshot source',
    citekey: 'secondSnapshot',
    doi: '10.1234/second',
  });
  remote.setSourceDocuments(secondId, { attachmentDocId: entry.docId });
  await active().applyRemoteMetaUpdate(manager, remote.exportUpdates());

  await manager.detachAttachment(source.id);
  const shared = projectMetadata(active().meta);
  expect(
    shared.project.sources.find(({ id }) => id === secondId)?.attachment,
  ).toEqual(attachment);
  expect(shared.entries.some(({ docId }) => docId === entry.docId)).toBe(true);

  await manager.detachAttachment(secondId);
  const detached = projectMetadata(active().meta);
  expect(
    detached.project.sources.find(({ id }) => id === secondId)?.attachment,
  ).toBeUndefined();
  expect(detached.entries.some(({ path }) => path === attachment.path)).toBe(
    false,
  );
});

test('stores editor images as synced blobs before writing a reference', async () => {
  await enable();
  const note = await manager.createNote('notes/draft.md', '# Draft\n');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH1sAAAAASUVORK5CYII=',
    'base64',
  );
  await expect(
    manager.importNoteImage(note.path, 'plot.jpg', new Uint8Array()),
  ).rejects.toThrow('Provide a PNG');
  const first = await manager.importNoteImage(note.path, 'plot.jpg', png);
  const second = await manager.importNoteImage(note.path, 'plot.jpg', png);
  await manager.createTypstFolder('typst/chapters');
  const chapter = await manager.createTypstFile(
    'typst/chapters/intro.typ',
    '= Intro',
  );
  const clipboard = await manager.importTypstImage(chapter.path, png);
  expect(clipboard).toMatch(/^typst\/chapters\/clipboard-image-.*\.png$/);
  expect(await manager.readTypstAsset(clipboard)).toEqual(new Uint8Array(png));
  expect(await manager.readTypstFile(chapter.path)).toBe('= Intro');
  expect(first).toMatch(/^notes\/assets\/plot-.*\.png$/);
  expect(second).not.toBe(first);
  expect(await manager.readNoteImage(first)).toEqual(new Uint8Array(png));
  expect(await manager.readNote(note.path)).toBe('# Draft\n');
  for (const path of [first, second, clipboard]) {
    expect(
      projectMetadata(active().meta).entries.find(
        (entry) => entry.path === path,
      ),
    ).toMatchObject({
      kind: 'blob',
      sizeBytes: png.length,
    });
  }
});

test('deleting a source removes its linked note from the CRDT manifest and renaming a linked note preserves its docId', async () => {
  await enable();
  const source = await manager.addSource({ title: 'Synced Paper' });
  const { path: originalPath } = await manager.ensureLinkedNote(source.id);
  const before = projectMetadata(active().meta).entries.find(
    ({ path }) => path === originalPath,
  );
  if (!before) throw new Error('Expected linked note entry');

  await manager.renameNote(originalPath, 'notes/renamed-linked.md');
  const afterRename = projectMetadata(active().meta);
  expect(
    afterRename.entries.find(({ path }) => path === 'notes/renamed-linked.md')
      ?.docId,
  ).toBe(before.docId);
  expect(
    afterRename.project.sources.find(({ id }) => id === source.id)?.notePath,
  ).toBe('notes/renamed-linked.md');

  await manager.deleteSource(source.id);
  const afterDelete = projectMetadata(active().meta);
  expect(
    afterDelete.entries.some(({ path }) => path === 'notes/renamed-linked.md'),
  ).toBe(false);
  expect(afterDelete.project.sources.some(({ id }) => id === source.id)).toBe(
    false,
  );
});

test('remaps local read state to the sharing user on live bootstrap and merges per-user readBy edits', async () => {
  const source = await manager.addSource({ title: 'Collaborative Paper' });
  await manager.setSourceRead(source.id, true, 'local');
  const activeProject = await manager.getActiveProject();
  if (!activeProject) throw new Error('Expected active project');
  await storage.saveConfig(config);

  // Simulate shareActiveProject(): getAuthor returns undefined until active,
  // so the authenticated userId is passed explicitly as bootstrapAuthorId.
  const { session, data: projected } = await sync.start(
    storage,
    config,
    'user-alice',
  );
  await manager.applySyncProjection(activeProject.project.meta.id, {
    data: projected,
  });

  expect(
    (await manager.getActiveProject())?.project.sources.find(
      ({ id }) => id === source.id,
    )?.readBy,
  ).toEqual(['user-alice']);
  expect(
    projectMetadata(session.meta).project.sources.find(
      ({ id }) => id === source.id,
    )?.readBy,
  ).toEqual(['user-alice']);

  // Remote collaborator Bob marks the same paper read independently.
  const remote = new MetaCrdtDoc();
  remote.import(session.meta.exportSnapshot());
  remote.setSourceReadBy(source.id, 'user-bob', true);
  await session.applyRemoteMetaUpdate(
    manager,
    remote.exportUpdates(session.meta.versionVector()),
  );
  expect(
    projectMetadata(session.meta).project.sources.find(
      ({ id }) => id === source.id,
    )?.readBy,
  ).toEqual(['user-alice', 'user-bob']);
  expect(
    (await manager.getActiveProject())?.project.sources.find(
      ({ id }) => id === source.id,
    )?.readBy,
  ).toEqual(['user-alice', 'user-bob']);
});
