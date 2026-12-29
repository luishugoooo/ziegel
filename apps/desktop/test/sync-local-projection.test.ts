import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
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
import { DatabaseSync } from 'node:sqlite';
import {
  createEmptyCanvasFile,
  parseCanvasFile,
  serializeCanvasFile,
} from '@ziegel/canvas';
import {
  appendAttachment,
  formatHighlightEmbed,
  type SourceHighlight,
  UnsupportedWorkspaceVersionError,
} from '@ziegel/shared';
import {
  APP_SCHEMA_VERSION,
  CanvasCrdtDoc,
  MetaCrdtDoc,
  projectMetadata,
  TextCrdtDoc,
} from '@ziegel/sync-core';
import { META_DOC_ID } from '@ziegel-app/sync-protocol';
import {
  type DiskSyncConfig,
  DiskSyncStorage,
  installLocalSync,
  type LocalSyncEvent,
  LocalSyncSession,
} from '../src/main/sync';
import { diffSource, ManifestEditor } from '../src/main/sync/metadata';
import { WorkspaceManager } from '../src/main/workspace-manager';
import type { HighlightInput } from '../src/shared/ipc';

const config = {
  remoteWorkspaceId: 'remote-workspace',
  endpointUrl: 'https://sync.example.test',
  role: 'owner',
  blobPolicy: 'lazy',
} as const;

let scratch: string;
let root: string;
let manager: WorkspaceManager;
let sync: ReturnType<typeof installLocalSync>;
let storage: DiskSyncStorage;
let events: LocalSyncEvent[];
let cleanups: Array<() => Promise<void>>;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-local-sync-'));
  root = join(scratch, 'workspace');
  events = [];
  cleanups = [];
  ({ manager, sync } = createManager('registry'));
  storage = new DiskSyncStorage(root);
  await manager.createWorkspace(root, 'Local Sync');
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await storage.close();
  await rm(scratch, { recursive: true, force: true });
});

function createManager(registry: string) {
  const registryDir = join(scratch, registry);
  const manager = new WorkspaceManager({
    registryDir,
  });
  const sync = installLocalSync(manager, (event) => events.push(event));
  cleanups.push(async () => {
    await manager.closeWorkspace();
    await sync.dispose();
  });
  return { manager, sync };
}

