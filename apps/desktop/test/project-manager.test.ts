import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  mkdir,
  mkdtemp,
  readdir,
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
  createNoteLinkIndex,
  formatNoteLink,
  withNoteIdentity,
} from '@ziegel/editor/markdown/syntax';
import { LEGACY_PROJECT_AGENTS_MD, PROJECT_AGENTS_MD } from '@ziegel/shared';
import {
  ProjectManager,
  slugifyProjectName,
} from '../src/main/project-manager';
import { SettingsStore } from '../src/main/settings-store';
import type { NoteUpdatedEvent, ProjectChangeEvent } from '../src/shared/ipc';

let scratch: string;
let root: string;
let registryDir: string;
let manager: ProjectManager;
let noteEvents: NoteUpdatedEvent[];

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-project-test-'));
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
  expect(snapshot.typstFiles).toEqual([]);
  expect((await stat(join(root, 'typst'))).isDirectory()).toBe(true);

  const collection = await manager.addCollection({ name: 'Methods' });
  const localFilePath = join(scratch, 'original.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const input = {
    title: 'The Ziegel Study',
    authors: [{ kind: 'person', first: 'Ada', last: 'Smith' }],
    year: '2024',
    collectionIds: [collection.id],
  };
  const [source, second] = await Promise.all([
    manager.addSource({ ...input, localFilePath }),
    manager.addSource(input),
  ]);
  expect(source.citekey).toBe('smith2024ziegel');
  expect(second.citekey).toBe('smith2024ziegela');
  expect(
    new TextDecoder().decode((await manager.readPdf(source.id)) ?? undefined),
  ).toBe('%PDF-1.7\n');

  const previousBib = await manager.deriveBibliography();
  await manager.updateSource(source.id, { title: 'Updated title' });
  expect(await readFile(join(root, 'references.bib'), 'utf8')).toBe(
    previousBib,
  );
  const bib = await manager.deriveBibliography();
  expect(bib).toContain('@misc{smith2024ziegel,');
  expect(bib).toContain('title = {{Updated title}}');
  expect(bib).toContain('@misc{smith2024ziegela,');
  await manager.deleteSource(second.id);
  expect(await manager.deriveBibliography()).not.toContain('smith2024ziegela');

  const revived = new ProjectManager({ registryDir });
  expect(await revived.listRecentProjects()).toMatchObject([
    { name: 'Research', path: root },
  ]);
  expect(
    (await revived.openRecent(snapshot.project.meta.id)).project.sources,
  ).toMatchObject([{ id: source.id, collectionIds: [collection.id] }]);
});

test('highlight lifecycle never writes Markdown, including on delete and restore', async () => {
  const snapshot = await manager.createProject(root, 'Research');
  const localFilePath = join(scratch, 'study.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const source = await manager.addSource({
    title: 'Ziegel Study',
    localFilePath,
  });
  const sha = source.attachments[0]?.sha256 ?? '';
  const relative = `notes/${source.citekey}.md`;
  expect((await manager.getActiveProject())?.notes).toEqual([]);
  const highlight = await manager.addHighlight(source.id, {
    attachmentSha256: sha,
    anchor: {
      kind: 'pdf',
      page: 2,
      rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
      continuations: [
        { page: 3, rects: [{ x: 0.1, y: 0.08, width: 0.2, height: 0.04 }] },
      ],
    },
    text: 'A result worth keeping',
    color: 'amber',
  });
  expect(await manager.listNotes()).toEqual([]);
  const original = `# Notes\n\n![[hl:${highlight.id}]]\n`;
  await manager.createNote(relative, original);
  expect((await manager.listNotes())[0].highlightIds).toEqual([highlight.id]);
  await manager.writeNote(
    relative,
    `${original}\n## Analysis\n\nMy own interpretation.\n`,
  );
  const beforeEdit = await manager.readNote(relative);
  const beforeEvents = noteEvents.length;
  const annotated = await manager.updateHighlight(source.id, highlight.id, {
    text: 'A revised result',
    annotation: 'Compare with Figure 1.',
  });
  const updated = await manager.readNote(relative);
  expect(updated).toBe(beforeEdit);
  expect(noteEvents).toHaveLength(beforeEvents);
  expect(annotated).toMatchObject({
    text: 'A revised result',
    annotation: 'Compare with Figure 1.',
  });

  await manager.deleteHighlight(source.id, highlight.id);
  const final = await manager.readNote(relative);
  expect(final).toBe(beforeEdit);
  expect(final).toContain('## Analysis\n\nMy own interpretation.');
  expect(noteEvents).toHaveLength(beforeEvents);

  const restored = await manager.addHighlight(source.id, annotated, {
    id: annotated.id,
    createdAt: annotated.createdAt,
  });
  expect(restored).toMatchObject({
    ...annotated,
    updatedAt: restored.updatedAt,
  });
  const restoredNote = await manager.readNote(relative);
  expect(restoredNote).toContain(`![[hl:${highlight.id}]]`);
  const reopened = new ProjectManager({ registryDir });
  const persisted = await reopened.openRecent(snapshot.project.meta.id);
  expect(persisted.project.sources[0].highlights).toEqual([restored]);
  expect(restoredNote).toContain('## Analysis\n\nMy own interpretation.');
  await expect(
    manager.addHighlight(source.id, annotated, restored),
  ).rejects.toThrow('Could not restore the highlight identity.');
  expect(await manager.readNote(relative)).toBe(restoredNote);

  await manager.updateHighlight(source.id, restored.id, {
    annotation: undefined,
  });
  expect(await manager.readNote(relative)).toBe(restoredNote);
});

test('reusing a deleted note path does not redirect an annotation link', async () => {
  await manager.createProject(root, 'Research');
  const target = await manager.createNote('notes/Methods.md', '# Methods');
  const localFilePath = join(scratch, 'study.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const source = await manager.addSource({ title: 'Study', localFilePath });
  const highlight = await manager.addHighlight(source.id, {
    attachmentSha256: source.attachments[0]?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 1,
      rects: [{ x: 0.1, y: 0.1, width: 0.4, height: 0.05 }],
    },
    text: 'Passage',
    annotation: formatNoteLink(target),
    color: 'sage',
  });
  await manager.deleteNote(target.path);
  const replacement = await manager.createNote(target.path, '# Methods');
  expect(replacement.linkId).toBeTruthy();
  const index = createNoteLinkIndex(await manager.listNotes());
  expect(
    index.resolve({ id: target.path, title: target.title }),
  ).toBeUndefined();
  const token = `![[hl:${highlight.id}]]`;
  await manager.writeNote(target.path, `# Methods\n\n${token}\n${token}`);
  const summary = (await manager.listNotes()).find(
    (note) => note.path === target.path,
  );
  expect(summary?.highlightIds).toEqual([highlight.id, highlight.id]);
  await manager.writeNote(target.path, '# Methods');
  expect(
    (await manager.listNotes()).find((note) => note.path === target.path)
      ?.highlightIds,
  ).toBeUndefined();
});

test('copying a source remaps highlights without bringing notes along', async () => {
  const project = await manager.createProject(root, 'Research');
  const localFilePath = join(scratch, 'copy.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const source = await manager.addSource({
    title: 'Source annotation',
    localFilePath,
  });
  const highlight = await manager.addHighlight(source.id, {
    attachmentSha256: source.attachments[0]?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 1,
      rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
    },
    text: 'Quoted result',
    annotation: 'Note about the result',
    color: 'amber',
  });
  await manager.createNote('notes/example.md', `![[hl:${highlight.id}]]`);
  await manager.createProject(join(scratch, 'copy-project'), 'Copy');
  const {
    copied: [copy],
  } = await manager.copySourcesFromProject({
    fromProjectId: project.project.meta.id,
    sourceIds: [source.id],
    includeHighlights: true,
  });
  expect(copy.highlights[0]).toMatchObject({
    sourceId: copy.id,
    text: highlight.text,
    annotation: highlight.annotation,
  });
  expect(copy.highlights[0].id).not.toBe(highlight.id);
  expect(await manager.listNotes()).toEqual([]);
});

