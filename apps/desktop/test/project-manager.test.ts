import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ProjectManager,
  slugifyProjectName,
} from '../src/main/project-manager';
import { SettingsStore } from '../src/main/settings-store';
import type { NoteUpdatedEvent, ProjectUpdatedEvent } from '../src/shared/ipc';

let scratch: string;
let root: string;
let registryDir: string;
let manager: ProjectManager;
let noteEvents: NoteUpdatedEvent[];

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'maple-project-test-'));
  root = join(scratch, 'project');
  registryDir = join(scratch, 'registry');
  noteEvents = [];
  manager = new ProjectManager({
    registryDir,
    onNoteUpdated: (event) => noteEvents.push(event),
  });
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

test('creates and reopens a portable project with collections, unique citekeys, and current BibTeX', async () => {
  const snapshot = await manager.createProject(root, 'Research');
  expect(snapshot.project.meta.name).toBe('Research');
  expect(snapshot.typstFiles.map(({ path }) => path)).toEqual([
    'typst/main.typ',
  ]);
  expect(await manager.readTypstFile('typst/main.typ')).toContain(
    '#bibliography("../references.bib")',
  );

  const collection = await manager.addCollection({ name: 'Methods' });
  const localPdfPath = join(scratch, 'original.pdf');
  await writeFile(localPdfPath, '%PDF-1.7\n');
  const input = {
    title: 'The Maple Study',
    authors: [{ first: 'Ada', last: 'Smith' }],
    year: '2024',
    collectionIds: [collection.id],
  };
  const [source, second] = await Promise.all([
    manager.addSource({ ...input, localPdfPath }),
    manager.addSource(input),
  ]);
  expect(source.citekey).toBe('smith2024maple');
  expect(second.citekey).toBe('smith2024maplea');
  expect(
    new TextDecoder().decode((await manager.readPdf(source.id)) ?? undefined),
  ).toBe('%PDF-1.7\n');

  await manager.updateSource(source.id, { title: 'Updated title' });
  const bib = await readFile(join(root, 'references.bib'), 'utf8');
  expect(bib).toContain('@misc{smith2024maple,');
  expect(bib).toContain('title = {{Updated title}}');
  expect(bib).toContain('@misc{smith2024maplea,');
  await manager.deleteSource(second.id);
  expect(await readFile(join(root, 'references.bib'), 'utf8')).not.toContain(
    'smith2024maplea',
  );

  const revived = new ProjectManager({ registryDir });
  expect(await revived.listRecentProjects()).toMatchObject([
    { name: 'Research', path: root },
  ]);
  expect(
    (await revived.openRecent(snapshot.project.meta.id)).project.sources,
  ).toMatchObject([{ id: source.id, collectionIds: [collection.id] }]);
});

test('opens a linked note before highlighting and preserves it on repeated opens', async () => {
  const snapshot = await manager.createProject(root, 'Research');
  const source = await manager.addSource({ title: 'Maple Study' });
  const path = `notes/${source.citekey}.md`;
  const [first, second] = await Promise.all([
    manager.ensureLinkedNote(source.id),
    manager.ensureLinkedNote(source.id),
  ]);
  expect(first).toEqual(second);
  expect(first).toMatchObject({
    path,
    source: { id: source.id, notePath: path },
  });
  expect(noteEvents).toHaveLength(1);
  expect(await manager.readNote(path)).toContain('# Maple Study');

  await manager.writeNote(path, '# My notes\n');
  const reopened = new ProjectManager({ registryDir });
  expect(
    (await reopened.openRecent(snapshot.project.meta.id)).notes,
  ).toMatchObject([{ path, sourceId: source.id }]);
  expect(await reopened.ensureLinkedNote(source.id)).toEqual(second);
  expect(await reopened.readNote(path)).toBe('# My notes\n');
});

test('creates a linked note and syncs highlight edits while preserving prose', async () => {
  await manager.createProject(root, 'Research');
  const source = await manager.addSource({ title: 'Maple Study' });
  const relative = `notes/${source.citekey}.md`;
  expect((await manager.getActiveProject())?.notes).toEqual([]);
  const highlight = await manager.addHighlight(source.id, {
    page: 2,
    text: 'A result worth keeping',
    color: 'amber',
    rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
  });
  const original = await manager.readNote(relative);
  expect(original).toContain('> A result worth keeping');
  expect(original).toContain(
    `maple://source/${source.id}?page=2&hl=${highlight.id}`,
  );
  expect((await manager.listNotes())[0]).toMatchObject({
    path: relative,
    sourceId: source.id,
  });

  await manager.writeNote(
    relative,
    `${original}\n## Analysis\n\nMy own interpretation.\n`,
  );
  await manager.updateHighlight(source.id, highlight.id, {
    text: 'A revised result',
    annotation: 'Compare with Figure 1.',
  });
  const updated = await manager.readNote(relative);
  expect(updated).toContain('> A revised result');
  expect(updated).toContain('Compare with Figure 1.');
  expect(updated).not.toContain('A result worth keeping');
  expect(updated).toContain('## Analysis\n\nMy own interpretation.');

  await manager.deleteHighlight(source.id, highlight.id);
  const final = await manager.readNote(relative);
  expect(final).not.toContain('maple:hl:');
  expect(final).toContain('## Analysis\n\nMy own interpretation.');
  expect(noteEvents.at(-1)).toMatchObject({ path: relative, content: final });
});

