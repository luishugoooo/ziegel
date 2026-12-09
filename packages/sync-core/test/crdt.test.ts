import { expect, test } from 'bun:test';
import { formatHighlightEmbed } from '@ziegel/shared';
import {
  applyTextDiffToLoroText,
  attachmentKindForPath,
  isLogicalName,
  isManifestPath,
  isSupportedAppSchema,
  MetaCrdtDoc,
  projectMetadata,
  removeHighlightInTextDoc,
  resolveCitekeyCollisions,
  spliceHighlightInTextDoc,
  TextCrdtDoc,
} from '../src/index.js';
import { highlight, project, source, time } from './data.js';

test('two replicas converge on trees, memberships, highlights, names and deleted subtrees', () => {
  const left = MetaCrdtDoc.bootstrap(
    { ...project, sources: [source('a', { notePath: 'notes/Linked.md' })] },
    [
      { path: 'notes', docId: 'notes', kind: 'folder' },
      { path: 'notes/Linked.md', docId: 'linked', kind: 'text' },
      { path: 'notes/Standalone.md', docId: 'standalone', kind: 'text' },
      { path: 'notes/archive', docId: 'archive', kind: 'folder' },
      { path: 'notes/archive/child.md', docId: 'child', kind: 'text' },
    ],
  );
  const node = (id: string) => {
    const match = left.manifest
      .nodes()
      .find((node) => node.data.get('docId') === id);
    if (!match) throw new Error(`Missing manifest node ${id}`);
    return match.id;
  };
  const notes = node('notes');
  const linked = node('linked');
  const standalone = node('standalone');
  const archive = node('archive');
  const child = node('child');
  const papers = left.createCollection('collections', {
    id: 'papers',
    name: 'Papers',
    createdAt: time,
  });
  const discarded = left.createCollection(
    'collections',
    { id: 'discarded', name: 'Discarded', createdAt: time },
    papers,
  );
  left.setSourceMembership('a', 'papers', true);
  left.setNoteMembership(linked, 'papers', true);
  left.setNoteMembership(standalone, 'papers', true);
  left.setNoteMembership(standalone, 'discarded', true);
  const right = new MetaCrdtDoc();
  right.import(left.exportSnapshot());
  const common = left.versionVector();
  left.setSourceMembership('a', 'papers', false);
  left.setNoteMembership(linked, 'papers', false);
  left.deleteCollection('collections', discarded);
  left.deleteManifestEntry(archive);
  left.renameManifestEntry(linked, 'Renamed.md');
  left.renameManifestEntry(standalone, 'StandaloneRenamed.md');
  left.createManifestEntry(
    { name: 'Same.md', docId: 'a-file', kind: 'text' },
    notes,
  );
  left.createManifestEntry(
    { name: 'same~b-file.md', docId: 'preset', kind: 'text' },
    notes,
  );
  right.setSourceMembership('a', 'papers', true);
  right.setNoteMembership(linked, 'papers', true);
  right.renameManifestEntry(child, 'edited.md');
  right.createManifestEntry(
    { name: 'same.md', docId: 'b-file', kind: 'text' },
    notes,
  );
  const ideas = right.createCollection('noteCollections', {
    id: 'ideas',
    name: 'Ideas',
    createdAt: time,
  });
  right.createCollection(
    'noteCollections',
    { id: 'drafts', name: 'Drafts', createdAt: time },
    ideas,
  );
  right.setNoteMembership(linked, 'ideas', true);
  right.setNoteMembership(standalone, 'ideas', true);
  right.setHighlight(highlight);
  const leftUpdate = left.exportUpdates(common);
  left.import(right.exportUpdates(common));
  right.import(leftUpdate);
  const result = projectMetadata(left);
  expect(projectMetadata(right)).toEqual(result);
  expect(result.entries.map((entry) => entry.path)).toEqual([
    'notes',
    'notes/Renamed.md',
    'notes/Same.md',
    'notes/StandaloneRenamed.md',
    'notes/same~b-file.md',
    'notes/same~b-file~2.md',
  ]);
  // Linked notes and citation collection IDs are excluded from projected noteCollectionIds.
  expect(result.project.noteCollectionIds).toEqual({
    'notes/StandaloneRenamed.md': ['ideas'],
  });
  expect(result.project.collections.map((item) => item.id)).toEqual(['papers']);
  expect(result.project.noteCollections.map((item) => item.parentId)).toEqual([
    null,
    'ideas',
  ]);
  expect(result.project.sources[0]).toMatchObject({
    notePath: 'notes/Renamed.md',
    collectionIds: ['papers'],
    highlights: [highlight],
  });
  left.setSourceMembership('a', 'papers', false);
  left.setNoteMembership(standalone, 'ideas', false);
  expect(projectMetadata(left).project.noteCollectionIds).toEqual({});
  expect(projectMetadata(left).project.sources[0].collectionIds).toEqual([]);
});