function addComment(
  source: { id: string; attachments: { sha256: string }[] },
  annotation: string,
) {
  return manager.addHighlight(source.id, {
    attachmentSha256: source.attachments[0]?.sha256 ?? '',
    anchor: {
      kind: 'pdf',
      page: 1,
      rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
    },
    text: 'Observation',
    annotation,
    color: 'amber',
  });
}

test('source copies remap comment citations in either order and detach project-local note links', async () => {
  const project = await manager.createProject(root, 'Research');
  const localFilePath = join(scratch, 'passage.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const owner = await manager.addSource({
    title: 'Field notes',
    localFilePath,
  });
  const cited = await manager.addSource({ title: 'Original study' });
  const omitted = await manager.addSource({
    title: 'Outside',
    authors: [{ kind: 'person', first: 'Anna', last: 'Lee' }],
    year: '2022',
  });
  const target = await manager.createNote(
    'notes/method.md',
    '# Original methods',
  );
  await addComment(
    owner,
    `Compare [@${cited.citekey}] and @${cited.citekey} with [@${omitted.citekey}] in ${formatNoteLink(target)}. Ask @team. [@${cited.citekey}, p. 1; @${omitted.citekey}, p. 3]`,
  );
  for (const order of [
    [owner.id, cited.id],
    [cited.id, owner.id],
  ]) {
    await manager.createProject(join(scratch, order[0]), 'Destination');
    const unrelated = await manager.addSource({ title: 'Another topic' });
    await manager.updateSource(unrelated.id, { citekey: cited.citekey });
    await manager.createNote('notes/method.md', '# Unrelated note');
    const { copied } = await manager.copySourcesFromProject({
      fromProjectId: project.project.meta.id,
      sourceIds: order,
      includeHighlights: true,
    });
    const key = copied.find((s) => s.title === cited.title)?.citekey;
    expect(key).toBeDefined();
    expect(key).not.toBe(cited.citekey);
    const expected = `Compare [@${key}] and @${key} with (Lee, 2022) in Original methods. Ask @team. [@${key}, p. 1]; (Lee, 2022, p. 3)`;
    expect(
      copied.find((s) => s.title === owner.title)?.highlights[0].annotation,
    ).toBe(expected);
    const saved = await manager.getActiveProject();
    expect(
      saved?.project.sources.find((s) => s.title === owner.title)?.highlights[0]
        .annotation,
    ).toBe(expected);
  }
});

test('merging a duplicate rewrites citations on moved highlights and unrelated sources, preserving literals', async () => {
  const project = await manager.createProject(root, 'Research');
  const localFilePath = join(scratch, 'paper.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const target = await manager.addSource({ title: 'Target' });
  const duplicate = await manager.addSource({
    title: 'Duplicate',
    localFilePath,
  });
  const third = await manager.addSource({
    title: 'Other paper',
    localFilePath,
  });
  const literal = `\`@${duplicate.citekey}\` and [[@${duplicate.citekey}]]`;
  for (const source of [duplicate, third]) {
    await addComment(
      source,
      `See [@${duplicate.citekey}] and @${duplicate.citekey}. ${literal}`,
    );
  }
  await manager.mergeSources(target.id, duplicate.id);
  const reopened = await new ProjectManager({ registryDir }).openRecent(
    project.project.meta.id,
  );
  expect(reopened.project.sources).toHaveLength(2);
  for (const source of reopened.project.sources)
    expect(source.highlights[0]?.annotation).toBe(
      `See [@${target.citekey}] and @${target.citekey}. ${literal}`,
    );
});

test('freehand highlights with and without comments stay on the source', async () => {
  await manager.createProject(root, 'Research');
  const localFilePath = join(scratch, 'sketch.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const source = await manager.addSource({
    title: 'Sketch Study',
    localFilePath,
  });
  const sha = source.attachments[0]?.sha256 ?? '';
  const strokes = [
    {
      points: [
        { x: 0.1, y: 0.2 },
        { x: 0.4, y: 0.22 },
      ],
      width: 0.026,
      style: 'highlighter' as const,
    },
  ];
  const freehand = await manager.addHighlight(source.id, {
    attachmentSha256: sha,
    anchor: {
      kind: 'pdf',
      page: 4,
      rects: [{ x: 0.08, y: 0.19, width: 0.34, height: 0.05 }],
      strokes,
    },
    text: '',
    color: 'ziegel',
  });
  expect(freehand.anchor.kind === 'pdf' && freehand.anchor.strokes).toEqual(
    strokes,
  );
  expect((await manager.getActiveProject())?.notes).toEqual([]);

  const annotated = await manager.updateHighlight(source.id, freehand.id, {
    annotation: 'Key derivation step',
  });
  expect(annotated.anchor.kind === 'pdf' && annotated.anchor.strokes).toEqual(
    strokes,
  );
  expect(await manager.listNotes()).toEqual([]);
  await manager.deleteHighlight(source.id, freehand.id);
  expect(await manager.listNotes()).toEqual([]);

  await expect(
    manager.addHighlight(source.id, {
      attachmentSha256: sha,
      anchor: {
        kind: 'pdf',
        page: 1,
        rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.1 }],
        strokes: [{ points: [{ x: 1.5, y: 0.2 }], width: 0.02 }],
      },
      text: '',
      color: 'amber',
    }),
  ).rejects.toThrow('Invalid highlight payload.');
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

test('creates a Typst template with its components and preserves existing files on collision', async () => {
  await manager.createProject(root, 'Research');
  const path = 'typst/main.typ';
  const layout = 'typst/components/main-layout.typ';
  const title = 'typst/components/main-title.typ';
  const components = [
    { path: title, content: '[Title]' },
    { path: layout, content: '[Layout]' },
  ];
  await manager.createTypstFile(layout, '[Existing]');
  await expect(
    manager.createTypstFile(path, '= Paper', components),
  ).rejects.toThrow('File already exists');
  expect((await manager.listTypstFiles()).map((file) => file.path)).toEqual([
    layout,
  ]);
  expect(await manager.readTypstFile(layout)).toBe('[Existing]');

  await manager.deleteTypstFile(layout);
  expect(
    (await manager.createTypstFile(path, '= Paper', components)).path,
  ).toBe(path);
  expect(await manager.readTypstFile(title)).toBe('[Title]');
  expect(await manager.readTypstFile(layout)).toBe('[Layout]');
});

test('keeps the current source and bibliography when a PDF download fails', async () => {
  await manager.createProject(root, 'Research');
  await expect(
    manager.addSource({ title: 'Bad URL', pdfUrl: 'file:///research.pdf' }),
  ).rejects.toThrow('HTTP or HTTPS');
  expect((await manager.getActiveProject())?.project.sources).toEqual([]);
  expect(await manager.deriveBibliography()).not.toContain('Bad URL');
});

test('renaming notes updates only a matching leading H1', async () => {
  await manager.createProject(root, 'Research');
  await manager.createNote('notes/Draft.md', '# Draft  \r\n\r\n# Draft\r\n');
  await manager.createNote('notes/Other.md', '# Custom title\n\n# Other\n');

  const draft = await manager.renameNote('notes/Draft.md', 'notes/Final.md');
  expect(draft.title).toBe('Final');
  expect(await manager.readNote(draft.path)).toBe(
    withNoteIdentity('# Final\r\n\r\n# Draft\r\n', 'notes/Draft.md'),
  );

  const other = await manager.renameNote('notes/Other.md', 'notes/Updated.md');
  expect(other.title).toBe('Custom title');
  expect(await manager.readNote(other.path)).toBe(
    withNoteIdentity('# Custom title\n\n# Other\n', 'notes/Other.md'),
  );
});

