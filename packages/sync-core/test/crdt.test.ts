import { expect, test } from 'bun:test';
import { buildHighlightLink, formatHighlightBlock } from '@ziegel/shared';
import {
  applyTextDiffToLoroText,
  attachmentKindForPath,
  isLogicalName,
  isManifestPath,
  isSupportedAppSchema,
  MetaCrdtDoc,
  mergeOfflineSources,
  projectMetadata,
  removeHighlightInTextDoc,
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
    `${formatHighlightBlock(highlight)}\n\n## Other`,
  );
  expect(left.text.toString()).toEndWith('Keep me and my edit');
  spliceHighlightInTextDoc(left, paper, {
    ...highlight,
    annotation: 'Updated',
  });
  expect(left.text.toString().match(/<!-- ziegel:hl:/g)).toHaveLength(1);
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

test('offline duplicates merge transitively with note text, author and collection assignments', () => {
  const attachment = {
    kind: 'pdf',
    path: 'sources/paper.pdf',
    sha256: 'a'.repeat(64),
  } as const;
  const papers = [
    source('a', {
      title: 'Unique A',
      doi: '10.1234/sample',
      notePath: 'notes/a.md',
      collectionIds: ['one'],
    }),
    source('b', {
      title: 'The Unique B',
      doi: 'https://doi.org/10.1234/SAMPLE',
      notePath: 'notes/b.md',
      tags: ['tag'],
      attachment,
      highlights: [{ ...highlight, sourceId: 'b' }],
    }),
    source('c', {
      title: 'Unique C',
      attachment,
      arxivId: '2401.12345v1',
      collectionIds: ['two'],
    }),
    source('d', {
      title: 'Unique D',
      arxivId: 'https://arxiv.org/abs/2401.12345v2',
    }),
    source('e', { title: 'unique b' }),
    source('f', { title: 'Distinct paper' }),
    source('g', { title: 'Distinct second', citekey: 'smith2024b' }),
  ];
  const notes = new Map([
    ['notes/a.md', { text: 'First note' }],
    [
      'notes/b.md',
      {
        text: formatHighlightBlock({ ...highlight, sourceId: 'b' }),
      },
    ],
  ]);
  const merged = mergeOfflineSources(papers, notes);
  expect(mergeOfflineSources([...papers].reverse(), notes)).toEqual(merged);
  expect(merged.sources[0]).toMatchObject({
    id: 'a',
    collectionIds: ['one', 'two'],
    tags: ['tag'],
    highlights: [highlight],
  });
  expect(merged.notes.get('notes/a.md')?.text).toContain(
    buildHighlightLink('a', highlight.id),
  );
  expect(merged.notes.has('notes/b.md')).toBe(false);
  expect(merged.renames).toEqual([
    { sourceId: 'f', previous: 'smith2024', next: 'smith2024c' },
  ]);
});

test('does not merge same-title sources with conflicting DOIs even via a title-only bridge', () => {
  const first = source('s1', {
    citekey: 'smith2024',
    title: 'Shared Generic Title',
    doi: '10.1000/first',
  });
  const bridge = source('s2', {
    citekey: 'smith2024b',
    title: 'Shared Generic Title',
  });
  const second = source('s3', {
    citekey: 'smith2024c',
    title: 'Shared Generic Title',
    doi: '10.1000/second',
  });
  const merged = mergeOfflineSources([first, bridge, second]);
  expect(merged.mergedSourceIds.size).toBe(0);
  expect(merged.sources.map((s) => s.id)).toEqual(['s1', 's2', 's3']);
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

test('offline merge retains attachment conflicts and merges an unambiguous ISBN duplicate', () => {
  const fields = {
    title: 'Shared Title',
    doi: '10.1234/conflict',
    isbn: '978-0-14-032872-1',
  };
  const first = source('a', {
    ...fields,
    attachment: { kind: 'pdf', path: 'sources/a.pdf', sha256: 'a'.repeat(64) },
    notePath: 'notes/a.md',
    highlights: [highlight],
  });
  const second = source('b', {
    ...fields,
    attachment: { kind: 'pdf', path: 'sources/b.pdf', sha256: 'b'.repeat(64) },
    notePath: 'notes/b.md',
    highlights: [
      {
        ...highlight,
        id: 'second',
        sourceId: 'b',
        attachmentSha256: 'b'.repeat(64),
      },
    ],
  });
  const ambiguous = source('c', fields);
  const notes = new Map([
    ['notes/a.md', { text: 'First edition' }],
    ['notes/b.md', { text: 'Second edition' }],
  ]);
  const result = mergeOfflineSources([ambiguous, second, first], notes);
  expect(result.sources.map(({ id }) => id)).toEqual(['a', 'b', 'c']);
  expect(result.notes).toEqual(notes);
  expect(result.sources.map(({ highlights }) => highlights)).toEqual([
    first.highlights,
    second.highlights,
    [],
  ]);
  const isbnOnly = source('d', {
    title: 'Different Title',
    isbn: '9780140328721',
  });
  expect(mergeOfflineSources([first, isbnOnly]).mergedSourceIds.get('d')).toBe(
    'a',
  );
  expect(
    mergeOfflineSources([first, { ...isbnOnly, isbn: '9780140328722' }])
      .mergedSourceIds.size,
  ).toBe(0);
});

test('projects and merges per-user source readBy state across replicas and offline merges', () => {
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

  // Offline merge unions readBy across duplicate sources.
  const merged = mergeOfflineSources([
    source('x', { doi: '10.1000/test', readBy: ['alice'] }),
    source('y', { doi: '10.1000/test', readBy: ['bob', 'alice'] }),
  ]);
  expect(merged.sources).toHaveLength(1);
  expect(merged.sources[0].readBy).toEqual(['alice', 'bob']);
});