async function enable(syncConfig: DiskSyncConfig = config) {
  await manager.closeWorkspace();
  await storage.saveConfig(syncConfig);
  return manager.openWorkspace(root);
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

test('stores distinct document IDs and preserves ordered outbox across restart', async () => {
  await expect(readFile(join(root, '.ziegel/sync/state.db'))).rejects.toThrow();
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
        payload: new TextCrdtDoc(docId).exportUpdates(),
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
  await reopened.close();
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
    .ensureMergeableMap('../workspace')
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

test('repairs an interrupted projection before parsing WorkspaceManager metadata or starting the watcher', async () => {
  await manager.createNote('notes/ideas.md', 'Durable note\n');
  const snapshot = await enable();
  await manager.closeWorkspace();
  const count = (await storage.listOutbox(snapshot.workspace.meta.id)).length;
  const interrupted = {
    '.ziegel/workspace.json': '{"meta":',
    'notes/ideas.md': 'Stale note\n',
  };
  await storage.beginProjection({
    files: Object.fromEntries(
      Object.entries(interrupted).map(([path, bytes]) => [
        path,
        { next: createHash('sha256').update(bytes).digest('hex') },
      ]),
    ),
  });
  for (const [path, bytes] of Object.entries(interrupted))
    await writeFile(join(root, path), bytes);
  const temporary = 'notes/.ziegel-f0c9fb44-6e28-4a6b-82f9-130ab9e6986a';
  await writeFile(join(root, temporary), 'Interrupted staging');
  const reopened = await manager.openRecent(snapshot.workspace.meta.id);
  expect(reopened.workspace.meta.name).toBe('Local Sync');
  expect(await readFile(join(root, 'notes/ideas.md'), 'utf8')).toBe(
    'Durable note\n',
  );
  expect(await storage.hasProjectionJournal()).toBe(false);
  await expect(readFile(join(root, temporary))).rejects.toThrow();
  await Bun.sleep(230);
  expect(await storage.listOutbox(snapshot.workspace.meta.id)).toHaveLength(
    count,
  );
});

test('canvas disk edits remove observed cards and preserve concurrent remote additions and moves', async () => {
  const path = 'notes/ideas.zcanvas';
  const absolute = join(root, path);
  const original = createEmptyCanvasFile({ id: 'ideas' });
  const card = {
    kind: 'highlight' as const,
    id: 'first',
    highlightId: 'h',
    x: 10,
    y: 30,
    width: 250,
    z: 0,
  };
  original.items.push(card, { ...card, id: 'second', z: 1 });
  await writeFile(absolute, serializeCanvasFile(original));
  await enable();
  const id = textAt(path);
  const remote = new CanvasCrdtDoc(id);
  const snapshot = await active().exportTextSnapshot(id);
  if (!snapshot) throw new Error('Missing canvas');
  remote.import(snapshot);
  const before = remote.versionVector();
  try {
    remote.moveItem('second', { x: 75, y: 80, width: 350 });
    remote.upsertItem({ ...card, id: 'third', z: 2 });
    await writeFile(
      absolute,
      serializeCanvasFile({ ...original, items: original.items.slice(1) }),
    );
    await active().applyRemoteTextUpdate(
      manager,
      id,
      remote.exportUpdates(before),
    );
    await until(async () => {
      const file = parseCanvasFile(await readFile(absolute, 'utf8'));
      return (
        file.items.length === 2 &&
        file.items[0].x === 75 &&
        file.items[1].id === 'third'
      );
    });
    expect(parseCanvasFile(await readFile(absolute, 'utf8')).items[0].id).toBe(
      'second',
    );
  } finally {
    before.free();
    remote.free();
  }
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
  const workspacePath = join(root, '.ziegel/workspace.json');
  const metadata = JSON.parse(await readFile(workspacePath, 'utf8'));
  metadata.collections = [{ ...collection, name: 'External collection' }];
  await Promise.all([
    writeFile(note, 'FIRST middle last\n'),
    writeFile(typst, '= New heading\n'),
    writeFile(sourcePath, JSON.stringify({ ...source, tags: ['external'] })),
    writeFile(workspacePath, JSON.stringify(metadata)),
    writeFile(join(root, 'typst/data.csv'), 'x,y\n1,2\n'),
    rm(join(root, 'typst/chapters'), { recursive: true }),
  ]);
  await active().applyRemoteTextUpdate(
    manager,
    remote.docId,
    remote.exportUpdates(before),
  );
  await until(async () => {
    const workspace = (await manager.getActiveWorkspace())?.workspace;
    return (
      workspace?.sources[0]?.tags[0] === 'external' &&
      workspace.collections[0]?.name === 'External collection' &&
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
  const count = (await storage.listOutbox(snapshot.workspace.meta.id)).length;
  await Bun.sleep(300);
  expect(await storage.listOutbox(snapshot.workspace.meta.id)).toHaveLength(
    count,
  );

  // A complete edit made while closed is ingested on the next open.
  await manager.closeWorkspace();
  await writeFile(note, 'FIRST middle remote last\nOffline paragraph\n');
  await manager.openWorkspace(root);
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
    const count = (await storage.listOutbox(snapshot.workspace.meta.id)).length;
    const indexLock = join(gitDir, 'index.lock');
    await writeFile(indexLock, '');
    await writeFile(join(root, 'notes/ideas.md'), 'other branch\n');
    await Bun.sleep(280);
    expect(await storage.listOutbox(snapshot.workspace.meta.id)).toHaveLength(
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
      workspaceId: snapshot.workspace.meta.id,
      previous: 'ref: refs/heads/main',
      next: 'ref: refs/heads/other',
    });
    expect(active().canPush).toBe(false);
    expect((await storage.loadConfig())?.paused).toBe(true);
    await Bun.sleep(250);
    expect(await storage.listOutbox(snapshot.workspace.meta.id)).toHaveLength(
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
  const input = {
    attachmentSha256: source.attachments[0]?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 3,
      rects: [{ x: 0.1, y: 0.1, width: 0.3, height: 0.1 }],
    },
    text: 'A portion of the text',
    color: 'amber',
  } satisfies HighlightInput;
  const later = await manager.addHighlight(source.id, input);
  const { path } = await manager.createNote(
    'notes/reading.md',
    formatHighlightEmbed(later.id),
  );
  const snapshot = await enable();
  const cloneRoot = join(scratch, 'second-workspace');
  await cp(root, cloneRoot, { recursive: true });
  const second = createManager('second-registry');
  await second.manager.openWorkspace(cloneRoot);
  const secondSession = second.sync.session;
  if (!secondSession) throw new Error('Missing second session');
  const docId = textAt(path);
  const noteBefore = await readFile(join(root, path), 'utf8');
  const initialCount = (
    await secondSession.storage.listOutbox(snapshot.workspace.meta.id)
  ).length;
  const beforeMeta = active().meta.versionVector();
  const beforeText = (await textReplica(path)).versionVector();
  const mutations: string[] = [];
  second.manager.addMutationObserver({
    onWorkspaceMutation(event) {
      mutations.push(event.type);
    },
  });
  const highlight = await manager.addHighlight(source.id, {
    ...input,
    anchor: { ...input.anchor, page: 1 },
    text: 'An earlier portion of the text',
    section: undefined,
  });
  expect((await textReplica(path)).text.toString()).toBe(noteBefore);
  await manager.writeNote(
    path,
    `${noteBefore}\n\n${formatHighlightEmbed(highlight.id)}`,
  );
  const firstDoc = await textReplica(path);
  await secondSession.applyRemoteMetaUpdate(
    second.manager,
    active().meta.exportUpdates(beforeMeta),
  );
  expect(
    (await second.manager.getActiveWorkspace())?.workspace.sources[0]
      ?.highlights,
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
    await secondSession.storage.listOutbox(snapshot.workspace.meta.id),
  ).toHaveLength(initialCount);
});

test('reopening a synced workspace preserves highlights with omitted undefined fields and rejects null fields', async () => {
  const localFilePath = join(scratch, 'highlight.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const source = await manager.addSource({ localFilePath, title: 'A Paper' });
  const { path } = await manager.createNote('notes/Review.md', '# Review');
  const highlight = {
    id: 'clean-highlight',
    sourceId: source.id,
    attachmentSha256: source.attachments[0]?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 3,
      rects: [{ x: 0.1, y: 0.1, width: 0.3, height: 0.1 }],
    },
    text: 'A portion of the text',
    annotation: 'Keep this comment',
    color: 'amber',
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
  } satisfies SourceHighlight;
  const embed = formatHighlightEmbed(highlight.id);
  await manager.writeNote(path, `${embed}\n`);
  await enable();
  const next = replica();
  next.setHighlight({
    ...highlight,
    anchor: { ...highlight.anchor, continuations: undefined },
    section: undefined,
    author: undefined,
  });
  next.highlights.set('corrupt-null', {
    ...highlight,
    id: 'corrupt-null',
    section: null,
  });
  await manager.closeWorkspace();
  const record = await storage.loadDocument('', META_DOC_ID);
  if (!record) throw new Error('Missing durable metadata');
  await storage.saveDocument('', META_DOC_ID, {
    ...record,
    snapshot: next.exportSnapshot(),
  });
  next.free();

  const reopened = await manager.openWorkspace(root);
  expect(reopened.workspace.sources[0].highlights).toEqual([highlight]);
  expect(await readFile(join(root, path), 'utf8')).toContain(embed);

  await manager.updateHighlight(source.id, highlight.id, { color: 'sage' });
  const sourceFile = await readFile(
    join(root, `.ziegel/sources/${source.id}.json`),
    'utf8',
  );
  expect(JSON.parse(sourceFile).highlights).toEqual([
    { ...highlight, color: 'sage', updatedAt: expect.any(String) },
  ]);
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

test('higher remote schema fences WorkspaceManager writes and survives reopening', async () => {
  await manager.createNote('notes/ideas.md', 'Original\n');
  await enable();
  const remote = replica();
  remote.meta.set('appSchemaVersion', APP_SCHEMA_VERSION + 1);
  remote.setWorkspaceMeta({ name: 'Future workspace' });
  await active().applyRemoteMetaUpdate(manager, remote.exportUpdates());
  await expect(
    manager.writeNote('notes/ideas.md', 'Forbidden'),
  ).rejects.toThrow('read-only');
  await expect(manager.renameWorkspace('Forbidden')).rejects.toThrow(
    'read-only',
  );
  expect(await readFile(join(root, 'notes/ideas.md'), 'utf8')).toBe(
    'Original\n',
  );
  await manager.closeWorkspace();
  await manager.openWorkspace(root);
  await expect(manager.createTypstFolder('typst/forbidden')).rejects.toThrow(
    'read-only',
  );
  expect(
    (await storage.loadDocument('', META_DOC_ID))?.snapshot.byteLength,
  ).toBeGreaterThan(0);
});

test('preserves offline duplicate sources and note histories while disambiguating citekeys', async () => {
  const original = await manager.addSource({ title: 'A Repeated Paper' });
  const { path } = await manager.createNote('notes/Review.md', '# Review');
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
    citekey: original.citekey,
  });
  for (const [id, title] of [
    ['collision-a', 'A Distinct Paper'],
    ['collision-b', 'An Unrelated Paper'],
  ]) {
    remote.setSource({ ...original, id, title, citekey: 'same2026' });
  }
  const count = (await storage.listOutbox(snapshot.workspace.meta.id)).length;
  await active().applyRemoteMetaUpdate(manager, remote.exportUpdates());

  const sources = (await manager.getActiveWorkspace())?.workspace.sources ?? [];
  expect(sources.map((source) => source.id).sort()).toEqual(
    ['0-duplicate', 'collision-a', 'collision-b', original.id].sort(),
  );
  expect(sources.find(({ id }) => id === 'collision-b')?.citekey).toBe(
    'same2026a',
  );
  expect(sources.find(({ id }) => id === original.id)?.citekey).toBe(
    `${original.citekey}a`,
  );
  expect(await readFile(join(root, 'notes/duplicate.md'), 'utf8')).toBe(
    'Offline observations',
  );
  expect(await readFile(join(root, path), 'utf8')).toBe(
    'Existing observations',
  );
  expect(await active().exportTextSnapshot(duplicate.docId)).toEqual(
    duplicate.exportSnapshot(),
  );
  expect(events).toContainEqual({
    type: 'citekey-collision',
    workspaceId: snapshot.workspace.meta.id,
    sourceId: 'collision-b',
    previous: 'same2026',
    next: 'same2026a',
  });
  expect(
    (await storage.listOutbox(snapshot.workspace.meta.id)).length,
  ).toBeGreaterThan(count);
});

test('missing references.bib does not erase offline note edits, empty text files workspace, and highlights never populate notes', async () => {
  const localFilePath = join(scratch, 'highlight.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const source = await manager.addSource({
    localFilePath,
    title: 'Regression Study',
  });
  const highlight = await manager.addHighlight(source.id, {
    attachmentSha256: source.attachments[0]?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 1,
      rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
    },
    text: 'Quoted text',
    color: 'amber',
  });
  const notePath = `notes/${source.citekey}.md`;
  await manager.createNote(notePath, '# Custom Note\n\nManual text only.\n');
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

  await manager.closeWorkspace();
  await rm(join(root, 'references.bib'), { force: true });
  await writeFile(
    join(root, notePath),
    '# Custom Note\n\nOffline edit preserved.\n',
  );
  await manager.openWorkspace(root);
  expect(await readFile(join(root, notePath), 'utf8')).toContain(
    'Offline edit preserved.',
  );
  expect(await manager.deriveBibliography()).toContain(source.citekey);
  expect(await readFile(join(root, 'typst/empty.typ'), 'utf8')).toBe('');
});

test('scoped crash recovery repairs only journaled paths and preserves unrelated offline edits', async () => {
  await manager.createNote('notes/a.md', 'Original A\n');
  await manager.createNote('notes/b.md', 'Original B\n');
  const snapshot = await enable();
  await manager.closeWorkspace();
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
  await manager.openRecent(snapshot.workspace.meta.id);
  expect(await readFile(join(root, 'notes/a.md'), 'utf8')).toBe('Original A\n');
  expect(await readFile(join(root, 'notes/b.md'), 'utf8')).toBe(
    'Offline edit to B\n',
  );
  expect((await textReplica('notes/b.md')).text.toString()).toBe(
    'Offline edit to B\n',
  );
  expect(await storage.hasProjectionJournal()).toBe(false);
});

test('offline duplicates retain the original source highlight links', async () => {
  const localFilePath = join(scratch, 'highlight.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const losing = await manager.addSource({
    localFilePath,
    title: 'Shared Study',
    doi: '10.1000/inherited-note',
  });
  const hl = await manager.addHighlight(losing.id, {
    attachmentSha256: losing.attachments[0]?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 2,
      rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
    },
    text: 'Key finding',
    color: 'amber',
  });
  const { path } = await manager.createNote(
    'notes/findings.md',
    formatHighlightEmbed(hl.id),
  );
  await enable();
  const remote = replica();
  remote.setSource({
    ...losing,
    id: '000-winner',
    citekey: 'winner2026',
  });
  await active().applyRemoteMetaUpdate(manager, remote.exportUpdates());
  const content = await readFile(join(root, path), 'utf8');
  expect(content).toContain(`![[hl:${hl.id}]]`);
  expect(
    (await manager.getActiveWorkspace())?.workspace.sources.find(
      ({ id }) => id === losing.id,
    )?.highlights,
  ).toContainEqual(hl);
});

test('registers a snapshot blob before publishing its source and removes the last detached reference', async () => {
  await enable();
  const file = join(scratch, 'observation.html');
  await writeFile(
    file,
    '<!doctype html><title>Observation</title><p>Field notes</p>',
  );
  const result = await manager.importAttachmentFromPath(file);
  if (result.status !== 'imported' || !result.source.attachments[0])
    throw new Error('Expected a new snapshot source with an attachment');
  const [attachment] = result.source.attachments;
  const upload = (await storage.listOutbox(active().workspaceId)).at(-1);
  expect(upload?.blobIds).toEqual([attachment.sha256]);
  await manager.renameWorkspace('Renamed workspace with attachment');
  const rename = (await storage.listOutbox(active().workspaceId)).at(-1);
  expect(rename?.blobIds).toEqual([]);
  expect(rename?.clientOpId).not.toBe(upload?.clientOpId);
  const source = await manager.updateSource(result.source.id, {
    doi: '10.1234/first',
  });
  const initial = projectMetadata(active().meta);
  const entry = initial.entries.find(({ path }) => path === attachment.path);
  expect(
    initial.workspace.sources.find(({ id }) => id === source.id)?.attachments,
  ).toEqual([attachment]);
  expect(entry).toMatchObject({ kind: 'blob', blobId: attachment.sha256 });
  if (!entry) throw new Error('Expected a manifest entry');
  expect(await readFile(await storage.blobPath(attachment.sha256))).toEqual(
    await readFile(join(root, attachment.path)),
  );

  const remote = replica();
  const secondId = 'second-snapshot-source';
  remote.setSource(
    {
      ...source,
      id: secondId,
      title: 'Second snapshot source',
      citekey: 'secondSnapshot',
      doi: '10.1234/second',
    },
    entry.docId,
  );
  await active().applyRemoteMetaUpdate(manager, remote.exportUpdates());

  await manager.detachAttachment(source.id);
  const shared = projectMetadata(active().meta);
  expect(
    shared.workspace.sources.find(({ id }) => id === source.id)?.attachments,
  ).toEqual([]);
  expect(
    shared.workspace.sources.find(({ id }) => id === secondId)?.attachments,
  ).toEqual([attachment]);
  expect(shared.entries.some(({ docId }) => docId === entry.docId)).toBe(true);

  await manager.detachAttachment(secondId);
  const detached = projectMetadata(active().meta);
  expect(
    detached.workspace.sources.find(({ id }) => id === secondId)?.attachments,
  ).toEqual([]);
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
  expect(clipboard).toBe('typst/chapters/assets/image-1.png');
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

test('a synced note preserves its docId across rename and source deletion', async () => {
  await enable();
  const source = await manager.addSource({ title: 'Synced Paper' });
  const { path: originalPath } = await manager.createNote(
    'notes/paper.md',
    `[@${source.citekey}]`,
  );
  const before = projectMetadata(active().meta).entries.find(
    ({ path }) => path === originalPath,
  );
  if (!before) throw new Error('Expected note entry');

  await manager.renameNote(originalPath, 'notes/renamed.md');
  const afterRename = projectMetadata(active().meta);
  expect(
    afterRename.entries.find(({ path }) => path === 'notes/renamed.md')?.docId,
  ).toBe(before.docId);

  await manager.deleteSource(source.id);
  const afterDelete = projectMetadata(active().meta);
  expect(
    afterDelete.entries.some(({ path }) => path === 'notes/renamed.md'),
  ).toBe(true);
  expect(afterDelete.workspace.sources.some(({ id }) => id === source.id)).toBe(
    false,
  );
});

test('remaps local read state to the sharing user on live bootstrap and merges per-user readBy edits', async () => {
  const source = await manager.addSource({ title: 'Collaborative Paper' });
  await manager.setSourceRead(source.id, true, 'local');
  const activeWorkspace = await manager.getActiveWorkspace();
  if (!activeWorkspace) throw new Error('Expected active workspace');
  await storage.saveConfig(config);

  // Simulate shareActiveWorkspace(): getAuthor returns undefined until active,
  // so the authenticated userId is passed explicitly as bootstrapAuthorId.
  const { session, data: projected } = await sync.start(
    storage,
    config,
    'user-alice',
  );
  await manager.applySyncProjection(activeWorkspace.workspace.meta.id, {
    data: projected,
  });

  expect(
    (await manager.getActiveWorkspace())?.workspace.sources.find(
      ({ id }) => id === source.id,
    )?.readBy,
  ).toEqual(['user-alice']);
  expect(
    projectMetadata(session.meta).workspace.sources.find(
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
    projectMetadata(session.meta).workspace.sources.find(
      ({ id }) => id === source.id,
    )?.readBy,
  ).toEqual(['user-alice', 'user-bob']);
  expect(
    (await manager.getActiveWorkspace())?.workspace.sources.find(
      ({ id }) => id === source.id,
    )?.readBy,
  ).toEqual(['user-alice', 'user-bob']);
});

test('rolls back both document checkpoints, the outbox batch and dirty paths on a partial SQL failure', async () => {
  await storage.saveConfig(config);
  const sqlite = new DatabaseSync(join(root, '.ziegel/sync/state.db'));
  sqlite.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON outbox WHEN NEW.op_id = 'second'
    BEGIN SELECT RAISE(ABORT, 'second operation rejected'); END;`);
  const first = new TextCrdtDoc('first');
  first.text.insert(0, 'First');
  const second = new TextCrdtDoc('second');
  second.text.insert(0, 'Second');
  const docs = new Map(
    [first, second].map((doc) => [
      doc.docId,
      { seq: 0, snapshot: doc.exportSnapshot() },
    ]),
  );
  const entries = [first, second].map((doc) => ({
    docId: doc.docId,
    clientOpId: doc.docId,
    payload: doc.exportUpdates(),
  }));
  const dirty = [{ path: 'notes/first.md' }, { path: 'notes/second.md' }];
  await expect(storage.commit(docs, entries, dirty)).rejects.toThrow(
    'needs recovery',
  );
  await storage.close();

  const reopened = new DiskSyncStorage(root);
  expect(await reopened.listOutbox('p')).toEqual([]);
  expect(await reopened.dirtyPaths()).toEqual(new Map());
  for (const id of docs.keys())
    expect(await reopened.loadDocument('p', id)).toBeUndefined();
  sqlite.exec('DROP TRIGGER fail_second');
  sqlite.close();
  await reopened.commit(docs, entries, dirty);
  await reopened.close();
  expect((await storage.listOutbox('p')).map(({ docId }) => docId)).toEqual([
    'first',
    'second',
  ]);
  expect([...(await storage.dirtyPaths())].map(([path]) => path)).toEqual(
    dirty.map(({ path }) => path),
  );
  for (const id of docs.keys())
    expect(await storage.loadDocument('p', id)).toMatchObject(
      docs.get(id) ?? {},
    );
});

test('preserves an external edit made after the projector prepares a replacement', async () => {
  const path = 'notes/race.md';
  await manager.createNote(path, 'Heading\nBody\n');
  await enable();
  const remote = await textReplica(path);
  const from = remote.versionVector();
  remote.text.insert(0, 'Remote\n');

  const session = active();
  const original = session.storage.beginProjection.bind(session.storage);
  session.storage.beginProjection = async (journal) => {
    await original(journal);
    await writeFile(join(root, path), 'Heading\nBody\nExternal\n');
  };
  try {
    await expect(
      session.applyRemoteTextUpdate(
        manager,
        remote.docId,
        remote.exportUpdates(from),
      ),
    ).rejects.toThrow('Local file conflicts');
    expect(await readFile(join(root, path), 'utf8')).toBe(
      'Heading\nBody\nExternal\n',
    );
    expect((await session.storage.dirtyPaths()).has(path)).toBe(true);
  } finally {
    session.storage.beginProjection = original;
  }
  await manager.applySyncProjection(session.workspaceId, () =>
    session.workspaceCachedBlobs(),
  );
  expect(await readFile(join(root, path), 'utf8')).toBe(
    'Remote\nHeading\nBody\nExternal\n',
  );
});

test('merges a newer disk save from the frontier of an ingested edit', async () => {
  const path = 'notes/ingestion-race.md';
  await manager.createNote(path, 'Heading\nBody\n');
  await enable();
  const mirror = await textReplica(path);
  const from = mirror.versionVector();
  mirror.text.insert(0, 'Mirror\n');

  const session = active();
  const commit = session.storage.commit.bind(session.storage);
  let injected = false;
  session.storage.commit = async (...args) => {
    await commit(...args);
    if (injected) return;
    injected = true;
    await writeFile(join(root, path), 'Heading\nUpdated body\nFollow-up\n');
  };
  try {
    await writeFile(join(root, path), 'Heading\nUpdated body\n');
    await session.applyLocalMirrorDelta(
      manager,
      mirror.docId,
      mirror.exportUpdates(from),
    );
    expect(await readFile(join(root, path), 'utf8')).toBe(
      'Mirror\nHeading\nUpdated body\nFollow-up\n',
    );
  } finally {
    session.storage.commit = commit;
    from.free();
  }
});

test('refuses to unlink a workspace with an unreadable outbox operation', async () => {
  await storage.saveConfig(config);
  const path = join(root, '.ziegel/sync/state.db');
  const db = new DatabaseSync(path);
  db.prepare(
    'INSERT INTO outbox (doc_id, op_id, update_blob, blob_deps_json) VALUES (?, ?, ?, ?)',
  ).run(Buffer.from('note', 'utf16le'), 'unsent', Uint8Array.of(1), '[]');
  db.close();
  await expect(storage.unlink()).rejects.toThrow('Sync state needs recovery');
  expect(await storage.loadConfig()).toEqual(config);
  expect(await readFile(path)).toBeInstanceOf(Buffer);
});

test('scope confirmed blob uploads by linked remote and history generation across reopen', async () => {
  const hash = 'a'.repeat(64);
  await storage.confirmUpload('workspace-one', 'generation-one', hash);
  await storage.close();
  expect(
    await storage.hasUploaded('workspace-one', 'generation-one', hash),
  ).toBe(true);
  expect(
    await storage.hasUploaded('workspace-one', 'generation-two', hash),
  ).toBe(false);
  expect(
    await storage.hasUploaded('workspace-two', 'generation-one', hash),
  ).toBe(false);
});

test('commits Wire v2 cursor and dirty intent together, and preserves the cursor through local edits', async () => {
  const path = 'notes/cursor.md';
  await manager.createNote(path, 'Initial\n');
  await enable();
  const remote = await textReplica(path);
  const from = remote.versionVector();
  remote.text.insert(0, 'Remote\n');

  const session = active();
  const generation = {
    historyGeneration: 'server-generation',
    role: 'owner',
  } as const;
  await session.commitRemote(remote.docId, undefined, {
    ...generation,
    seq: 0,
    resetHistory: true,
  });
  const sql = new DatabaseSync(join(root, '.ziegel/sync/state.db'));
  sql.exec(`CREATE TRIGGER fail_projection BEFORE INSERT ON projection_state
    BEGIN SELECT RAISE(ABORT, 'intent rejected'); END;`);
  const payload = remote.exportUpdates(from);
  const frame = { ...generation, seq: 1, payload };
  await expect(
    session.commitRemote(remote.docId, payload, frame),
  ).rejects.toThrow('needs recovery');
  expect(await storage.loadCursor(remote.docId)).toEqual({
    historyGeneration: generation.historyGeneration,
    seq: 0,
  });
  expect((await textReplica(path)).text.toString()).toBe('Initial\n');
  sql.exec('DROP TRIGGER fail_projection');
  sql.close();

  await session.commitRemote(remote.docId, payload, frame);
  expect(await storage.loadCursor(remote.docId)).toEqual({
    historyGeneration: generation.historyGeneration,
    seq: 1,
  });
  expect((await storage.dirtyPaths()).has(path)).toBe(true);
  await manager.writeNote(path, 'Local\nRemote\nInitial\n');
  expect((await storage.loadCursor(remote.docId))?.seq).toBe(1);

  await session.commitRemote(remote.docId, undefined, {
    historyGeneration: 'restored-generation',
    role: 'owner',
    seq: 0,
    resetHistory: true,
  });
  const recovered = await storage.loadDocument('local', remote.docId);
  expect(recovered).toMatchObject({
    seq: 0,
    historyGeneration: 'restored-generation',
  });
  const preserved = new TextCrdtDoc(remote.docId);
  preserved.import(recovered?.recoverySnapshot ?? new Uint8Array());
  expect(preserved.text.toString()).toBe('Local\nRemote\nInitial\n');
  const activeAfterReset = new TextCrdtDoc(remote.docId);
  activeAfterReset.import(recovered?.snapshot ?? new Uint8Array());
  expect(activeAfterReset.text.toString()).toBe('');
  from.free();
});

test('a rejected linked SQLite commit leaves disk, the workspace revision, and in-memory state unchanged', async () => {
  await enable();
  const note = await manager.createNote('notes/authority.md', '# Before');
  const before = await manager.getActiveWorkspace();
  const changed: string[] = [];
  const stop = manager.addListener({
    onWorkspaceChange: (event) => changed.push(event.kind),
  });
  const failure = spyOn(active().storage, 'commit').mockImplementationOnce(
    async () => {
      throw new Error('SQLite write failed');
    },
  );
  try {
    await expect(manager.writeNote(note.path, '# Rejected')).rejects.toThrow(
      'SQLite write failed',
    );
    expect(await readFile(join(root, note.path), 'utf8')).toBe('# Before');
    expect(await manager.getActiveWorkspace()).toEqual(before);
    expect(changed).toEqual([]);
    await manager.writeNote(note.path, '# Retried');
    expect(await readFile(join(root, note.path), 'utf8')).toBe('# Retried');
    expect(changed).toEqual(['delta']);
  } finally {
    failure.mockRestore();
    stop();
  }
});

for (const linked of [false, true]) {
  test(`merges source metadata, highlights, collections, and note content (${linked ? 'synced' : 'plain'})`, async () => {
    if (linked) await enable();
    const collection = await manager.addCollection({
      name: 'Merged collection',
    });
    const pdf = join(scratch, 'merge.pdf');
    await writeFile(pdf, '%PDF-1.7\n');
    const target = await manager.addSource({
      title: 'Preferred title',
      doi: '10.1234/merge',
    });
    const duplicate = await manager.addSource({
      title: 'Duplicate title',
      doi: '10.1234/merge',
      authors: [{ kind: 'person', first: 'Ada', last: 'Lovelace' }],
      abstract: 'Merged abstract',
      collectionIds: [collection.id],
      localFilePath: pdf,
    });
    const primary = await manager.createNote(
      'notes/primary.md',
      '# Primary\n\nPrimary note body.',
    );
    const secondary = await manager.createNote(
      'notes/secondary.md',
      '# Secondary\n\nSecondary note body.',
    );
    const standalone = await manager.createNote(
      'notes/overview.md',
      `Overview cites @${duplicate.citekey} alongside @${target.citekey}.`,
    );
    await manager.createTypstFile(
      'typst/manuscript.typ',
      `#bibliography("../references.bib")\nSee @${duplicate.citekey} and #cite(<${duplicate.citekey}>).`,
    );
    const highlight = await manager.addHighlight(duplicate.id, {
      anchor: {
        kind: 'pdf',
        page: 1,
        rects: [{ x: 0.1, y: 0.1, width: 0.3, height: 0.05 }],
      },
      attachmentSha256: duplicate.attachments[0]?.sha256 ?? '',
      text: 'Preserved quotation',
      color: 'amber',
    });
    expect(await manager.findDuplicates()).toContainEqual([
      target.id,
      duplicate.id,
    ]);

    const merged = await manager.mergeSources(target.id, duplicate.id);
    expect(merged).toMatchObject({
      id: target.id,
      title: target.title,
      abstract: duplicate.abstract,
      authors: duplicate.authors,
      collectionIds: [collection.id],
      attachments: duplicate.attachments,
      highlights: [{ ...highlight, sourceId: target.id }],
    });
    expect(await manager.readNote(primary.path)).toContain(
      'Primary note body.',
    );
    expect(await manager.readNote(primary.path)).not.toContain(
      'Secondary note body.',
    );
    expect(await manager.readNote(secondary.path)).toContain(
      'Secondary note body.',
    );
    expect(await manager.readNote(standalone.path)).toBe(
      `Overview cites @${target.citekey} alongside @${target.citekey}.`,
    );
    expect(await manager.readTypstFile('typst/manuscript.typ')).toBe(
      `#bibliography("../references.bib")\nSee @${target.citekey} and #cite(<${target.citekey}>).`,
    );
    if (linked) {
      expect((await textReplica('typst/manuscript.typ')).text.toString()).toBe(
        `#bibliography("../references.bib")\nSee @${target.citekey} and #cite(<${target.citekey}>).`,
      );
      expect((await textReplica(standalone.path)).text.toString()).toBe(
        `Overview cites @${target.citekey} alongside @${target.citekey}.`,
      );
    }

    await manager.closeWorkspace();
    const reopened = await manager.openWorkspace(root);
    expect(reopened.workspace.sources).toEqual([merged]);
    expect(reopened.notes.map((n) => n.path)).toContain(secondary.path);
    await expect(
      readFile(join(root, `.ziegel/sources/${duplicate.id}.json`)),
    ).rejects.toThrow('ENOENT');
    if (linked)
      expect(projectMetadata(active().meta).workspace.sources).toEqual([
        merged,
      ]);
  });
}

test('highlight edit during delayed projection preserves concurrent peer note text', async () => {
  await enable();
  const pdf = join(scratch, 'delayed.pdf');
  await writeFile(pdf, '%PDF-1.7\nDelayed projection fixture\n');
  const source = await manager.addSource({
    title: 'Delayed Projection Paper',
    localFilePath: pdf,
  });
  const reading = await manager.createNote(
    'notes/Observations.md',
    '# Observations',
  );
  await manager.writeNote(
    reading.path,
    '# Delayed Projection Paper\n\nIntro.\n',
  );

  const docId = active().findTextDocId(reading.path);
  if (!docId) throw new Error('Expected note docId');
  const current = await active().exportTextSnapshot(docId);
  if (!current) throw new Error('Expected note snapshot');

  // Commit a peer text edit into the local replica WITHOUT projecting to disk yet.
  const peer = new TextCrdtDoc(docId);
  peer.import(current);
  const beforePeer = peer.versionVector();
  peer.text.insert(peer.text.toString().length, 'Peer sentence.\n');
  const peerDelta = peer.exportUpdates(beforePeer);
  await active().commitRemote(docId, peerDelta, {
    seq: 1,
    historyGeneration: 'gen-1',
    role: 'editor',
    payload: peerDelta,
  });

  // Disk still holds the previously materialized text (delayed projection).
  expect(await readFile(join(root, reading.path), 'utf8')).not.toContain(
    'Peer sentence.',
  );

  // A highlight edit must leave the live text replica untouched.
  const highlight = await manager.addHighlight(source.id, {
    anchor: {
      kind: 'pdf',
      page: 1,
      rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.05 }],
    },
    attachmentSha256: source.attachments[0]?.sha256 ?? '',
    text: 'Key finding',
    color: 'amber',
  });

  const text = (await textReplica(reading.path)).text.toString();
  expect(text).toContain('Peer sentence.');
  expect(text).not.toContain(highlight.id);
});