test('keeps note links across repeated renames, path reuse, and reopening', async () => {
  await manager.createProject(root, 'Research');
  const target = await manager.createNote('notes/First.md', '# First\n');
  const link = formatNoteLink(target);
  const related = await manager.createNote(
    'notes/Related.md',
    `# Related\n\nSee ${link}.`,
  );
  await manager.renameNote(target.path, 'notes/Second.md');
  const replacement = await manager.createNote(target.path, '# Replacement\n');
  const renamed = await manager.renameNote('notes/Second.md', 'notes/Third.md');

  const reopened = new ProjectManager({ registryDir });
  const { notes } = await reopened.openProject(root);
  const index = createNoteLinkIndex(notes);
  expect(renamed.title).toBe('Third');
  expect(index.resolve({ id: target.path, title: target.title })?.path).toBe(
    renamed.path,
  );
  expect(
    index.resolve({ id: replacement.linkId, title: replacement.title })?.path,
  ).toBe(replacement.path);
  expect(
    index.backlinks.get(renamed.path)?.map(({ note }) => note.path),
  ).toEqual([related.path]);
  await reopened.writeNote(related.path, '# Related\n');
  expect(
    createNoteLinkIndex(await reopened.listNotes()).backlinks.has(renamed.path),
  ).toBe(false);

  await reopened.writeNote(related.path, link);
  await reopened.deleteNote(renamed.path);
  await reopened.deleteNote(replacement.path);
  await reopened.createNote(target.path, '# Unrelated');
  expect(
    createNoteLinkIndex(await reopened.listNotes()).resolve({
      id: target.path,
      title: target.title,
    }),
  ).toBeUndefined();
});

test('autosaves documents without touching metadata and caches note summaries by mtime', async () => {
  await manager.createProject(root, 'Research');
  const source = await manager.addSource({ title: 'Paper' });
  const metadata = join(root, '.ziegel/project.json');
  const sourceMetadata = join(root, `.ziegel/sources/${source.id}.json`);
  const metadataBefore = await readFile(metadata, 'utf8');
  const sourceBefore = await readFile(sourceMetadata, 'utf8');
  const { path } = await manager.createNote('notes/Paper.md', '# Paper');
  await manager.createTypstFile('typst/main.typ', '= Original');
  expect(await readFile(metadata, 'utf8')).toBe(metadataBefore);
  expect(await readFile(sourceMetadata, 'utf8')).toBe(sourceBefore);
  const updates: ProjectChangeEvent[] = [];
  const unsubscribe = manager.addListener({
    onProjectChange: (event) => updates.push(event),
  });
  const sentinel = new Date('2020-01-01');
  await utimes(metadata, sentinel, sentinel);
  await utimes(sourceMetadata, sentinel, sentinel);
  await manager.writeTypstFile('typst/main.typ', '= Autosaved');
  await manager.writeNote(path, '# Autosaved');
  expect(await readFile(metadata, 'utf8')).toBe(metadataBefore);
  expect((await stat(metadata)).mtimeMs).toBe(sentinel.getTime());
  expect(await readFile(sourceMetadata, 'utf8')).toBe(sourceBefore);
  expect((await stat(sourceMetadata)).mtimeMs).toBe(sentinel.getTime());
  expect(updates).toHaveLength(2);
  expect(updates[1].upsertedNotes?.[0].title).toBe('Autosaved');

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
  await projects.deriveBibliography();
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
  expect((await stat(join(first.path, 'typst'))).isDirectory()).toBe(true);
  expect(first.typstFiles).toEqual([]);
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
  const metadata = join(destination, '.ziegel/project.json');
  const { sources: _sources, ...projectFile } = created.project;
  await writeFile(
    metadata,
    JSON.stringify({
      ...projectFile,
      meta: { ...projectFile.meta, name: 'Moved' },
    }),
  );
  expect(await projects.listRecentProjects()).toEqual([
    { ...recent, path: destination, name: 'Moved', managed: true },
  ]);
  expect((await projects.openRecent(created.project.meta.id)).path).toBe(
    destination,
  );
});

test('settings preserve independent updates', async () => {
  const settings = new SettingsStore(registryDir);
  await Promise.all([
    settings.update({ projectsDir: root }),
    settings.update({
      noscoSource: 'external',
      noscoBinaryPath: '/nosco',
      noscoModelsPath: '/models',
    }),
  ]);
  const reopened = new SettingsStore(registryDir);
  expect(await reopened.get()).toEqual({
    projectsDir: root,
    noscoSource: 'external',
    noscoBinaryPath: '/nosco',
    noscoModelsPath: '/models',
  });
  await reopened.update({ projectsDir: undefined });
  expect(await settings.get()).toEqual({
    projectsDir: undefined,
    noscoSource: 'external',
    noscoBinaryPath: '/nosco',
    noscoModelsPath: '/models',
  });
});

test('edits citation keys and tags with atomic updates to the bibliography and note citations', async () => {
  await manager.createProject(root, 'Research');
  const source = await manager.addSource({
    title: 'Original title',
    year: '2025',
  });
  const other = await manager.addSource({ title: 'Another source' });
  const { path } = await manager.createNote('notes/Notes.md', '# Notes');
  await manager.writeNote(
    path,
    `# My notes\n\n2025 · @${source.citekey}\n\nProse citing @${source.citekey}.\n`,
  );
  const oldMarkdown = await manager.readNote(path);
  const oldBibliography = await manager.deriveBibliography();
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
    authors: [{ kind: 'person', first: 'Ada', last: 'Example' }],
    citekey: '  ada:paper.v2  ',
    tags: ['methods', 'reading'],
  });
  expect(edited).toMatchObject({
    citekey: 'ada:paper.v2',
    tags: ['methods', 'reading'],
  });
  expect(await manager.readNote(path)).toBe(
    oldMarkdown.replaceAll(source.citekey, edited.citekey),
  );
  const bib = await manager.deriveBibliography();
  expect(bib).toContain('{ada:paper.v2,');
  expect(bib).toContain('keywords = {methods, reading}');
  expect(bib).not.toContain(`{${source.citekey},`);
});

test('stores sources in canonical per-source JSON files with minimal writes', async () => {
  await manager.createProject(root, 'Split');
  const projectJsonPath = join(root, '.ziegel/project.json');
  const initialProjectRaw = await readFile(projectJsonPath, 'utf8');
  const initialProject = JSON.parse(initialProjectRaw) as Record<
    string,
    unknown
  >;
  expect(Object.keys(initialProject)).toEqual([
    'collections',
    'meta',
    'noteCollectionIds',
    'noteCollections',
  ]);
  expect('sources' in initialProject).toBe(false);

  const sentinel = new Date('2020-01-01');
  await utimes(projectJsonPath, sentinel, sentinel);

  const first = await manager.addSource({ title: 'First paper' });
  const second = await manager.addSource({ title: 'Second paper' });
  expect((await stat(projectJsonPath)).mtimeMs).toBe(sentinel.getTime());
  expect(await readFile(projectJsonPath, 'utf8')).toBe(initialProjectRaw);

  const firstPath = join(root, `.ziegel/sources/${first.id}.json`);
  const secondPath = join(root, `.ziegel/sources/${second.id}.json`);
  const firstParsed = JSON.parse(await readFile(firstPath, 'utf8')) as Record<
    string,
    unknown
  >;
  expect(Object.keys(firstParsed)).toEqual(Object.keys(firstParsed).sort());
  expect((await readdir(join(root, '.ziegel/sources'))).sort()).toEqual(
    [`${first.id}.json`, `${second.id}.json`].sort(),
  );

  // Updating one source does not touch project.json or the sibling source file.
  await utimes(secondPath, sentinel, sentinel);
  await manager.updateSource(first.id, { title: 'Revised first' });
  expect((await stat(projectJsonPath)).mtimeMs).toBe(sentinel.getTime());
  expect((await stat(secondPath)).mtimeMs).toBe(sentinel.getTime());

  // Adding a collection updates project.json without touching existing source files.
  await utimes(firstPath, sentinel, sentinel);
  await manager.addCollection({ name: 'Background' });
  expect((await stat(firstPath)).mtimeMs).toBe(sentinel.getTime());
  expect((await stat(secondPath)).mtimeMs).toBe(sentinel.getTime());

  // Deleting a source removes its per-source file and leaves project.json untouched.
  await utimes(projectJsonPath, sentinel, sentinel);
  await manager.deleteSource(second.id);
  expect((await stat(projectJsonPath)).mtimeMs).toBe(sentinel.getTime());
  expect(await readdir(join(root, '.ziegel/sources'))).toEqual([
    `${first.id}.json`,
  ]);
});