test('remote paths and collisions are quarantined without blocking valid projection', () => {
  const doc = MetaCrdtDoc.bootstrap(project, [
    { path: 'notes/good.md', docId: 'good', kind: 'text' },
  ]);
  const notes = doc.manifest.roots()[0];
  const badNames = [
    '../escape',
    '..',
    'a\\b',
    'CON.txt',
    'LPT¹',
    'nul .ext',
    'file.',
    'a\u0000',
    '.ziegel-atomic',
    '.git',
  ];
  for (const [index, name] of badNames.entries()) {
    expect(isLogicalName(name)).toBe(false);
    const node = doc.manifest.createNode(notes.id);
    node.data.set('docId', `invalid-${index}`);
    node.data.set('name', name);
    node.data.set('kind', 'folder');
  }
  for (const name of ['.ziegel', 'references.bib', 'outside']) {
    const node = doc.manifest.createNode();
    node.data.set('docId', name);
    node.data.set('name', name);
    node.data.set('kind', 'folder');
  }
  for (const path of [
    'notes/../../outside',
    '.ziegel/sources/a.json',
    'references.bib',
    'notes//ok',
  ]) {
    expect(isManifestPath(path)).toBe(false);
  }
  doc.setSource(source('A'));
  doc.setSource(source('a'));
  doc.sources.set('../bad', {});
  doc.setSource(source('safe', { notePath: 'notes/../private' }));
  const replica = new MetaCrdtDoc();
  replica.import(doc.exportSnapshot());
  const output = projectMetadata(replica);
  expect(output.entries.map((entry) => entry.path)).toEqual([
    'notes',
    'notes/good.md',
  ]);
  expect(output.sourceFiles.map((file) => file.path)).toEqual([
    '.ziegel/sources/A.json',
    '.ziegel/sources/safe.json',
  ]);
  expect(output.project.sources[1].notePath).toBeUndefined();
  expect(output.warnings).toHaveLength(badNames.length + 6);
});

test('highlight splicing preserves concurrent typing and uses the actual Markdown range', () => {
  const left = new TextCrdtDoc('note');
  const paper = source('a');
  left.text.insert(0, '# 📓\n\n## Highlights\n\n## Other\n\nKeep me');
  const right = new TextCrdtDoc('note');
  right.import(left.exportSnapshot());
  const base = left.versionVector();
  spliceHighlightInTextDoc(left, paper, highlight);
  right.text.insert(right.text.length, ' and my edit');
  const delta = left.exportUpdates(base);
  left.import(right.exportUpdates(base));
  right.import(delta);
  expect(left.text.toString()).toBe(right.text.toString());
  expect(left.text.toString()).toContain(
    `${formatHighlightEmbed(highlight.id)}\n\n## Other`,
  );
  expect(left.text.toString()).toEndWith('Keep me and my edit');
  const beforeEdit = left.versionVector();
  spliceHighlightInTextDoc(left, paper, {
    ...highlight,
    annotation: 'Updated',
  });
  expect(left.versionVector().compare(beforeEdit)).toBe(0);
  removeHighlightInTextDoc(left, highlight.id);
  expect(left.text.toString()).toBe(
    '# 📓\n\n## Highlights\n\n## Other\n\nKeep me and my edit',
  );
});