test('viewer reconnect after server restore generation resets active replica and notifies open mirrors', async () => {
  const note = await manager.createNote('notes/restored.md', 'Restored v1');
  const viewerConfig: DiskSyncConfig = {
    ...config,
    role: 'viewer',
  };
  await enable(viewerConfig);
  const docId = active().findTextDocId(note.path);
  if (!docId) throw new Error('Expected restored note docId');
  const initialSnap = await active().exportTextSnapshot(docId);
  if (!initialSnap) throw new Error('Expected initial snapshot');

  // Build server history: seq 1 is "Restored v1", seq 2 appends " + post-restore v2".
  const serverText = new TextCrdtDoc(docId);
  serverText.import(initialSnap);
  const seq1 = serverText.exportSnapshot();
  const beforeSeq2 = serverText.versionVector();
  serverText.text.insert(
    serverText.text.toString().length,
    ' + post-restore v2',
  );
  const seq2 = serverText.exportUpdates(beforeSeq2);

  // Viewer catches up to seq 2 on generation gen-1.
  await active().commitRemote(docId, seq1, {
    seq: 1,
    historyGeneration: 'gen-1',
    role: 'viewer',
    payload: seq1,
  });
  await active().commitRemote(docId, seq2, {
    seq: 2,
    historyGeneration: 'gen-1',
    role: 'viewer',
    payload: seq2,
  });
  await active().workspaceCachedBlobs();
  expect(await readFile(join(root, note.path), 'utf8')).toBe(
    'Restored v1 + post-restore v2',
  );

  // Server restores to seq 1 under generation gen-2; viewer resets and replays.
  const resets: Array<{ docId: string; delta: Uint8Array; reset?: boolean }> =
    [];
  const prevLen = events.length;
  await active().commitRemote(docId, undefined, {
    seq: 0,
    historyGeneration: 'gen-2',
    role: 'viewer',
    resetHistory: true,
  });
  await active().commitRemote(docId, seq1, {
    seq: 1,
    historyGeneration: 'gen-2',
    role: 'viewer',
    payload: seq1,
  });
  for (const event of events.slice(prevLen)) {
    if (event.type === 'text-delta' && event.docId === docId) {
      resets.push({
        docId: event.docId,
        delta: event.delta,
        reset: event.reset,
      });
    }
  }
  await active().workspaceCachedBlobs();

  expect(resets.some((entry) => entry.reset === true)).toBe(true);
  expect(await readFile(join(root, note.path), 'utf8')).toBe('Restored v1');
  // Mirror replaying the reset + subsequent delta converges to Restored v1.
  let mirror = new TextCrdtDoc(docId);
  mirror.import(serverText.exportSnapshot());
  for (const entry of resets) {
    if (entry.reset) {
      mirror = new TextCrdtDoc(docId);
      mirror.import(entry.delta);
    } else {
      mirror.import(entry.delta);
    }
  }
  expect(mirror.text.toString()).toBe('Restored v1');
});