test('a note named after a source is independent of its metadata and attachment', async () => {
  await manager.createProject(root, 'Research');
  const localFilePath = join(scratch, 'study.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const source = await manager.addSource({ title: 'Study', localFilePath });
  const path = `notes/${source.citekey}.md`;
  const content = `# Research\n\n[@${source.citekey}]`;
  await manager.createNote(path, content);
  const before = noteEvents.length;
  await manager.deleteSource(source.id);
  expect(await manager.readNote(path)).toBe(content);
  expect(noteEvents).toHaveLength(before);
  await expect(
    stat(join(root, source.attachments[0]?.path ?? '')),
  ).rejects.toThrow('ENOENT');
  expect(await manager.listNotes()).toMatchObject([
    { path, collectionIds: [] },
  ]);
});

test('keeps note collections strictly disjoint from citation collections', async () => {
  const created = await manager.createProject(root, 'NoteCollections');
  const citationCol = await manager.addCollection({ name: 'Citations' });
  const ideas = await manager.addNoteCollection({ name: 'Ideas' });
  const drafts = await manager.addNoteCollection({
    name: 'Drafts',
    parentId: ideas.id,
  });

  // Rejects cycles and cross-tree parenting.
  await expect(
    manager.updateNoteCollection(ideas.id, { parentId: drafts.id }),
  ).rejects.toThrow('A collection cannot contain itself.');
  await expect(
    manager.addNoteCollection({ name: 'Bad', parentId: citationCol.id }),
  ).rejects.toThrow('Parent collection not found.');

  // Rejects creating or assigning standalone notes inside citation collections.
  await expect(
    manager.createNote('notes/synthesis.md', '# Synthesis\n', citationCol.id),
  ).rejects.toThrow('Collection not found.');

  const standaloneInCustom = await manager.createNote(
    'notes/draft.md',
    '# Draft\n',
    drafts.id,
  );
  expect(standaloneInCustom).toMatchObject({
    path: 'notes/draft.md',
    collectionIds: [drafts.id],
  });
  await expect(
    manager.updateNoteCollections('notes/draft.md', [citationCol.id]),
  ).rejects.toThrow('Collection not found.');

  // Renaming a standalone note preserves its noteCollectionIds mapping.
  await manager.renameNote('notes/draft.md', 'notes/draft-v2.md');
  expect(
    (await manager.listNotes()).find((n) => n.path === 'notes/draft-v2.md'),
  ).toMatchObject({ collectionIds: [drafts.id] });
  expect(
    (await manager.getActiveProject())?.project.noteCollectionIds[
      'notes/draft.md'
    ],
  ).toBeUndefined();

  // Deleting a parent note collection reparents children and cleans up references.
  await manager.updateNoteCollections('notes/draft-v2.md', [
    ideas.id,
    drafts.id,
  ]);
  await manager.deleteNoteCollection(ideas.id);
  const afterDeleteIdeas = await manager.getActiveProject();
  expect(afterDeleteIdeas?.project.noteCollections).toEqual([
    expect.objectContaining({ id: drafts.id, parentId: undefined }),
  ]);
  expect(
    afterDeleteIdeas?.notes.find((n) => n.path === 'notes/draft-v2.md')
      ?.collectionIds,
  ).toEqual([drafts.id]);

  // Bulk-imported standalone notes land unfiled.
  await manager.bulkImportIntoProject(created.project.meta.id, {
    collections: [{ key: 'z-col', name: 'Imported' }],
    sources: [],
    standaloneNotes: [
      { title: 'Unfiled Note', markdown: '# Unfiled Note\nBody' },
    ],
  });
  const importedNote = (await manager.listNotes()).find(
    (n) => n.title === 'Unfiled Note',
  );
  expect(importedNote).toMatchObject({
    collectionIds: [],
  });

  // Persists across reopen.
  const reopened = new ProjectManager({ registryDir });
  const reloaded = await reopened.openRecent(created.project.meta.id);
  expect(reloaded.project.noteCollections).toEqual([
    expect.objectContaining({ id: drafts.id, name: 'Drafts' }),
  ]);
  expect(
    reloaded.notes.find((n) => n.path === 'notes/draft-v2.md')?.collectionIds,
  ).toEqual([drafts.id]);
});

test('ignores dangling and citation collection IDs on load while preserving valid assignments', async () => {
  const created = await manager.createProject(root, 'Dangling');
  const validCit = await manager.addCollection({ name: 'Valid Cit' });
  const validNoteCol = await manager.addNoteCollection({ name: 'Valid Note' });
  const source = await manager.addSource({
    title: 'Paper',
    collectionIds: [validCit.id],
  });
  const standalone = await manager.createNote(
    'notes/standalone.md',
    '# Standalone\n',
    validNoteCol.id,
  );
  await manager.closeProject();

  // Simulate an external edit leaving dangling/citation IDs in project.json and per-source JSON.
  const projectJsonPath = join(root, '.ziegel/project.json');
  const projectFile = JSON.parse(await readFile(projectJsonPath, 'utf8'));
  projectFile.noteCollectionIds[standalone.path] = [
    'ghost-col',
    validCit.id,
    validNoteCol.id,
  ];
  await writeFile(projectJsonPath, JSON.stringify(projectFile));

  const sourceJsonPath = join(root, `.ziegel/sources/${source.id}.json`);
  const sourceFile = JSON.parse(await readFile(sourceJsonPath, 'utf8'));
  sourceFile.collectionIds = ['ghost-cit', validCit.id];
  await writeFile(sourceJsonPath, JSON.stringify(sourceFile));

  const reopened = new ProjectManager({ registryDir });
  const snapshot = await reopened.openRecent(created.project.meta.id);
  expect(snapshot.project.noteCollectionIds).toEqual({
    [standalone.path]: [validNoteCol.id],
  });
  expect(snapshot.notes.find((n) => n.path === standalone.path)).toMatchObject({
    path: standalone.path,
    collectionIds: [validNoteCol.id],
  });

  // Saving also persists the normalized map back to .ziegel/project.json.
  await reopened.renameProject('Dangling Cleaned');
  const persisted = JSON.parse(await readFile(projectJsonPath, 'utf8'));
  expect(persisted.noteCollectionIds).toEqual({
    [standalone.path]: [validNoteCol.id],
  });
});

test('resolves attached files and rejects missing attachments and unsafe paths', async () => {
  await manager.createProject(root, 'Research');
  const localFilePath = join(scratch, 'original.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const source = await manager.addSource({ title: 'Attached', localFilePath });
  const unattached = await manager.addSource({ title: 'Unattached' });
  const absolute = join(root, source.attachments[0]?.path ?? '');
  expect(await manager.resolveAttachmentPath(source.id)).toBe(absolute);
  await expect(manager.resolveAttachmentPath(unattached.id)).rejects.toThrow(
    'No file attached',
  );
  await rm(absolute);
  await expect(manager.resolveAttachmentPath(source.id)).rejects.toThrow(
    'The attached file could not be found.',
  );
  await symlink(localFilePath, absolute);
  await expect(manager.resolveAttachmentPath(source.id)).rejects.toThrow(
    'Symbolic links are unsupported',
  );

  await writeFile(
    join(root, '.ziegel', 'sources', `${source.id}.json`),
    JSON.stringify({
      ...source,
      attachments: [
        {
          kind: 'pdf',
          path: 'sources/../../original.pdf',
          sha256: source.attachments[0]?.sha256 ?? 'a'.repeat(64),
        },
      ],
    }),
  );
  await expect(manager.openProject(root)).rejects.toThrow(
    'Invalid source metadata',
  );
});

test('creates nested and empty Typst folders and validates all path segments', async () => {
  await manager.createProject(root, 'Research');
  const path = 'typst/chapters/appendix';
  expect(await manager.createTypstFolder(path)).toEqual({
    path,
    name: 'appendix',
  });
  const active = await manager.getActiveProject();
  expect(active?.typstFolders).toEqual([
    { path: 'typst/chapters', name: 'chapters' },
    { path, name: 'appendix' },
  ]);
  expect(await manager.resolveTypstPath('typst')).toBe(join(root, 'typst'));
  expect(await manager.resolveTypstPath(path)).toBe(join(root, path));
  await expect(manager.createTypstFolder(path)).rejects.toThrow(
    'Folder already exists',
  );
  await manager.createTypstFile('typst/chapter.typ');
  await expect(manager.createTypstFolder('typst/chapter.typ')).rejects.toThrow(
    'Unexpected file type',
  );
  for (const invalid of [
    'typst',
    'typst/../escape',
    'notes/appendix',
    'typst/.ziegel-temp',
    'typst/CON.txt',
    'typst/trailing.',
  ]) {
    await expect(manager.createTypstFolder(invalid)).rejects.toThrow(
      'Invalid project path',
    );
  }
  await symlink(scratch, join(root, 'typst', 'linked'), 'dir');
  for (const linked of ['typst/linked', 'typst/linked/child']) {
    await expect(manager.createTypstFolder(linked)).rejects.toThrow(
      'Symbolic links are unsupported',
    );
  }
  expect((await manager.getActiveProject())?.typstFolders).toEqual(
    active?.typstFolders,
  );
});

test('publishes external changes to the Typst workspace tree', async () => {
  await manager.createProject(root, 'Research');

  async function expectUpdate(
    change: () => Promise<unknown>,
    matches: (
      snapshot: NonNullable<ProjectChangeEvent['typstEntries']>,
    ) => boolean,
  ) {
    const { promise, resolve } = Promise.withResolvers<void>();
    const unsubscribe = manager.addListener({
      onProjectChange: ({ typstEntries }) => {
        if (typstEntries && matches(typstEntries)) resolve();
      },
    });
    try {
      await change();
      await promise;
    } finally {
      unsubscribe();
    }
  }

  const folder = 'typst/chapters';
  const file = `${folder}/intro.typ`;
  const asset = `${folder}/data.csv`;
  try {
    await expectUpdate(
      async () => {
        await mkdir(join(root, folder));
        await writeFile(join(root, file), '= Introduction');
        await writeFile(join(root, asset), 'x,y\n1,2\n');
      },
      (snapshot) =>
        snapshot.typstFolders.some(({ path }) => path === folder) &&
        snapshot.typstFiles.some(({ path }) => path === file) &&
        snapshot.typstAssets.some(({ path }) => path === asset),
    );
    const updatedAsset = 'x,y\n10,20\n';
    await expectUpdate(
      () => writeFile(join(root, asset), updatedAsset),
      (snapshot) =>
        snapshot.typstAssets.some(
          ({ path, sizeBytes }) =>
            path === asset && sizeBytes === updatedAsset.length,
        ) && snapshot.typstFiles.some(({ path }) => path === file),
    );
    const renamed = `${folder}/renamed.typ`;
    await expectUpdate(
      () => rename(join(root, file), join(root, renamed)),
      (snapshot) =>
        snapshot.typstFiles.some(({ path }) => path === renamed) &&
        !snapshot.typstFiles.some(({ path }) => path === file),
    );
    await expectUpdate(
      () => rm(join(root, 'typst'), { recursive: true }),
      (snapshot) =>
        !snapshot.typstFiles.length &&
        !snapshot.typstAssets.length &&
        !snapshot.typstFolders.length,
    );
    await expectUpdate(
      async () => {
        await mkdir(join(root, folder), { recursive: true });
        await writeFile(join(root, file), '= Restored');
      },
      (snapshot) => snapshot.typstFiles.some(({ path }) => path === file),
    );
    const replacement = join(scratch, 'replacement');
    await mkdir(replacement);
    await writeFile(join(replacement, 'other.typ'), '= Replacement');
    await expectUpdate(
      async () => {
        await rename(join(root, 'typst'), join(scratch, 'old-typst'));
        await rename(replacement, join(root, 'typst'));
      },
      (snapshot) =>
        snapshot.typstFiles.length === 1 &&
        snapshot.typstFiles[0].path === 'typst/other.typ',
    );
    await expectUpdate(
      () => writeFile(join(root, 'typst', 'new.csv'), 'new'),
      (snapshot) =>
        snapshot.typstAssets.some(({ path }) => path === 'typst/new.csv'),
    );
  } finally {
    await manager.closeProject();
  }
});

test('imports binary and text Typst entries with collision suffixes and preserves bytes', async () => {
  await manager.createProject(root, 'Research');
  const inputs = [
    ['diagram.PNG', new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 255, 0])],
    ['paper.pdf', new TextEncoder().encode('%PDF-1.7\n% sample')],
    ['custom.csl', new TextEncoder().encode('<style/>')],
    ['intro.typ', new TextEncoder().encode('= Introduction')],
    ['.gitignore', new TextEncoder().encode('*.tmp\n')],
  ] as const;
  const paths = await Promise.all(
    inputs.map(async ([name, bytes]) => {
      const path = join(scratch, name);
      await writeFile(path, bytes);
      return path;
    }),
  );
  const expected = (folder: string) =>
    inputs.map(([name]) => ({
      path: `${folder}/${name}`,
      kind: name.endsWith('.typ') ? 'typst' : 'asset',
    }));
  expect(await manager.importTypstFiles(paths)).toEqual(expected('typst'));
  expect(
    await manager.importTypstFiles(paths, 'typst/chapters/assets'),
  ).toEqual(expected('typst/chapters/assets'));
  for (const folder of ['typst', 'typst/chapters/assets']) {
    for (const [name, bytes] of inputs)
      expect(await manager.readTypstAsset(`${folder}/${name}`)).toEqual(bytes);
  }
  expect(
    await manager.importTypstFiles([paths[0], paths[0], paths[4]]),
  ).toEqual([
    { path: 'typst/diagram-2.PNG', kind: 'asset' },
    { path: 'typst/diagram-3.PNG', kind: 'asset' },
    { path: 'typst/.gitignore-2', kind: 'asset' },
  ]);
  await expect(manager.importTypstFiles([scratch])).rejects.toThrow(
    'Only files can be imported',
  );
  await expect(manager.readTypstAsset('typst/../original.pdf')).rejects.toThrow(
    'Invalid project path',
  );
  await symlink(paths[0], join(root, 'typst', 'linked.png'));
  await writeFile(join(root, 'typst', '.ziegel-stage.typ'), 'ignored');
  await expect(manager.readTypstAsset('typst/linked.png')).rejects.toThrow(
    'Symbolic links are unsupported',
  );
  const snapshot = await manager.getActiveProject();
  expect(snapshot?.typstFiles.map(({ path }) => path)).toEqual([
    'typst/chapters/assets/intro.typ',
    'typst/intro.typ',
  ]);
  expect(
    snapshot?.typstAssets.find(({ path }) => path === 'typst/diagram.PNG'),
  ).toMatchObject({
    name: 'diagram.PNG',
    extension: '.png',
    sizeBytes: inputs[0][1].byteLength,
    updatedAt: expect.any(String),
  });
  expect(
    snapshot?.typstAssets.some(({ path }) => path === 'typst/linked.png'),
  ).toBe(false);
});