test('Myers ingestion preserves unchanged CRDT ranges across Unicode edits', () => {
  const left = new TextCrdtDoc('note');
  left.text.insert(0, '🧱 blue MIDDLE green fin');
  const right = new TextCrdtDoc('note');
  right.import(left.exportSnapshot());
  const base = right.versionVector();
  applyTextDiffToLoroText(left.text, '🧱 red MIDDLE gold fin!');
  right.text.insert('🧱 blue MID'.length, ' insert ');
  const delta = right.exportUpdates(base);
  right.import(left.exportUpdates(base));
  left.import(delta);
  expect(left.text.toString()).toBe('🧱 red MID insert DLE gold fin!');
  expect(right.text.toString()).toBe(left.text.toString());
});

test('citekey collisions use stable source order and skip reserved suffixes', () => {
  const sources = [
    source('b', {
      title: 'Same paper',
      doi: '10.1000/test',
      citekey: 'smith2024',
    }),
    source('c', { citekey: 'smith2024a' }),
    source('a', {
      title: 'Same paper',
      doi: '10.1000/test',
      citekey: 'smith2024',
    }),
    source('d', { citekey: 'smith2024' }),
  ];
  const expected = [
    { sourceId: 'b', previous: 'smith2024', next: 'smith2024b' },
    { sourceId: 'd', previous: 'smith2024', next: 'smith2024c' },
  ];
  expect(resolveCitekeyCollisions(sources)).toEqual(expected);
  expect(resolveCitekeyCollisions([...sources].reverse())).toEqual(expected);
  expect(sources.map(({ citekey }) => citekey)).toEqual([
    'smith2024',
    'smith2024a',
    'smith2024',
    'smith2024',
  ]);
});

test('text edits and imports materialize only LF newlines', () => {
  const sender = new TextCrdtDoc('note');
  sender.text.insert(0, 'one\r\ntwo\rthree');
  const receiver = new TextCrdtDoc('note');
  receiver.import(sender.exportUpdates());
  expect(receiver.text.toString()).toBe('one\ntwo\nthree');
  applyTextDiffToLoroText(receiver.text, 'four\r\nfive\rsix');
  expect(receiver.text.toString()).toBe('four\nfive\nsix');
});