test('external deletion of a materialized note is ingested instead of resurrected by pending remote projection', async () => {
  await enable();
  const note = await manager.createNote('notes/ext-delete.md', '# Tracked\n');
  const docId = active().findTextDocId(note.path);
  if (!docId) throw new Error('Expected tracked note docId');
  const current = await active().exportTextSnapshot(docId);
  if (!current) throw new Error('Expected tracked note snapshot');

  // Pending remote update arrives before projection runs.
  const peer = new TextCrdtDoc(docId);
  peer.import(current);
  const before = peer.versionVector();
  peer.text.insert(peer.text.toString().length, 'Remote append\n');
  const delta = peer.exportUpdates(before);
  await active().commitRemote(docId, delta, {
    seq: 1,
    historyGeneration: 'gen-1',
    role: 'editor',
    payload: delta,
  });

  // User deletes the note externally right before projection executes.
  await rm(join(root, note.path));
  await active().workspaceCachedBlobs();

  // Deletion must be respected and removed from manifest, not overwritten back onto disk.
  await expect(readFile(join(root, note.path), 'utf8')).rejects.toThrow(
    'ENOENT',
  );
  expect(active().findTextDocId(note.path)).toBeUndefined();
});

test('sync tracks each attachment across primary changes, rename, and removal', async () => {
  await enable();
  const file = join(scratch, 'first.pdf');
  const supplement = join(scratch, 'second.pdf');
  await writeFile(file, '%PDF-1.7\nA');
  await writeFile(supplement, '%PDF-1.7\nB');
  const source = await manager.addSource({
    title: 'Multiple',
    localFilePath: file,
  });
  const added = await manager.attachFile(source.id, supplement);
  const extra = added.attachments[1];
  if (!extra) throw new Error('Missing attachment');
  const projected = () =>
    projectMetadata(active().meta).workspace.sources.find(
      (entry) => entry.id === source.id,
    );
  expect(projected()?.attachments).toEqual([source.attachments[0], extra]);
  await manager.changeAttachment(source.id, extra.sha256, 'primary');
  await manager.changeAttachment(
    source.id,
    extra.sha256,
    'rename',
    'Supplement',
  );
  expect(projected()?.attachments).toEqual([
    { ...extra, name: 'Supplement' },
    source.attachments[0],
  ]);
  await manager.detachAttachment(source.id, source.attachments[0]?.sha256);
  expect(projected()?.attachments).toEqual([{ ...extra, name: 'Supplement' }]);
  expect(projectMetadata(active().meta).warnings).toEqual([]);
});