test('moves and deletes Typst files, assets and folder trees without rewriting bytes', async () => {
  await manager.createProject(root, 'Research');
  await manager.createTypstFolder('typst/draft/empty');
  await manager.createTypstFile('typst/draft/text.typ', '= Draft');
  const bytes = new Uint8Array([0, 255, 128, 10]);
  await writeFile(join(root, 'typst/draft/figure.png'), bytes);
  expect(await manager.moveTypstEntry('typst/draft', 'typst/draft')).toEqual({
    path: 'typst/draft',
    kind: 'folder',
  });
  await expect(
    manager.moveTypstEntry('typst/draft', 'typst/draft/empty/cycle'),
  ).rejects.toThrow('Cannot move a folder into itself or a subfolder.');
  await expect(
    manager.moveTypstEntry('typst/draft/figure.png', 'typst/draft/text.typ'),
  ).rejects.toThrow('File already exists');
  const link = join(root, 'typst/draft/empty/link');
  await symlink(scratch, link, 'dir');
  await expect(
    manager.moveTypstEntry('typst/draft', 'typst/moved'),
  ).rejects.toThrow('Symbolic links are unsupported');
  await expect(manager.deleteTypstFile('typst/draft')).rejects.toThrow(
    'Symbolic links are unsupported',
  );
  await rm(link);
  expect(
    await manager.moveTypstEntry(
      'typst/draft/figure.png',
      'typst/draft/Figure.png',
    ),
  ).toEqual({ path: 'typst/draft/Figure.png', kind: 'asset' });
  expect(
    await manager.moveTypstEntry('typst/draft', 'typst/papers/draft'),
  ).toEqual({ path: 'typst/papers/draft', kind: 'folder' });
  expect(await manager.readTypstAsset('typst/papers/draft/Figure.png')).toEqual(
    bytes,
  );
  expect(await manager.readTypstFile('typst/papers/draft/text.typ')).toBe(
    '= Draft',
  );
  expect(await manager.resolveTypstPath('typst/papers/draft/empty')).toBe(
    join(root, 'typst/papers/draft/empty'),
  );
  expect(
    await manager.renameTypstFile(
      'typst/papers/draft/text.typ',
      'typst/papers/text.typ',
    ),
  ).toMatchObject({ path: 'typst/papers/text.typ' });
  await manager.deleteTypstFile('typst/papers/text.typ');
  await manager.deleteTypstFile('typst/papers/draft/Figure.png');
  await manager.createTypstFile('typst/papers/draft/empty/extra.typ');
  await manager.deleteTypstFile('typst/papers/draft');
  await expect(manager.resolveTypstPath('typst/papers/draft')).rejects.toThrow(
    'File not found',
  );
  await expect(manager.deleteTypstFile('typst')).rejects.toThrow(
    'Invalid project path',
  );
  expect(await manager.getActiveProject()).toMatchObject({
    typstAssets: [],
    typstFiles: [],
    typstFolders: [{ path: 'typst/papers', name: 'papers' }],
  });
});