test('platform-agnostic package sources have no Node or Electron imports', async () => {
  for (const folder of ['../../sync-protocol/src/', '../src/']) {
    const root = new URL(folder, import.meta.url);
    for await (const file of new Bun.Glob('**/*.ts').scan({
      cwd: decodeURIComponent(root.pathname),
    })) {
      const text = await Bun.file(new URL(file, root)).text();
      expect(text).not.toMatch(/['"](?:node:|electron(?:[/ '"]))/);
    }
  }
});

test('schema v1 projects attachment blobs and validates each kind of highlight after replication', () => {
  const quote = { exact: 'A quote', prefix: '', suffix: '', start: 0, end: 7 };
  const anchors = [
    highlight.anchor,
    { kind: 'epub', sectionIndex: 2, spineHref: 'text/chapter.xhtml', quote },
    { kind: 'snapshot', sectionIndex: 0, quote },
  ] as const;
  const filenames = ['paper.pdf', 'book.epub', 'page.html'];
  const root = { path: 'sources', docId: 'sources', kind: 'folder' } as const;
  const files = anchors.map((_, i) => ({
    path: `sources/${filenames[i]}`,
    docId: `file-${i}`,
    kind: 'blob' as const,
    blobId: String(i).repeat(64),
  }));
  const sources = anchors.map((anchor, i) =>
    source(`source-${i}`, {
      openAlexId: `W${i + 1}`,
      attachment: {
        kind: anchor.kind,
        path: files[i].path,
        sha256: highlight.attachmentSha256,
      },
      highlights: [
        { ...highlight, id: `valid-${i}`, sourceId: `source-${i}`, anchor },
      ],
    }),
  );
  const doc = MetaCrdtDoc.bootstrap({ ...project, sources }, [root, ...files]);
  for (const [i, source] of sources.entries()) {
    const { anchor } = source.highlights[0];
    const invalidAnchor =
      anchor.kind === 'pdf'
        ? { ...anchor, page: 0 }
        : anchor.kind === 'epub'
          ? { ...anchor, spineHref: '../chapter.xhtml' }
          : { ...anchor, sectionIndex: 1 };
    doc.setHighlight({
      ...source.highlights[0],
      id: `invalid-${i}`,
      anchor: invalidAnchor,
    });
  }
  expect(doc.appSchemaVersion).toBe(1);
  expect(isSupportedAppSchema(1)).toBe(true);
  for (const version of [0, 2, 3, '1', undefined])
    expect(isSupportedAppSchema(version)).toBe(false);
  const replica = new MetaCrdtDoc();
  replica.import(doc.exportSnapshot());
  const projected = projectMetadata(replica);
  expect(projected.project.sources).toEqual(
    sources.map((source, i) => ({
      ...source,
      attachment: { ...source.attachment, sha256: files[i].blobId },
    })),
  );
  expect(projected.warnings.map(({ id }) => id)).toEqual([
    'invalid-0',
    'invalid-1',
    'invalid-2',
  ]);
});

test('highlight writes omit undefined optional fields after clearing them', () => {
  const doc = MetaCrdtDoc.bootstrap({ ...project, sources: [source('a')] }, []);
  const { author: _author, ...withoutOptionalFields } = highlight;
  const withOptionalFields = {
    ...highlight,
    annotation: 'A comment',
    section: 'A heading',
  };
  doc.setHighlight(withOptionalFields);
  expect(doc.highlights.get(highlight.id)).toEqual(withOptionalFields);

  doc.setHighlight({
    ...withoutOptionalFields,
    annotation: undefined,
    author: undefined,
    section: undefined,
  });
  expect(doc.highlights.get(highlight.id)).toEqual(withoutOptionalFields);
  expect(projectMetadata(doc).project.sources[0].highlights).toEqual([
    withoutOptionalFields,
  ]);
});

test('projects legacy highlights with null optional fields from a replicated snapshot', () => {
  const doc = MetaCrdtDoc.bootstrap({ ...project, sources: [source('a')] }, []);
  const { author: _author, ...withoutAuthor } = highlight;
  const withComment = { ...withoutAuthor, annotation: 'Keep this comment' };
  doc.highlights.set(highlight.id, {
    ...withComment,
    author: null,
    section: null,
  });
  doc.highlights.set('blank', {
    ...highlight,
    id: 'blank',
    annotation: null,
    section: 'Keep this heading',
  });
  doc.highlights.set('invalid', { ...highlight, id: 'invalid', section: 42 });

  const replica = new MetaCrdtDoc();
  replica.import(doc.exportSnapshot());
  const projected = projectMetadata(replica);
  expect(projected.sourceFiles[0].source.highlights).toEqual([
    { ...highlight, id: 'blank', section: 'Keep this heading' },
    withComment,
  ]);
  expect(projected.warnings).toEqual([
    { kind: 'highlight', id: 'invalid', reason: 'Invalid highlight' },
  ]);
});

test('source attachment references follow conflict suffixes and reject malformed targets', () => {
  const hash = 'a'.repeat(64);
  const doc = MetaCrdtDoc.bootstrap(project, []);
  const root = doc.createManifestEntry({
    docId: 'sources',
    kind: 'folder',
    name: 'sources',
  });
  const folder = doc.createManifestEntry(
    { docId: 'folder', kind: 'folder', name: 'nested' },
    root,
  );
  for (const [docId, name, parent] of [
    ['first', 'Book.epub', root],
    ['second', 'book.epub', root],
    ['nested', 'book.epub', folder],
    ['wrong-extension', 'page.htm', root],
  ] as const) {
    doc.createManifestEntry(
      { docId, name, kind: 'blob', blobId: hash },
      parent,
    );
  }
  for (const id of [
    'second',
    'nested',
    'wrong-extension',
    'folder',
    'missing',
    'unlinked',
  ]) {
    doc.setSource(
      source(id, {
        attachment: { kind: 'pdf', path: 'sources/fake.pdf', sha256: hash },
      }),
    );
    if (id !== 'unlinked') doc.setSourceDocuments(id, { attachmentDocId: id });
  }
  const projected = projectMetadata(doc);
  for (const source of projected.project.sources) {
    expect(source.attachment).toEqual(
      source.id === 'second'
        ? { kind: 'epub', path: 'sources/book~second.epub', sha256: hash }
        : undefined,
    );
  }
  expect(projected.warnings.map(({ id }) => id)).toEqual([
    'folder',
    'missing',
    'nested',
    'wrong-extension',
  ]);
  for (const path of [
    'sources/CON.pdf',
    'sources/sub/page.html',
    'sources/.epub',
    'notes/book.epub',
  ])
    expect(attachmentKindForPath(path)).toBeUndefined();
});

test('projects and merges per-user source readBy state across replicas', () => {
  const left = MetaCrdtDoc.bootstrap(
    {
      ...project,
      sources: [source('a', { readBy: ['alice'] }), source('b')],
    },
    [],
  );
  const right = new MetaCrdtDoc();
  right.import(left.exportSnapshot());

  const projected = projectMetadata(right).project.sources;
  expect(projected.find((s) => s.id === 'a')?.readBy).toEqual(['alice']);
  expect(projected.find((s) => s.id === 'b')?.readBy).toBeUndefined();
  // Stored in top-level sourceReadBy so older v2 source projectors never see or clobber it.
  expect(left.sources.get('a')?.toJSON()).not.toHaveProperty('readBy');

  // Concurrent per-user marks converge without conflict.
  const common = left.versionVector();
  left.setSourceReadBy('a', 'alice', false);
  right.setSourceReadBy('a', 'bob', true);
  const leftUpdate = left.exportUpdates(common);
  left.import(right.exportUpdates(common));
  right.import(leftUpdate);
  expect(
    projectMetadata(left).project.sources.find((s) => s.id === 'a')?.readBy,
  ).toEqual(['bob']);
  expect(
    projectMetadata(right).project.sources.find((s) => s.id === 'a')?.readBy,
  ).toEqual(['bob']);

  // Deleting a source cleans up its sourceReadBy entry.
  left.deleteSource('a');
  expect(left.sourceReadBy.get('a')).toBeUndefined();

  // Removing the last user omits readBy cleanly.
  right.setSourceReadBy('b', 'bob', true);
  right.setSourceReadBy('b', 'bob', false);
  expect(
    projectMetadata(right).project.sources.find((s) => s.id === 'b')?.readBy,
  ).toBeUndefined();
});

test('quarantines non-LoroMap source entries instead of projecting plain values', () => {
  const doc = MetaCrdtDoc.bootstrap(project, []);
  doc.sources.set('plain-source', {
    title: 'Plain JSON value',
    citekey: 'plain2026',
    type: 'article',
    authors: [],
    tags: [],
  });
  const projected = projectMetadata(doc);
  expect(projected.project.sources).toEqual([]);
  expect(projected.warnings).toContainEqual({
    kind: 'source',
    id: 'plain-source',
    reason: 'Invalid or colliding source path',
  });
});