test('adding a PDF to a snapshot-only source automatically promotes the PDF to primary across sync', async () => {
  await enable();
  const snapFile = join(scratch, 'article.html');
  const pdfFile = join(scratch, 'paper.pdf');
  await writeFile(
    snapFile,
    '<!doctype html><title>Article</title><p>Web copy</p>',
  );
  await writeFile(pdfFile, '%PDF-1.7\nFULL PAPER');
  const source = await manager.addSource({
    title: 'Snapshot First',
    localFilePath: snapFile,
  });
  const snapshot = source.attachments[0];
  if (!snapshot) throw new Error('Missing snapshot attachment');
  expect(snapshot.kind).toBe('snapshot');

  const added = await manager.attachFile(source.id, pdfFile);
  expect(added.attachments.map((file) => file.kind)).toEqual([
    'pdf',
    'snapshot',
  ]);
  expect(added.attachments[1]).toEqual(snapshot);

  const projected = projectMetadata(active().meta);
  expect(projected.warnings).toEqual([]);
  const synced = projected.workspace.sources.find(
    (entry) => entry.id === source.id,
  );
  expect(synced?.attachments).toEqual(added.attachments);
  const current = (await manager.getActiveWorkspace())?.workspace.sources.find(
    (entry) => entry.id === source.id,
  );
  expect(current?.attachments).toEqual(added.attachments);
});