test('tracks per-user readBy via setSourceRead without rewriting references.bib, bumping updatedAt, or leaking across project copies', async () => {
  const created = await manager.createProject(root, 'ReadState');
  const added = await manager.addSource({ title: 'Attention Is All You Need' });
  expect(added.readBy).toBeUndefined();
  const initialUpdatedAt = added.updatedAt;
  const bibPath = join(root, 'references.bib');
  const bibBefore = await manager.deriveBibliography();

  // Serialized per-user updates never clobber another user's entry.
  await manager.setSourceRead(added.id, true, 'user-b');
  const markedBoth = await manager.setSourceRead(added.id, true, 'user-a');
  expect(markedBoth.readBy).toEqual(['user-a', 'user-b']);
  expect(markedBoth.updatedAt).toBe(initialUpdatedAt);
  expect(await readFile(bibPath, 'utf8')).toBe(bibBefore);

  // Copying a source into another project does not carry over readBy IDs.
  const otherRoot = join(scratch, 'other-project');
  await manager.createProject(otherRoot, 'Target');
  const copyResult = await manager.copySourcesFromProject({
    fromProjectId: created.project.meta.id,
    sourceIds: [added.id],
  });
  expect(copyResult.copied).toHaveLength(1);
  expect(copyResult.copied[0].readBy).toBeUndefined();

  // Persists across project reload and supports detaching to local read state.
  const reopened = new ProjectManager({ registryDir });
  const reloaded = await reopened.openProject(root);
  expect(
    reloaded.project.sources.find((s) => s.id === added.id)?.readBy,
  ).toEqual(['user-a', 'user-b']);

  await reopened.localizeSourceReadBy(created.project.meta.id, root, 'user-a');
  expect(
    (await reopened.getActiveProject())?.project.sources.find(
      (s) => s.id === added.id,
    )?.readBy,
  ).toEqual(['local']);

  // Clearing the last user removes readBy cleanly from JSON.
  const markedUnread = await reopened.setSourceRead(added.id, false, 'local');
  expect(markedUnread.readBy).toBeUndefined();
  const persistedJson = JSON.parse(
    await readFile(join(root, `.ziegel/sources/${added.id}.json`), 'utf8'),
  );
  expect('readBy' in persistedJson).toBe(false);
});

test('reports Typst word counts, local includes, and language in workspace summaries', async () => {
  await manager.createProject(root, 'Typst analysis');
  const main = await manager.createTypstFile(
    'typst/main.typ',
    '#set text(lang: "en", region: "GB")\n#include "chapter.typ"\nWelcome here.',
    [{ path: 'typst/chapter.typ', content: 'Chapter prose.' }],
  );
  expect(main).toMatchObject({
    words: 2,
    includes: ['typst/chapter.typ'],
    language: 'en-GB',
  });
  const edited = await manager.writeTypstFile(
    'typst/main.typ',
    'Three words here.',
  );
  expect(edited).toMatchObject({ words: 3, includes: [] });
  expect(edited.language).toBeUndefined();
});

test('listener failures cannot reject or hide a committed plain note edit', async () => {
  await manager.createProject(root, 'Listener isolation');
  const note = await manager.createNote('notes/listener.md', '# Before');
  const observed: ProjectChangeEvent[] = [];
  const fail = manager.addListener({
    onProjectChange() {
      throw new Error('test listener failure');
    },
  });
  const observe = manager.addListener({
    onProjectChange(event) {
      observed.push(event);
    },
  });
  try {
    expect(await manager.writeNote(note.path, '# After')).toMatchObject({
      title: 'After',
    });
    expect(await manager.readNote(note.path)).toBe('# After');
    expect(observed).toHaveLength(1);
    expect(observed[0].revision).toBe(
      (await manager.getActiveProject())?.revision ?? -1,
    );
  } finally {
    fail();
    observe();
  }
});