test('rejects traversal, wrong document types, and symlinks outside the project', async () => {
  await manager.createProject(root, 'Research');
  const outside = join(scratch, 'outside.md');
  await writeFile(outside, 'Outside');
  await symlink(outside, join(root, 'notes', 'escape.md'));
  await symlink(
    scratch,
    join(root, 'notes', 'alias'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  await expect(manager.readNote('notes/../../outside.md')).rejects.toThrow(
    'Invalid project path',
  );
  await expect(manager.createNote(outside)).rejects.toThrow(
    'Invalid project path',
  );
  await expect(
    manager.createTypstFile('typst\\..\\outside.typ'),
  ).rejects.toThrow('Invalid project path');
  await expect(manager.createTypstFile('notes/manuscript.typ')).rejects.toThrow(
    'Invalid project path',
  );
  await expect(manager.readNote('notes/escape.md')).rejects.toThrow(
    'Symbolic links',
  );
  await expect(manager.createNote('notes/alias/new.md')).rejects.toThrow(
    'Symbolic links',
  );
  expect(await readFile(outside, 'utf8')).toBe('Outside');
});

test('keeps the current source and bibliography when a PDF download fails', async () => {
  await manager.createProject(root, 'Research');
  await expect(
    manager.addSource({ title: 'Bad URL', pdfUrl: 'file:///research.pdf' }),
  ).rejects.toThrow('HTTP or HTTPS');
  expect((await manager.getActiveProject())?.project.sources).toEqual([]);
  expect(await readFile(join(root, 'references.bib'), 'utf8')).not.toContain(
    'Bad URL',
  );
});

test('autosaves documents without touching metadata and caches note summaries by mtime', async () => {
  await manager.createProject(root, 'Research');
  const source = await manager.addSource({ title: 'Paper' });
  const path = `notes/${source.citekey}.md`;
  const metadata = join(root, '.maple/project.json');
  const metadataBefore = await readFile(metadata, 'utf8');
  await manager.createNote(path, '# Original');
  const linkedMetadata = await readFile(metadata, 'utf8');
  expect(linkedMetadata).not.toBe(metadataBefore);
  expect((await manager.getActiveProject())?.project.sources[0].notePath).toBe(
    path,
  );

  const updates: ProjectUpdatedEvent[] = [];
  const unsubscribe = manager.addListener({
    onProjectUpdated: (event) => updates.push(event),
  });
  const sentinel = new Date('2020-01-01');
  await utimes(metadata, sentinel, sentinel);
  await manager.writeTypstFile('typst/main.typ', '= Autosaved');
  await manager.writeNote(path, '# Autosaved');
  expect(await readFile(metadata, 'utf8')).toBe(linkedMetadata);
  expect((await stat(metadata)).mtimeMs).toBe(sentinel.getTime());
  expect(updates).toHaveLength(2);
  expect(updates[1].snapshot?.notes[0].title).toBe('Autosaved');

  // Hold the mtime fixed while replacing bytes to distinguish a cache hit from a read.
  const note = join(root, path);
  await utimes(note, sentinel, sentinel);
  expect((await manager.listNotes())[0].title).toBe('Autosaved');
  await writeFile(note, '# Changed externally');
  await utimes(note, sentinel, sentinel);
  expect((await manager.listNotes())[0].title).toBe('Autosaved');
  await utimes(note, sentinel, new Date('2020-01-02'));
  expect((await manager.listNotes())[0].title).toBe('Changed externally');
  unsubscribe();
  await manager.deleteNote(path);
  expect(updates).toHaveLength(2);
});

test('creates, discovers and resolves managed projects independently of recents', async () => {
  const managedDir = join(scratch, 'managed');
  const projects = new ProjectManager({
    registryDir,
    getProjectsDir: () => managedDir,
  });
  const first = await projects.createManagedProject('  Étude n° 2  ');
  const source = await projects.addSource({ title: 'Managed paper' });
  const second = await projects.createManagedProject('Étude n° 2');
  const third = await projects.createManagedProject('Étude n° 2');
  expect([first.path, second.path, third.path]).toEqual(
    ['etude-n-2', 'etude-n-2-2', 'etude-n-2-3'].map((slug) =>
      join(managedDir, slug),
    ),
  );
  expect(slugifyProjectName('森林')).toBe('project');
  expect(slugifyProjectName('a'.repeat(100))).toHaveLength(64);
  expect((await stat(join(first.path, 'sources'))).isDirectory()).toBe(true);
  expect((await stat(join(first.path, 'notes'))).isDirectory()).toBe(true);
  expect(await readFile(join(first.path, 'typst/main.typ'), 'utf8')).toContain(
    'bibliography',
  );
  expect(await readFile(join(first.path, 'references.bib'), 'utf8')).toContain(
    source.citekey,
  );
  const custom = await projects.createProject(root, 'Custom');
  const customSource = await projects.addSource({ title: 'Custom paper' });
  expect(await projects.listRecentProjects()).toContainEqual(
    expect.objectContaining({ id: custom.project.meta.id, managed: false }),
  );
  await projects.closeProject();
  expect(await projects.listProjectSources(custom.project.meta.id)).toEqual([
    customSource,
  ]);
  await rm(join(registryDir, 'recent-projects.json'));
  expect(await projects.listRecentProjects()).toHaveLength(3);
  expect(
    (await projects.listRecentProjects()).every(({ managed }) => managed),
  ).toBe(true);
  expect(await projects.listProjectSources(first.project.meta.id)).toEqual([
    source,
  ]);
  expect(
    (await projects.getConnectorStatus('test')).projects.map(({ id }) => id),
  ).toContain(first.project.meta.id);
  expect((await projects.openRecent(first.project.meta.id)).path).toBe(
    first.path,
  );
  await projects.deleteProject(second.project.meta.id, async (path) => {
    await rm(path, { recursive: true });
    return true;
  });
  await rm(first.path, { recursive: true });
  expect((await projects.listRecentProjects()).map(({ id }) => id)).toEqual([
    third.project.meta.id,
  ]);
});

test('reconciles a managed move with the recent timestamp through a symlinked root', async () => {
  const projectsDir = join(scratch, 'managed');
  const alias = join(scratch, 'alias');
  const projects = new ProjectManager({
    registryDir,
    getProjectsDir: () => `${alias}/`,
  });
  const creator = new ProjectManager({
    registryDir,
    getProjectsDir: () => projectsDir,
  });
  const created = await creator.createManagedProject('Original');
  await creator.closeProject();
  await symlink(
    projectsDir,
    alias,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const [recent] = await projects.listRecentProjects();
  const destination = join(projectsDir, 'moved');
  await rename(created.path, destination);
  const metadata = join(destination, '.maple/project.json');
  await writeFile(
    metadata,
    JSON.stringify({
      ...created.project,
      meta: { ...created.project.meta, name: 'Moved' },
    }),
  );
  expect(await projects.listRecentProjects()).toEqual([
    { ...recent, path: destination, name: 'Moved', managed: true },
  ]);
  expect((await projects.openRecent(created.project.meta.id)).path).toBe(
    destination,
  );
});

test('settings persist the projects folder alongside independent Nosco updates', async () => {
  const settings = new SettingsStore(registryDir);
  await Promise.all([
    settings.update({ projectsDir: root }),
    settings.update({ noscoBinaryPath: '/nosco', noscoModelsPath: '/models' }),
  ]);
  const reopened = new SettingsStore(registryDir);
  expect(await reopened.get()).toEqual({
    projectsDir: root,
    noscoBinaryPath: '/nosco',
    noscoModelsPath: '/models',
  });
  await reopened.update({ projectsDir: undefined });
  expect(await settings.get()).toEqual({
    projectsDir: undefined,
    noscoBinaryPath: '/nosco',
    noscoModelsPath: '/models',
  });
});

test('edits citation keys and tags with atomic updates to the bibliography and linked note', async () => {
  const project = await manager.createProject(root, 'Research');
  const source = await manager.addSource({
    title: 'Original title',
    year: '2025',
  });
  const other = await manager.addSource({ title: 'Another source' });
  const { path } = await manager.ensureLinkedNote(source.id);
  await manager.writeNote(
    path,
    `# My notes\n\n2025 · @${source.citekey}\n\nProse citing @${source.citekey}.\n`,
  );
  const oldMarkdown = await manager.readNote(path);
  const oldBibliography = await readFile(join(root, 'references.bib'), 'utf8');
  for (const citekey of ['', '-paper', 'a b']) {
    await expect(manager.updateSource(source.id, { citekey })).rejects.toThrow(
      'Citation key must start',
    );
  }
  await expect(
    manager.updateSource(source.id, { citekey: other.citekey }),
  ).rejects.toThrow('already in use');
  expect(await manager.readNote(path)).toBe(oldMarkdown);
  expect(await readFile(join(root, 'references.bib'), 'utf8')).toBe(
    oldBibliography,
  );

  const edited = await manager.updateSource(source.id, {
    title: 'Revised title',
    year: '2026',
    authors: [{ first: 'Ada', last: 'Example' }],
    citekey: '  ada:paper.v2  ',
    tags: ['methods', 'reading'],
  });
  expect(edited).toMatchObject({
    citekey: 'ada:paper.v2',
    tags: ['methods', 'reading'],
    notePath: path,
  });
  const content =
    '# My notes\n\nAda Example · 2026 · @ada:paper.v2\n\nProse citing @ada:paper.v2.\n';
  expect(await manager.readNote(path)).toBe(content);
  expect(noteEvents.at(-1)).toEqual({
    projectId: project.project.meta.id,
    path,
    content,
  });
  const bib = await readFile(join(root, 'references.bib'), 'utf8');
  expect(bib).toContain('{ada:paper.v2,');
  expect(bib).toContain('keywords = {methods, reading}');
  expect(bib).not.toContain(`{${source.citekey},`);
});