test('a sync collision preserves local citations without hijacking incoming notes', async () => {
  const original = await manager.addSource({ title: 'Original' });
  const key = original.citekey;
  await manager.createNote('notes/local.md', `[@${key}, p. 2]`);
  await manager.createTypstFile('typst/local.typ', `@${key}`);
  await enable();
  const remote = replica();
  remote.setSource({ ...original, id: '0-winner', title: 'Incoming' });
  const notes = remote.manifest
    .roots()
    .find((node) => node.data.get('name') === 'notes');
  if (!notes) throw new Error('Missing notes folder');
  const incoming = new TextCrdtDoc('incoming-note');
  incoming.text.insert(0, `@${key}`);
  remote.createManifestEntry(
    { name: 'remote.md', kind: 'text', docId: incoming.docId },
    notes.id,
  );
  await active().applyRemoteTextUpdate(
    manager,
    incoming.docId,
    incoming.exportUpdates(),
  );
  await active().applyRemoteMetaUpdate(manager, remote.exportUpdates());
  expect(await manager.readNote('notes/local.md')).toBe(`[@${key}a, p. 2]`);
  expect(await manager.readNote('notes/remote.md')).toBe(`@${key}`);
  expect((await textReplica('typst/local.typ')).text.toString()).toBe(
    `@${key}a`,
  );
  await manager.updateSource(original.id, { citekey: 'newKey' });
  expect((await textReplica('notes/local.md')).text.toString()).toBe(
    '[@newKey, p. 2]',
  );
  expect((await textReplica('typst/local.typ')).text.toString()).toBe(
    '@newKey',
  );
});