test('sources.merge preserves highlights on a different attachment, rewrites links in standalone notes, and finds SHA-identical duplicates', async () => {
  await manager.createProject(root, 'Merge integrity');
  const pdfA = join(scratch, 'edition-a.pdf');
  const pdfB = join(scratch, 'edition-b.pdf');
  await writeFile(pdfA, '%PDF-1.7\nEdition A bytes\n');
  await writeFile(pdfB, '%PDF-1.7\nEdition B bytes\n');

  const sourceA = await manager.addSource({
    title: 'Edition A',
    localFilePath: pdfA,
  });
  const sourceB = await manager.addSource({
    title: 'Edition B',
    localFilePath: pdfB,
  });
  await manager.addHighlight(sourceB.id, {
    anchor: {
      kind: 'pdf',
      page: 1,
      rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
    },
    attachmentSha256: sourceB.attachments[0]?.sha256 ?? '',
    text: 'Edition B quote',
    color: 'amber',
  });

  const merged = await manager.mergeSources(sourceA.id, sourceB.id);
  expect(merged.attachments).toEqual([
    sourceA.attachments[0],
    sourceB.attachments[0],
  ]);
  expect(merged.highlights[0].attachmentSha256).toBe(
    sourceB.attachments[0]?.sha256,
  );
  expect(
    await manager.readPdf(merged.id, sourceB.attachments[0]?.sha256),
  ).toEqual(new Uint8Array(await readFile(pdfB)));

  // SHA-identical duplicate with unrelated metadata is detected by findDuplicates.
  const sourceA2 = await manager.addSource({
    title: 'Completely Different Title',
    localFilePath: pdfA,
  });
  expect(await manager.findDuplicates()).toContainEqual([
    sourceA.id,
    sourceA2.id,
  ]);

  // Standalone note linking to sourceA2 is rewritten on merge.
  const standalone = await manager.createNote(
    'notes/standalone.md',
    `See [copy](ziegel://source/${sourceA2.id}?page=2) and @${sourceA2.citekey}.`,
  );
  await manager.createTypstFile(
    'typst/main.typ',
    `#bibliography("../references.bib")\nAs shown in @${sourceA2.citekey}[p. 3] and #cite(supplement: [p. 7], <${sourceA2.citekey}>).`,
  );
  await manager.createTypstFile(
    'typst/sections/methods.typ',
    `Further details in #ref(supplement: [p. 8], label("${sourceA2.citekey}")).`,
  );

  const deltas: Array<{
    updatedTypstFiles?: Array<{ path: string; content: string }>;
  }> = [];
  const off = manager.addListener({
    onProjectChange: (event) => {
      if (event.kind === 'delta') deltas.push(event);
    },
  });
  try {
    await manager.mergeSources(sourceA.id, sourceA2.id);
  } finally {
    off();
  }

  expect(await manager.readNote(standalone.path)).toBe(
    `See [copy](ziegel://source/${sourceA.id}?page=2) and @${sourceA.citekey}.`,
  );
  expect(await manager.readTypstFile('typst/main.typ')).toBe(
    `#bibliography("../references.bib")\nAs shown in @${sourceA.citekey}[p. 3] and #cite(supplement: [p. 7], <${sourceA.citekey}>).`,
  );
  expect(await manager.readTypstFile('typst/sections/methods.typ')).toBe(
    `Further details in #ref(supplement: [p. 8], label("${sourceA.citekey}")).`,
  );
  const bib = await manager.deriveBibliography();
  expect(bib).toContain(`{${sourceA.citekey},`);
  expect(bib).not.toContain(`{${sourceA2.citekey},`);
  expect(
    deltas.flatMap((delta) => delta.updatedTypstFiles ?? []).map((f) => f.path),
  ).toEqual(['typst/main.typ', 'typst/sections/methods.typ']);
});

test('deriveBibliography does not reuse cache across close and reopen after external source edit', async () => {
  const projectDir = join(root, 'bib-reopen-cache');
  await manager.createProject(projectDir, 'Bib Reopen');
  const source = await manager.addSource({
    title: 'Original Title',
    type: 'article',
    authors: [{ kind: 'person', first: 'Ada', last: 'Lovelace' }],
    year: '2024',
  });
  await manager.closeProject();
  const opened = await manager.openProject(projectDir);
  const firstBib = await manager.deriveBibliography(
    opened.project.meta.id,
    true,
  );
  expect(firstBib).toContain('Original Title');

  await manager.closeProject();
  const sourceFile = join(projectDir, `.ziegel/sources/${source.id}.json`);
  const onDisk = JSON.parse(await readFile(sourceFile, 'utf8'));
  onDisk.title = 'Externally Edited Title';
  await writeFile(sourceFile, `${JSON.stringify(onDisk, null, 2)}\n`);

  const reopened = await manager.openProject(projectDir);
  const secondBib = await manager.deriveBibliography(
    reopened.project.meta.id,
    true,
  );
  expect(secondBib).toContain('Externally Edited Title');
  expect(secondBib).not.toContain('Original Title');
});

test('bulk edits preserve other readers, track tag merges in saved rules and reject stale selections atomically', async () => {
  const { project } = await manager.createProject(root, 'Library');
  const projectId = project.meta.id;
  const first = await manager.addSource({
    title: 'One',
    type: 'dataset',
    tags: ['existing'],
    version: '1',
  });
  const second = await manager.addSource({ title: 'Two', type: 'patent' });
  const other = await manager.addSource({ title: 'Other' });
  const ids = [first.id, second.id];
  const group = await manager.addCollection({ name: 'Folder' });
  await manager.bulkSources(projectId, {
    kind: 'collection',
    ids,
    value: group.id,
    remove: false,
  });
  await manager.bulkSources(projectId, {
    kind: 'tag',
    ids,
    value: 'recent',
    remove: false,
  });
  await manager.setSourceRead(first.id, true, 'peer');
  await manager.bulkSources(projectId, { kind: 'read', ids, read: true }, 'me');
  await manager.bulkSources(
    projectId,
    { kind: 'read', ids, read: false },
    'me',
  );
  await manager.bulkSources(projectId, {
    kind: 'saveFilter',
    filter: {
      name: 'Recent',
      id: 'recent',
      match: 'any',
      query: '',
      collection: '',
      rules: [{ field: 'tag', operator: 'is', value: 'recent' }],
    },
  });
  await manager.bulkSources(projectId, {
    kind: 'renameTag',
    tag: 'recent',
    replacement: 'existing',
  });
  expect(await manager.deriveBibliography()).toContain('version = {1}');
  await manager.updateSource(first.id, { version: '2' });
  expect(await manager.deriveBibliography()).toContain('version = {2}');
  await manager.closeProject();
  const reopened = await manager.openProject(root);
  expect(reopened.project.smartCollections?.[0].rules[0].value).toBe(
    'existing',
  );
  expect(
    reopened.project.sources.find((s) => s.id === first.id)?.readBy,
  ).toEqual(['peer']);
  for (const id of ids)
    expect(reopened.project.sources.find((s) => s.id === id)).toMatchObject({
      tags: ['existing'],
      collectionIds: [group.id],
    });
  await expect(
    manager.bulkSources(projectId, {
      kind: 'delete',
      ids: [first.id, 'missing'],
    }),
  ).rejects.toThrow('selection changed');
  expect(await manager.bulkSources(projectId, { kind: 'delete', ids })).toBe(2);
  expect((await manager.getActiveProject())?.project.sources).toEqual([other]);
  await manager.bulkSources(projectId, { kind: 'deleteFilter', id: 'recent' });
  expect(
    (await manager.getActiveProject())?.project.smartCollections ?? [],
  ).toEqual([]);
});

test('editing a citekey rewrites note, Typst and source comments together', async () => {
  await manager.createProject(root, 'Research');
  const localFilePath = join(scratch, 'cite.pdf');
  await writeFile(localFilePath, '%PDF-1.7\n');
  const cited = await manager.addSource({ title: 'Original' });
  const owner = await manager.addSource({ title: 'Other', localFilePath });
  const old = cited.citekey;
  const input = `[@${old}, p. 6; @other] and @${old}.`;
  await addComment(owner, input);
  const note = await manager.createNote('notes/test.md', input);
  await manager.createTypstFile('typst/test.typ', `@${old} #cite(<${old}>)`);
  await manager.updateSource(cited.id, { citekey: 'new-key' });
  const expected = '[@new-key, p. 6; @other] and @new-key.';
  expect(await manager.readNote(note.path)).toBe(expected);
  expect(await manager.readTypstFile('typst/test.typ')).toBe(
    '@new-key #cite(<new-key>)',
  );
  expect(
    (await manager.getActiveProject())?.project.sources.find(
      (s) => s.id === owner.id,
    )?.highlights[0].annotation,
  ).toBe(expected);
});

