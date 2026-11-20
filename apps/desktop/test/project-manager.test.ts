import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectManager } from '../src/main/project-manager';
import type { NoteUpdatedEvent } from '../src/shared/ipc';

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