test('stale title edit preserves automatic PDF promotion and detaching duplicate concurrent PDF removes all aliases', () => {
  const snapshot = {
    kind: 'snapshot' as const,
    path: 'sources/page.html',
    sha256: 'a'.repeat(64),
  };
  const pdf = {
    kind: 'pdf' as const,
    path: 'sources/paper.pdf',
    sha256: 'b'.repeat(64),
  };
  const baseSource = {
    id: 'src-1',
    title: 'Initial',
    citekey: 'init2026',
    type: 'article' as const,
    authors: [],
    tags: [],
    collectionIds: [],
    attachments: [snapshot],
    highlights: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const doc = MetaCrdtDoc.bootstrap(
    {
      meta: {
        id: 'ws',
        name: 'Workspace',
        version: 2,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      collections: [],
      noteCollections: [],
      noteCollectionIds: {},
      sources: [baseSource],
    },
    [
      { path: 'sources', kind: 'folder', docId: 'sources-root' },
      {
        path: snapshot.path,
        kind: 'blob',
        docId: 'snap-doc',
        blobId: snapshot.sha256,
      },
    ],
  );
  try {
    const old = projectMetadata(doc).workspace.sources[0];
    const promoted = structuredClone(old);
    appendAttachment(promoted, pdf);
    const editor = new ManifestEditor(doc);
    editor.ensure(pdf.path, 'blob', pdf.sha256, 1);
    diffSource(doc, editor, old, promoted);
    expect(projectMetadata(doc).workspace.sources[0].attachments).toEqual([
      pdf,
      snapshot,
    ]);

    // A stale title edit based on the pre-promotion snapshot must not demote the PDF.
    diffSource(doc, new ManifestEditor(doc), old, {
      ...old,
      title: 'Offline title edit',
    });
    const afterTitle = projectMetadata(doc).workspace.sources[0];
    expect(afterTitle.title).toBe('Offline title edit');
    expect(afterTitle.attachments).toEqual([pdf, snapshot]);

    // Simulate a second concurrent manifest docId for the same PDF hash.
    const sourcesRoot = doc.manifest
      .roots()
      .find((node) => node.data.get('name') === 'sources');
    if (!sourcesRoot) throw new Error('Missing sources root');
    doc.createManifestEntry(
      {
        docId: 'dup-pdf-doc',
        kind: 'blob',
        name: 'paper.pdf',
        blobId: pdf.sha256,
      },
      sourcesRoot.id,
    );
    doc.setAttachment(baseSource.id, 'dup-pdf-doc', pdf);

    // Detaching the PDF must remove every docId referencing its hash.
    const beforeDetach = projectMetadata(doc).workspace.sources[0];
    expect(beforeDetach.attachments).toEqual([pdf, snapshot]);
    diffSource(doc, new ManifestEditor(doc), beforeDetach, {
      ...beforeDetach,
      attachments: [snapshot],
    });
    expect(projectMetadata(doc).workspace.sources[0].attachments).toEqual([
      snapshot,
    ]);
  } finally {
    doc.free();
  }
});

test('reconcileOnStartup rejects unsupported workspace format versions instead of overwriting them', async () => {
  await enable();
  await manager.closeWorkspace();
  const workspaceJsonPath = join(root, '.ziegel/workspace.json');
  const raw = JSON.parse(await readFile(workspaceJsonPath, 'utf8'));
  raw.meta.version = 1;
  await writeFile(workspaceJsonPath, JSON.stringify(raw, null, 2));

  await expect(manager.openWorkspace(root)).rejects.toThrow(
    UnsupportedWorkspaceVersionError,
  );
  // Ensure the unsupported workspace.json was not overwritten by crash recovery.
  expect(
    JSON.parse(await readFile(workspaceJsonPath, 'utf8')).meta.version,
  ).toBe(1);
});

test('stale attachment edits neither drop unrelated filename collisions nor resurrect detached shared blobs', () => {
  const originalPdf = {
    kind: 'pdf' as const,
    path: 'sources/paper.pdf',
    sha256: 'a'.repeat(64),
  };
  const concurrentPdf = {
    kind: 'pdf' as const,
    path: 'sources/paper.pdf',
    sha256: 'b'.repeat(64),
  };
  const baseSource = {
    id: 'src-1',
    title: 'Paper',
    citekey: 'paper2026',
    type: 'article' as const,
    authors: [],
    tags: [],
    collectionIds: [],
    attachments: [originalPdf],
    highlights: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const doc = MetaCrdtDoc.bootstrap(
    {
      meta: {
        id: 'ws',
        name: 'Workspace',
        version: 2,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      collections: [],
      noteCollections: [],
      noteCollectionIds: {},
      sources: [baseSource],
    },
    [
      { path: 'sources', kind: 'folder', docId: 'sources-root' },
      {
        path: originalPdf.path,
        kind: 'blob',
        docId: 'z-orig',
        blobId: originalPdf.sha256,
      },
    ],
  );
  try {
    const staleBefore = projectMetadata(doc).workspace.sources[0];
    // Concurrent addition with a smaller docId wins 'sources/paper.pdf', suffixing original to '~z-orig'.
    const sourcesRoot = doc.manifest
      .roots()
      .find((node) => node.data.get('name') === 'sources');
    if (!sourcesRoot) throw new Error('Missing sources root');
    doc.createManifestEntry(
      {
        docId: 'a-concurrent',
        kind: 'blob',
        name: 'paper.pdf',
        blobId: concurrentPdf.sha256,
      },
      sourcesRoot.id,
    );
    doc.setAttachment('src-1', 'a-concurrent', concurrentPdf);

    // Stale detach of originalPdf must remove ONLY 'z-orig', leaving 'a-concurrent' intact.
    diffSource(doc, new ManifestEditor(doc), staleBefore, {
      ...staleBefore,
      attachments: [],
    });
    expect(
      projectMetadata(doc).workspace.sources[0].attachments.map(
        (f) => f.sha256,
      ),
    ).toEqual([concurrentPdf.sha256]);

    // Detach concurrentPdf while leaving its blob in manifest (referenced elsewhere), then apply a stale title edit.
    const withConcurrent = projectMetadata(doc).workspace.sources[0];
    doc.setAttachment('src-1', 'a-concurrent');
    expect(projectMetadata(doc).workspace.sources[0].attachments).toEqual([]);
    diffSource(doc, new ManifestEditor(doc), withConcurrent, {
      ...withConcurrent,
      title: 'Stale Title Edit',
    });
    const afterStaleTitle = projectMetadata(doc).workspace.sources[0];
    expect(afterStaleTitle.title).toBe('Stale Title Edit');
    expect(afterStaleTitle.attachments).toEqual([]);
  } finally {
    doc.free();
  }
});

test('external sync ingestion rejects duplicate highlight IDs owned by another source', async () => {
  const pdfPath = join(scratch, 'sync-dup-hl.pdf');
  await writeFile(pdfPath, '%PDF-1.7\nSync');
  const first = await manager.addSource({
    title: 'First',
    localFilePath: pdfPath,
  });
  const second = await manager.addSource({ title: 'Second' });
  const hl = await manager.addHighlight(first.id, {
    attachmentSha256: first.attachments[0].sha256,
    anchor: {
      kind: 'pdf',
      page: 1,
      rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
    },
    text: 'Quote',
    color: 'amber',
  });
  await enable();
  await manager.closeWorkspace();

  const secondPath = join(root, `.ziegel/sources/${second.id}.json`);
  const rawSecond = JSON.parse(await readFile(secondPath, 'utf8'));
  rawSecond.highlights = [{ ...hl, sourceId: second.id }];
  await writeFile(secondPath, JSON.stringify(rawSecond, null, 2));

  const reopened = await manager.openWorkspace(root);
  const firstAfter = reopened.workspace.sources.find((s) => s.id === first.id);
  const secondAfter = reopened.workspace.sources.find(
    (s) => s.id === second.id,
  );
  expect(firstAfter?.highlights.map((item) => item.id)).toEqual([hl.id]);
  expect(secondAfter?.highlights).toEqual([]);
  expect(
    events.some(
      (event) =>
        event.type === 'warning' &&
        event.warning.reason.includes(`Duplicate highlight ID: ${hl.id}`),
    ),
  ).toBe(true);
});

test('external attachment arrival retries only its pending source and removal drops the old document', async () => {
  const source = await manager.addSource({ title: 'Waiting' });
  await manager.closeWorkspace();
  const session = await LocalSyncSession.bootstrapFromDisk(
    storage,
    { ...config },
    () => {},
  );
  const json = `.ziegel/sources/${source.id}.json`;
  const content = '%PDF-1.7\nlate';
  const file = {
    kind: 'pdf',
    path: 'sources/late.pdf',
    sha256: createHash('sha256').update(content).digest('hex'),
    name: 'Late',
    pageLabels: ['i'],
  };
  const ingest = (...paths: string[]) =>
    // Drive one watcher batch at a time without depending on OS event timing.
    Reflect.get(session, 'ingestExternal').call(session, new Set(paths));
  const write = spyOn(session.meta, 'setAttachment');
  try {
    await writeFile(
      join(root, json),
      JSON.stringify({ ...source, attachments: [file] }),
    );
    await ingest(json);
    await writeFile(join(root, file.path), content);
    await ingest(file.path);
    expect(session.getProjection().workspace.sources[0].attachments).toEqual([
      file,
    ]);
    expect(write).toHaveBeenCalledTimes(1);
    await writeFile(
      join(root, json),
      JSON.stringify({ ...source, attachments: [file], title: 'New title' }),
    );
    await ingest(json);
    expect(write).toHaveBeenCalledTimes(1);
    await rm(join(root, file.path));
    await writeFile(join(root, json), JSON.stringify(source));
    await ingest(json, file.path);
    expect(session.getProjection().workspace.sources[0].attachments).toEqual(
      [],
    );
    expect(session.getProjection().warnings).toEqual([]);
  } finally {
    write.mockRestore();
    await session.close();
  }
});

test('same-path replacement and a stale page-label edit keep independent attachment metadata', async () => {
  const base = await manager.addSource({ title: 'Paper' });
  const file = {
    kind: 'pdf' as const,
    path: 'sources/paper.pdf',
    sha256: 'a'.repeat(64),
    name: 'Before',
  };
  const previous = { ...base, attachments: [file] };
  const data = (await manager.getActiveWorkspace())?.workspace;
  if (!data) throw new Error('Missing workspace');
  const doc = MetaCrdtDoc.bootstrap({ ...data, sources: [previous] }, [
    { path: file.path, kind: 'blob', docId: 'paper', blobId: file.sha256 },
  ]);
  try {
    doc.setAttachment(base.id, 'paper', { name: 'Remote' });
    const editor = new ManifestEditor(doc);
    diffSource(doc, editor, previous, {
      ...previous,
      attachments: [{ ...file, pageLabels: ['i'] }],
    });
    expect(projectMetadata(doc).workspace.sources[0].attachments).toEqual([
      { ...file, name: 'Remote', pageLabels: ['i'] },
    ]);
    editor.ensure(file.path, 'blob', 'b'.repeat(64), 15);
    diffSource(doc, editor, previous, base);
    expect(projectMetadata(doc).workspace.sources[0].attachments).toEqual([]);
    expect(projectMetadata(doc).warnings).toEqual([]);
  } finally {
    doc.free();
  }
});

test('repair defers a previously clean missing blob until the cache is populated', async () => {
  const path = 'typst/picture.png';
  const content = 'image';
  await writeFile(join(root, path), content);
  await manager.closeWorkspace();
  const session = await LocalSyncSession.bootstrapFromDisk(
    storage,
    { ...config },
    () => {},
  );
  try {
    const hash = createHash('sha256').update(content).digest('hex');
    const blob = await storage.blobPath(hash);
    await rm(join(root, path));
    await rm(blob);
    await storage.beginProjection();
    await session.reconcileOnStartup();
    expect(await storage.waitingBlobs()).toEqual([hash]);
    expect((await storage.dirtyPaths()).has(path)).toBe(false);
    await writeFile(blob, content);
    await storage.blobAvailable(hash);
    expect((await storage.dirtyPaths()).has(path)).toBe(true);
    await session.workspaceCachedBlobs();
    expect(await readFile(join(root, path), 'utf8')).toBe(content);
  } finally {
    await session.close();
  }
});

test('closing a local sync session releases its loaded documents exactly once', async () => {
  await manager.createNote('notes/close.md', 'Close');
  await manager.closeWorkspace();
  const session = await LocalSyncSession.bootstrapFromDisk(
    storage,
    { ...config },
    () => {},
  );
  const freeText = spyOn(TextCrdtDoc.prototype, 'free');
  const freeMeta = spyOn(session.meta, 'free');

  try {
    await session.close();
    await session.close();
    expect(freeMeta).toHaveBeenCalledTimes(1);
    expect(freeText).toHaveBeenCalledTimes(1);
  } finally {
    freeMeta.mockRestore();
    freeText.mockRestore();
  }
});

test('bulk bootstrap and one watcher batch enforce live source and highlight uniqueness', async () => {
  const template = await manager.addSource({ title: 'Template' });
  await manager.closeWorkspace();
  const path = (id: string) => `.ziegel/sources/${id}.json`;
  const write = (id: string, withHighlight = false) =>
    writeFile(
      join(root, path(id)),
      JSON.stringify({
        ...template,
        id,
        citekey: id,
        title: id,
        highlights: withHighlight
          ? [
              {
                id: 'shared',
                sourceId: id,
                attachmentSha256: 'a'.repeat(64),
                anchor: {
                  kind: 'pdf',
                  page: 1,
                  rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
                },
                text: 'Quote',
                color: 'amber',
                author: { id: 'ada', name: 'Ada' },
                createdAt: template.createdAt,
                updatedAt: template.updatedAt,
              },
            ]
          : [],
      }),
    );
  await Promise.all(
    Array.from({ length: 64 }, (_, i) => write(`bulk${i}`, i === 0)),
  );
  const projection = spyOn(LocalSyncSession.prototype, 'getProjection');
  const session = await LocalSyncSession.bootstrapFromDisk(
    storage,
    { ...config },
    (event) => events.push(event),
  );
  try {
    expect(projection.mock.calls.length).toBeLessThan(10);
    expect(session.getProjection().workspace.sources).toHaveLength(65);
    await rm(join(root, path('bulk0')));
    await write('BULK0', true);
    await write('conflict', true);
    await write('CONFLICT');
    await write('BULK1');
    const batch = ['BULK0', 'conflict', 'CONFLICT', 'BULK1', 'bulk0'].map(path);
    await Reflect.get(session, 'ingestExternal').call(session, new Set(batch));
    const sources = session.getProjection().workspace.sources;
    expect(sources).toHaveLength(66);
    expect(sources.find((s) => s.id === 'BULK0')?.highlights[0]?.id).toBe(
      'shared',
    );
    expect(sources.some((s) => s.id === 'CONFLICT')).toBe(true);
    const warnings = events.flatMap((event) =>
      event.type === 'warning' ? [event.warning.reason] : [],
    );
    expect(warnings).toContainEqual(
      expect.stringContaining('Duplicate source ID: BULK1'),
    );
    expect(warnings).toContainEqual(
      expect.stringContaining('Duplicate highlight ID: shared'),
    );
  } finally {
    projection.mockRestore();
    await session.close();
  }
});

test('canvas summaries, memberships, renames and deletion survive sync projection', async () => {
  const path = 'notes/Draft.zcanvas';
  const next = 'notes/Final.zcanvas';
  const file = createEmptyCanvasFile({ id: 'lab' });
  for (const id of ['one', 'two'])
    file.items.push({
      id,
      kind: 'highlight',
      z: 0,
      highlightId: 'h',
      x: 30,
      y: 20,
      width: 200,
    });
  const raw = serializeCanvasFile(file);
  await writeFile(join(root, path), raw);
  const collection = await manager.addNoteCollection({ name: 'Lab' });
  await enable();
  const docId = textAt(path);
  expect(await manager.listNotes()).toMatchObject([
    {
      path,
      kind: 'canvas',
      title: 'Draft',
      linkId: 'lab',
      highlightIds: ['h', 'h'],
    },
  ]);
  await expect(manager.writeNote(path, '# not ink')).rejects.toThrow();
  await expect(manager.renameNote(path, 'notes/Final.md')).rejects.toThrow();
  await expect(manager.readNote('notes/../Final.zcanvas')).rejects.toThrow();
  await manager.updateNoteCollections(path, [collection.id]);
  expect(await manager.renameNote(path, next)).toMatchObject({
    path: next,
    title: 'Final',
    collectionIds: [collection.id],
    highlightIds: ['h', 'h'],
  });
  expect(textAt(next)).toBe(docId);
  expect(await manager.readNote(next)).toBe(raw);
  expect(active().getProjection().workspace.noteCollectionIds[next]).toEqual([
    collection.id,
  ]);
  await manager.deleteNote(next);
  expect(await manager.listNotes()).toEqual([]);
  expect(active().getProjection().workspace.noteCollectionIds).toEqual({});
  expect(
    active()
      .getProjection()
      .entries.some((e) => e.docId === docId),
  ).toBe(false);
});