test('rejects unsupported project versions and legacy source files on open', async () => {
  await manager.createProject(root, 'Research');
  await manager.closeProject();
  const projectFilePath = join(root, '.ziegel', 'project.json');
  const projectJson = JSON.parse(await readFile(projectFilePath, 'utf8'));
  expect(projectJson.meta.version).toBe(2);

  for (const version of [1, 999]) {
    await writeFile(
      projectFilePath,
      JSON.stringify({
        ...projectJson,
        meta: { ...projectJson.meta, version },
      }),
    );
    await expect(manager.openProject(root)).rejects.toThrow(
      `Unsupported project format version ${version}`,
    );
  }

  await writeFile(projectFilePath, JSON.stringify(projectJson));
  await writeFile(
    join(root, '.ziegel', 'sources', 'legacy.json'),
    JSON.stringify({
      id: 'legacy',
      citekey: 'legacy2026',
      type: 'article',
      title: 'Legacy Author',
      authors: [{ last: 'Taylor' }],
      tags: [],
      collectionIds: [],
      attachments: [],
      highlights: [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    }),
  );
  await expect(manager.openProject(root)).rejects.toThrow(
    'Invalid source metadata: legacy.json',
  );
});

test('adding a PDF or EPUB to a snapshot-only source promotes it to primary', async () => {
  await manager.createProject(root, 'Research');
  const snapPath = join(scratch, 'article.html');
  const pdfPath = join(scratch, 'paper.pdf');
  const secondPdfPath = join(scratch, 'appendix.pdf');
  await writeFile(
    snapPath,
    '<!doctype html><title>Web Article</title><p>Body</p>',
  );
  await writeFile(pdfPath, '%PDF-1.7\nPaper body');
  await writeFile(secondPdfPath, '%PDF-1.7\nAppendix body');

  const created = await manager.addSource({
    title: 'Web Article',
    localFilePath: snapPath,
  });
  expect(created.attachments.map((file) => file.kind)).toEqual(['snapshot']);

  const promoted = await manager.attachFile(created.id, pdfPath);
  expect(promoted.attachments.map((file) => file.kind)).toEqual([
    'pdf',
    'snapshot',
  ]);

  const withAppendix = await manager.attachFile(created.id, secondPdfPath);
  expect(withAppendix.attachments.map((file) => file.kind)).toEqual([
    'pdf',
    'snapshot',
    'pdf',
  ]);
  expect(withAppendix.attachments[0]?.sha256).toBe(
    promoted.attachments[0]?.sha256,
  );
});

test('copySourcesFromProject rejects unavailable attachments instead of silently skipping them', async () => {
  const project = await manager.createProject(root, 'Origin');
  const pdfPath = join(scratch, 'missing-later.pdf');
  await writeFile(pdfPath, '%PDF-1.7\nBody');
  const source = await manager.addSource({
    title: 'Paper',
    localFilePath: pdfPath,
  });
  await rm(join(root, source.attachments[0].path));
  await manager.createProject(join(scratch, 'dest-copy'), 'Dest');
  await expect(
    manager.copySourcesFromProject({
      fromProjectId: project.project.meta.id,
      sourceIds: [source.id],
      includeHighlights: true,
    }),
  ).rejects.toThrow('Source attachment is not downloaded locally');
});

test('addHighlight restore rejects highlight IDs already owned by another source', async () => {
  await manager.createProject(root, 'Research');
  const pdfPath = join(scratch, 'restore-hl.pdf');
  await writeFile(pdfPath, '%PDF-1.7\nRestore');
  const first = await manager.addSource({
    title: 'First',
    localFilePath: pdfPath,
  });
  const second = await manager.addSource({
    title: 'Second',
    localFilePath: pdfPath,
  });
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
  await expect(
    manager.addHighlight(
      second.id,
      {
        attachmentSha256: second.attachments[0].sha256,
        anchor: hl.anchor,
        text: hl.text,
        color: hl.color,
      },
      { id: hl.id, createdAt: hl.createdAt },
    ),
  ).rejects.toThrow('Could not restore the highlight identity.');
});

test('openProject rejects duplicate highlight IDs across sources', async () => {
  await manager.createProject(root, 'Research');
  const pdfPath = join(scratch, 'dup-hl.pdf');
  await writeFile(pdfPath, '%PDF-1.7\nDup');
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
  await manager.closeProject();
  const secondPath = join(root, `.ziegel/sources/${second.id}.json`);
  const rawSecond = JSON.parse(await readFile(secondPath, 'utf8'));
  rawSecond.highlights = [{ ...hl, sourceId: second.id }];
  await writeFile(secondPath, JSON.stringify(rawSecond, null, 2));
  await expect(manager.openProject(root)).rejects.toThrow(
    `Duplicate highlight ID: ${hl.id}`,
  );
});

test('creates AGENTS.md only on project creation, never resurrects deleted files on open, refreshes existing managed files when writable, and skips read-only/custom/symlink files', async () => {
  expect(PROJECT_AGENTS_MD).not.toContain('Edit plain text (Markdown, Typst)');
  expect(PROJECT_AGENTS_MD).toContain('typst/');
  expect(PROJECT_AGENTS_MD).toContain('ziegel');

  await manager.createProject(root, 'Research');
  const agentsPath = join(root, 'AGENTS.md');
  expect(await readFile(agentsPath, 'utf8')).toBe(PROJECT_AGENTS_MD);

  // Deleting AGENTS.md and reopening the project must NOT resurrect it.
  await manager.closeProject();
  await rm(agentsPath);
  await manager.openProject(root);
  await expect(readFile(agentsPath, 'utf8')).rejects.toMatchObject({
    code: 'ENOENT',
  });

  // Outdated Ziegel-managed AGENTS.md (legacy and previous templates) refreshes on open when writable.
  await manager.closeProject();
  await writeFile(agentsPath, LEGACY_PROJECT_AGENTS_MD);
  await manager.openProject(root);
  expect(await readFile(agentsPath, 'utf8')).toBe(PROJECT_AGENTS_MD);

  await manager.closeProject();
  const previousManaged =
    "# Ziegel Research Project\n\nEdit plain text (Markdown, Typst) directly. Never edit `.ziegel/` or `references.bib`.\nPrefer `ziegel` for PDFs and project data. It's faster and preserves more structure than `pdftotext`. Use `--help` and `--json`.\n";
  await writeFile(agentsPath, previousManaged);
  await manager.openProject(root);
  expect(await readFile(agentsPath, 'utf8')).toBe(PROJECT_AGENTS_MD);

  // Read-only projects (e.g. synced viewer) must NOT have AGENTS.md written or refreshed on open.
  await manager.closeProject();
  await writeFile(agentsPath, LEGACY_PROJECT_AGENTS_MD);
  const removeObserver = manager.addMutationObserver({
    assertWritable: () => {
      throw new Error('This synced project is read-only.');
    },
  });
  try {
    await manager.openProject(root);
    expect(await readFile(agentsPath, 'utf8')).toBe(LEGACY_PROJECT_AGENTS_MD);
  } finally {
    removeObserver();
  }

  // Custom user AGENTS.md is never overwritten on open.
  await manager.closeProject();
  const customContent = `${PROJECT_AGENTS_MD}\nCustom instructions.\n`;
  await writeFile(agentsPath, customContent);
  await manager.openProject(root);
  expect(await readFile(agentsPath, 'utf8')).toBe(customContent);

  // Symlinked AGENTS.md is safely skipped without modifying its target.
  await manager.closeProject();
  await rm(agentsPath);
  const externalFile = join(scratch, 'external-agents.md');
  await writeFile(externalFile, '# External\n');
  await symlink(externalFile, agentsPath);
  await manager.openProject(root);
  expect(await readFile(externalFile, 'utf8')).toBe('# External\n');

  // Creating a project inside a folder with a custom AGENTS.md preserves it.
  const existingRepo = join(scratch, 'existing-repo');
  await mkdir(existingRepo, { recursive: true });
  await writeFile(join(existingRepo, 'AGENTS.md'), customContent);
  await manager.createProject(existingRepo, 'Existing Repo');
  expect(await readFile(join(existingRepo, 'AGENTS.md'), 'utf8')).toBe(
    customContent,
  );
});

test('copy recognizes a duplicate inserted earlier in the same batch', async () => {
  const origin = await manager.createProject(root, 'Origin');
  const first = await manager.addSource({ title: 'A study of cognition' });
  const second = await manager.addSource({ title: 'Study of cognition' });
  await manager.createProject(join(scratch, 'copy-batch'), 'Destination');
  const { copied, skipped } = await manager.copySourcesFromProject({
    fromProjectId: origin.project.meta.id,
    sourceIds: [first.id, second.id],
  });
  expect(copied).toHaveLength(1);
  expect(skipped).toMatchObject([
    { sourceId: second.id, existingSourceId: copied[0].id },
  ]);
});
