import { expect, test } from 'bun:test';
import { MAX_SNAPSHOT_BYTES } from '@ziegel-app/sync-protocol';
import {
  applyTextDiffToLoroText,
  attachmentKindForPath,
  isLogicalName,
  isManifestPath,
  isSupportedAppSchema,
  MetaCrdtDoc,
  projectMetadata,
  resolveCitekeyCollisions,
  TextCrdtDoc,
} from '../src/index.js';
import { highlight, source, time, workspace } from './data.js';

test('two replicas converge on trees, memberships, highlights, names and deleted subtrees', () => {
  const left = MetaCrdtDoc.bootstrap({ ...workspace, sources: [source('a')] }, [
    { path: 'notes', docId: 'notes', kind: 'folder' },
    { path: 'notes/Ideas.md', docId: 'ideasNote', kind: 'text' },
    { path: 'notes/Draft.md', docId: 'draft', kind: 'text' },
    { path: 'notes/archive', docId: 'archive', kind: 'folder' },
    { path: 'notes/archive/child.md', docId: 'child', kind: 'text' },
  ]);
  const node = (id: string) => {
    const match = left.manifest
      .nodes()
      .find((node) => node.data.get('docId') === id);
    if (!match) throw new Error(`Missing manifest node ${id}`);
    return match.id;
  };
  const notes = node('notes');
  const ideasNote = node('ideasNote');
  const draft = node('draft');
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
  left.setNoteMembership(ideasNote, 'papers', true);
  left.setNoteMembership(draft, 'papers', true);
  left.setNoteMembership(draft, 'discarded', true);
  const right = new MetaCrdtDoc();
  right.import(left.exportSnapshot());
  const common = left.versionVector();
  left.setSourceMembership('a', 'papers', false);
  left.setNoteMembership(ideasNote, 'papers', false);
  left.deleteCollection('collections', discarded);
  left.deleteManifestEntry(archive);
  left.renameManifestEntry(ideasNote, 'Renamed.md');
  left.renameManifestEntry(draft, 'DraftRenamed.md');
  left.createManifestEntry(
    { name: 'Same.md', docId: 'a-file', kind: 'text' },
    notes,
  );
  left.createManifestEntry(
    { name: 'same~b-file.md', docId: 'preset', kind: 'text' },
    notes,
  );
  right.setSourceMembership('a', 'papers', true);
  right.setNoteMembership(ideasNote, 'papers', true);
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
  right.setNoteMembership(ideasNote, 'ideas', true);
  right.setNoteMembership(draft, 'ideas', true);
  right.setHighlight(highlight);
  const leftUpdate = left.exportUpdates(common);
  left.import(right.exportUpdates(common));
  right.import(leftUpdate);
  const result = projectMetadata(left);
  expect(projectMetadata(right)).toEqual(result);
  expect(result.entries.map((entry) => entry.path)).toEqual([
    'notes',
    'notes/DraftRenamed.md',
    'notes/Renamed.md',
    'notes/Same.md',
    'notes/same~b-file.md',
    'notes/same~b-file~2.md',
  ]);
  expect(result.workspace.noteCollectionIds).toEqual({
    'notes/Renamed.md': ['ideas'],
    'notes/DraftRenamed.md': ['ideas'],
  });
  expect(result.workspace.collections.map((item) => item.id)).toEqual([
    'papers',
  ]);
  expect(result.workspace.noteCollections.map((item) => item.parentId)).toEqual(
    [null, 'ideas'],
  );
  expect(result.workspace.sources[0]).toMatchObject({
    collectionIds: ['papers'],
    highlights: [highlight],
  });
  left.setSourceMembership('a', 'papers', false);
  left.setNoteMembership(draft, 'ideas', false);
  expect(projectMetadata(left).workspace.noteCollectionIds).toEqual({
    'notes/Renamed.md': ['ideas'],
  });
  expect(projectMetadata(left).workspace.sources[0].collectionIds).toEqual([]);
});

test('remote paths and collisions are quarantined without blocking valid projection', () => {
  const doc = MetaCrdtDoc.bootstrap(workspace, [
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
  doc.setSource(source('safe'));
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
  expect(output.warnings).toHaveLength(badNames.length + 5);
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

test('schema v2 projects attachment blobs and validates each kind of highlight after replication', () => {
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
      attachments: [
        {
          kind: anchor.kind,
          path: files[i].path,
          sha256: highlight.attachmentSha256,
        },
      ],
      highlights: [
        { ...highlight, id: `valid-${i}`, sourceId: `source-${i}`, anchor },
      ],
    }),
  );
  const doc = MetaCrdtDoc.bootstrap({ ...workspace, sources }, [
    root,
    ...files,
  ]);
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
  expect(doc.appSchemaVersion).toBe(2);
  expect(isSupportedAppSchema(2)).toBe(true);
  for (const version of [0, 1, 3, '2', undefined])
    expect(isSupportedAppSchema(version)).toBe(false);
  const replica = new MetaCrdtDoc();
  replica.import(doc.exportSnapshot());
  const projected = projectMetadata(replica);
  expect(projected.workspace.sources).toEqual(
    sources.map((source, i) => ({
      ...source,
      attachments: [{ ...source.attachments[0], sha256: files[i].blobId }],
    })),
  );
  expect(projected.warnings.map(({ id }) => id)).toEqual([
    'invalid-0',
    'invalid-1',
    'invalid-2',
  ]);
});

test('highlight and author writes recursively strip undefined optional fields', () => {
  const doc = MetaCrdtDoc.bootstrap(
    {
      ...workspace,
      sources: [
        source('a', {
          authors: [{ kind: 'person', last: 'Simpson', first: undefined }],
          editors: [{ kind: 'person', last: 'Ada', first: undefined }],
        }),
      ],
    },
    [],
  );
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
    anchor: {
      ...withoutOptionalFields.anchor,
      continuations: undefined,
      strokes: undefined,
    } as typeof withoutOptionalFields.anchor,
    annotation: undefined,
    author: undefined,
    section: undefined,
  });
  const replica = new MetaCrdtDoc();
  replica.import(doc.exportSnapshot());
  expect(replica.highlights.get(highlight.id)).toEqual(withoutOptionalFields);
  const projected = projectMetadata(replica);
  expect(projected.warnings).toEqual([]);
  expect(projected.workspace.sources[0].highlights).toEqual([
    withoutOptionalFields,
  ]);
  expect(projected.workspace.sources[0].authors).toEqual([
    { kind: 'person', last: 'Simpson' },
  ]);
  expect(projected.workspace.sources[0].editors).toEqual([
    { kind: 'person', last: 'Ada' },
  ]);
  doc.free();
  replica.free();
});

test('rejects highlights with null optional fields in schema v2', () => {
  const doc = MetaCrdtDoc.bootstrap(
    { ...workspace, sources: [source('a')] },
    [],
  );
  const { author: _author, ...withoutAuthor } = highlight;
  doc.highlights.set(highlight.id, {
    ...withoutAuthor,
    annotation: 'Keep this comment',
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
  expect(projected.sourceFiles[0].source.highlights).toEqual([]);
  expect(projected.warnings).toEqual([
    { kind: 'highlight', id: 'blank', reason: 'Invalid highlight' },
    { kind: 'highlight', id: 'highlight', reason: 'Invalid highlight' },
    { kind: 'highlight', id: 'invalid', reason: 'Invalid highlight' },
  ]);
});

test('source attachment references follow conflict suffixes and reject malformed targets', () => {
  const hash = 'a'.repeat(64);
  const doc = MetaCrdtDoc.bootstrap(workspace, []);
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
        attachments: [{ kind: 'pdf', path: 'sources/fake.pdf', sha256: hash }],
      }),
      id !== 'unlinked' ? id : undefined,
    );
  }
  const projected = projectMetadata(doc);
  for (const source of projected.workspace.sources) {
    expect(source.attachments).toEqual(
      source.id === 'second'
        ? [{ kind: 'epub', path: 'sources/book~second.epub', sha256: hash }]
        : [],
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
      ...workspace,
      sources: [source('a', { readBy: ['alice'] }), source('b')],
    },
    [],
  );
  const right = new MetaCrdtDoc();
  right.import(left.exportSnapshot());

  const projected = projectMetadata(right).workspace.sources;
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
    projectMetadata(left).workspace.sources.find((s) => s.id === 'a')?.readBy,
  ).toEqual(['bob']);
  expect(
    projectMetadata(right).workspace.sources.find((s) => s.id === 'a')?.readBy,
  ).toEqual(['bob']);

  // Deleting a source cleans up its sourceReadBy entry.
  left.deleteSource('a');
  expect(left.sourceReadBy.get('a')).toBeUndefined();

  // Removing the last user omits readBy cleanly.
  right.setSourceReadBy('b', 'bob', true);
  right.setSourceReadBy('b', 'bob', false);
  expect(
    projectMetadata(right).workspace.sources.find((s) => s.id === 'b')?.readBy,
  ).toBeUndefined();
});

test('quarantines non-LoroMap source entries instead of projecting plain values', () => {
  const doc = MetaCrdtDoc.bootstrap(workspace, []);
  doc.sources.set('plain-source', {
    title: 'Plain JSON value',
    citekey: 'plain2026',
    type: 'article',
    authors: [],
    tags: [],
  });
  const projected = projectMetadata(doc);
  expect(projected.workspace.sources).toEqual([]);
  expect(projected.warnings).toContainEqual({
    kind: 'source',
    id: 'plain-source',
    reason: 'Invalid or colliding source path',
  });
});

test('attachmentDocs is authoritative and ignores stray primary pointers', () => {
  const primary = {
    kind: 'pdf' as const,
    path: 'sources/main.pdf',
    sha256: 'a'.repeat(64),
  };
  const extra = {
    kind: 'pdf' as const,
    path: 'sources/extra.pdf',
    sha256: 'b'.repeat(64),
  };
  const doc = MetaCrdtDoc.bootstrap({ ...workspace, sources: [source('a')] }, [
    { path: 'sources', kind: 'folder', docId: 'root' },
    { path: primary.path, kind: 'blob', docId: 'main', blobId: primary.sha256 },
    { path: extra.path, kind: 'blob', docId: 'extra', blobId: extra.sha256 },
  ]);
  doc.setPrimaryAttachment('a', 'main');
  const snapshot = () => {
    const replica = new MetaCrdtDoc();
    replica.import(doc.exportSnapshot());
    const result = projectMetadata(replica);
    expect(result.warnings).toEqual([]);
    return result.workspace.sources[0];
  };
  // Without an entry in attachmentDocs, primaryAttachmentDocId alone projects nothing.
  expect(snapshot().attachments).toEqual([]);

  doc.setAttachment('a', 'extra', {});
  expect(snapshot().attachments).toEqual([extra]);

  doc.setAttachment('a', 'main', { name: 'Paper' });
  doc.setAttachment('a', 'extra');
  expect(snapshot().attachments).toEqual([{ ...primary, name: 'Paper' }]);
  doc.setAttachment('a', 'extra', {});
  doc.setAttachment('a', 'main');
  const data = doc.sources.ensureMergeableMap('a');
  expect(data.get('primaryAttachmentDocId')).toBeUndefined();
  expect(snapshot().attachments).toEqual([extra]);
  doc.setAttachment('a', 'extra');
  expect(snapshot().attachments).toEqual([]);
});

for (const deleteBlob of [false, true]) {
  test(`concurrent v2 promote vs detach does not resurrect removed attachment (${deleteBlob ? 'deleted blob' : 'shared blob'})`, () => {
    const main = {
      kind: 'pdf' as const,
      path: 'sources/main.pdf',
      sha256: 'a'.repeat(64),
    };
    const extra = {
      kind: 'pdf' as const,
      path: 'sources/extra.pdf',
      sha256: 'b'.repeat(64),
    };
    const left = MetaCrdtDoc.bootstrap(
      { ...workspace, sources: [source('a')] },
      [
        { path: 'sources', kind: 'folder', docId: 'root' },
        { path: main.path, kind: 'blob', docId: 'main', blobId: main.sha256 },
        {
          path: extra.path,
          kind: 'blob',
          docId: 'extra',
          blobId: extra.sha256,
        },
      ],
    );
    left.setAttachment('a', 'extra', {});
    left.setAttachment('a', 'main', {});
    left.setPrimaryAttachment('a', 'extra');

    const right = new MetaCrdtDoc();
    right.import(left.exportSnapshot());
    const common = left.versionVector();

    // Replica A promotes main to primary.
    left.setPrimaryAttachment('a', 'main');

    // Replica B detaches main (and optionally deletes its manifest blob).
    right.setAttachment('a', 'main');
    if (deleteBlob) {
      const node = right.manifest
        .nodes()
        .find((entry) => entry.data.get('docId') === 'main');
      if (!node) throw new Error('Missing main manifest node');
      right.deleteManifestEntry(node.id);
    }

    const leftDelta = left.exportUpdates(common);
    left.import(right.exportUpdates(common));
    right.import(leftDelta);

    const projectedLeft = projectMetadata(left);
    const projectedRight = projectMetadata(right);
    expect(projectedRight).toEqual(projectedLeft);
    expect(projectedLeft.warnings).toEqual([]);
    expect(projectedLeft.workspace.sources[0].attachments).toEqual([extra]);
    left.free();
    right.free();
  });
}

test('concurrent additions to one source converge without replacing its primary', () => {
  const path = 'sources/paper.pdf';
  const sha256 = 'a'.repeat(64);
  const left = MetaCrdtDoc.bootstrap(
    {
      ...workspace,
      sources: [source('a', { attachments: [{ path, kind: 'pdf', sha256 }] })],
    },
    [
      { path: 'sources', kind: 'folder', docId: 'root' },
      { path, kind: 'blob', docId: 'main', blobId: sha256 },
    ],
  );
  const right = new MetaCrdtDoc();
  right.import(left.exportSnapshot());
  const common = left.versionVector();
  for (const [doc, key] of [
    [left, 'b'],
    [right, 'c'],
  ] as const) {
    const root = doc.manifest
      .nodes()
      .find((node) => node.data.get('docId') === 'root');
    if (!root) throw new Error('Missing root');
    doc.createManifestEntry(
      { docId: key, kind: 'blob', name: 'paper-2.pdf', blobId: key.repeat(64) },
      root.id,
    );
    doc.setAttachment('a', key, { name: key });
  }
  const update = left.exportUpdates(common);
  left.import(right.exportUpdates(common));
  right.import(update);
  const projected = projectMetadata(left);
  expect(projectMetadata(right)).toEqual(projected);
  const paper = projected.workspace.sources[0];
  expect(paper.attachments[0]?.sha256).toBe(sha256);
  expect(paper.attachments.slice(1).map((file) => file.name)).toEqual([
    'b',
    'c',
  ]);
  expect(
    new Set(paper.attachments.slice(1).map((file) => file.path)).size,
  ).toBe(2);
});

test('smart collections survive sync and concurrent changes to separate filters', () => {
  const entry = {
    id: 'a',
    query: '',
    name: 'Tests',
    match: 'all' as const,
    collection: '',
    rules: [{ field: 'tag' as const, operator: 'is' as const, value: 'test' }],
  };
  const left = MetaCrdtDoc.bootstrap(
    { ...workspace, smartCollections: [entry] },
    [],
  );
  const right = new MetaCrdtDoc();
  right.import(left.exportSnapshot());
  expect(projectMetadata(right).workspace.smartCollections).toEqual([entry]);
  left.smartCollections.set('a', { ...entry, name: 'Renamed' });
  right.smartCollections.set('b', { ...entry, id: 'b' });
  left.import(right.exportSnapshot());
  expect(
    projectMetadata(left).workspace.smartCollections?.map((f) => f.name),
  ).toEqual(['Renamed', 'Tests']);
  left.free();
  right.free();
});

test('projection strips stray legacy keys from CRDT source maps', () => {
  const doc = MetaCrdtDoc.bootstrap(
    {
      ...workspace,
      sources: [
        source('a', {
          attachments: [
            { path: 'sources/a.pdf', kind: 'pdf', sha256: 'a'.repeat(64) },
          ],
        }),
      ],
    },
    [
      { path: 'sources', kind: 'folder', docId: 'root' },
      {
        path: 'sources/a.pdf',
        kind: 'blob',
        docId: 'a.pdf',
        blobId: 'a'.repeat(64),
      },
    ],
  );
  const map = doc.sources.ensureMergeableMap('a');
  map.set('attachmentDocId', 'legacy');
  map.free();
  const projected = projectMetadata(doc);
  expect(projected.warnings).toEqual([]);
  expect('attachmentDocId' in projected.workspace.sources[0]).toBe(false);
  doc.free();
});

test('ensureManifestFolder picks the projected winner across duplicate sibling folders', () => {
  const doc = MetaCrdtDoc.bootstrap(workspace, [
    { path: 'notes', kind: 'folder', docId: 'notes-root' },
  ]);
  const notesRoot = doc.manifest
    .roots()
    .find((node) => node.data.get('docId') === 'notes-root');
  if (!notesRoot) throw new Error('Missing notes root');
  // Insert losing docId 'z' before winning docId 'a'.
  doc.createManifestEntry(
    { docId: 'z', kind: 'folder', name: 'assets' },
    notesRoot.id,
  );
  const winnerId = doc.createManifestEntry(
    { docId: 'a', kind: 'folder', name: 'assets' },
    notesRoot.id,
  );
  const resolved = doc.ensureManifestFolder('notes', 'assets');
  expect(resolved).toBe(winnerId);
  doc.createManifestEntry(
    {
      docId: 'img-1',
      kind: 'blob',
      name: 'figure.png',
      blobId: 'f'.repeat(64),
    },
    resolved,
  );
  const paths = projectMetadata(doc).entries.map((entry) => entry.path);
  expect(paths).toContain('notes/assets/figure.png');
  expect(paths).not.toContain('notes/assets~z/figure.png');
  doc.free();

  // Capitalized root 'Notes' must be ignored and mixed-case 'notes/Assets' must not produce broken paths.
  const mixed = MetaCrdtDoc.bootstrap(workspace, []);
  mixed.createManifestEntry({ docId: '0-bad', kind: 'folder', name: 'Notes' });
  const realNotes = mixed.createManifestEntry({
    docId: 'z-notes',
    kind: 'folder',
    name: 'notes',
  });
  expect(mixed.ensureManifestFolder('notes')).toBe(realNotes);
  mixed.createManifestEntry(
    { docId: 'a-upper', kind: 'folder', name: 'Assets' },
    realNotes,
  );
  expect(() => mixed.ensureManifestFolder('notes', 'assets')).toThrow(
    'Folder unavailable: notes/assets',
  );
  mixed.free();
});

test('concurrent rename and page label extraction merge per attachment field', () => {
  const pdf = {
    kind: 'pdf' as const,
    path: 'sources/paper.pdf',
    sha256: 'a'.repeat(64),
    name: 'Old',
    pageLabels: ['1'],
  };
  const left = MetaCrdtDoc.bootstrap(
    { ...workspace, sources: [{ ...source('a'), attachments: [pdf] }] },
    [{ ...pdf, kind: 'blob', docId: 'paper', blobId: pdf.sha256 }],
  );
  const right = new MetaCrdtDoc();
  try {
    right.import(left.exportSnapshot());
    left.setAttachment('a', 'paper', { ...pdf, name: 'New' });
    right.setAttachment('a', 'paper', { ...pdf, pageLabels: ['i'] });
    left.import(right.exportUpdates());
    right.import(left.exportUpdates());
    expect(projectMetadata(left).workspace.sources[0].attachments).toEqual([
      { ...pdf, name: 'New', pageLabels: ['i'] },
    ]);
    expect(projectMetadata(right)).toEqual(projectMetadata(left));
    left.setAttachment('a', 'paper');
    left.setAttachment('a', 'paper', {});
    expect(
      projectMetadata(left).workspace.sources[0].attachments[0].name,
    ).toBeUndefined();
  } finally {
    left.free();
    right.free();
  }
});

test('projection distinguishes membership maps from JSON lookalikes and ignores deleted entries', () => {
  const doc = MetaCrdtDoc.bootstrap(
    {
      ...workspace,
      collections: ['real', 'fake'].map((id) => ({
        id,
        name: id,
        createdAt: time,
        parentId: null,
      })),
      sources: [
        source('a', { collectionIds: ['real'], readBy: ['z', 'b', 'gone'] }),
        source('b'),
        source('deleted'),
      ],
    },
    [],
  );
  try {
    doc.deleteSource('deleted');
    doc.setSourceReadBy('a', 'gone', false);
    const readers = doc.sourceReadBy.ensureMergeableMap('a');
    readers.set('fake', { tag: true });
    const inactive = readers.ensureMergeableMap('inactive');
    inactive.set('tag', 1);
    inactive.free();
    readers.free();
    doc.sourceReadBy.set('b', { fake: { tag: true } });
    const a = doc.sources.ensureMergeableMap('a');
    const memberships = a.ensureMergeableMap('collectionIds');
    memberships.set('fake', { tag: true });
    memberships.free();
    a.free();
    const b = doc.sources.ensureMergeableMap('b');
    b.set('collectionIds', { fake: { tag: true } });
    b.free();
    doc.sources.set('bad', source('bad'));
    const invalid = doc.highlights.ensureMergeableMap(highlight.id);
    for (const [key, value] of Object.entries(highlight))
      invalid.set(key, value);
    invalid.free();
    const result = projectMetadata(doc);
    expect(result.workspace.sources).toEqual([
      source('a', { collectionIds: ['real'], readBy: ['b', 'z'] }),
      source('b'),
    ]);
    expect(result.warnings).toEqual([
      { kind: 'highlight', id: highlight.id, reason: 'Invalid highlight' },
      { kind: 'source', id: 'bad', reason: 'Invalid or colliding source path' },
    ]);
    // A non-JSON register forces the handle-based fallback.
    doc.sources.set('bad', Uint8Array.of(1));
    expect(projectMetadata(doc)).toEqual(result);
  } finally {
    doc.free();
  }
});

test('same-name roots of another type do not hide metadata maps after sync', () => {
  for (const root of ['sources', 'sourceReadBy', 'highlights']) {
    const doc = MetaCrdtDoc.bootstrap(
      {
        ...workspace,
        sources: [source('a', { readBy: ['ada'], highlights: [highlight] })],
      },
      [],
    );
    const replica = new MetaCrdtDoc();
    const text = doc.loro.getText(root);
    try {
      const expected = projectMetadata(doc);
      text.insert(0, 'unrelated');
      replica.import(doc.exportSnapshot());
      expect(projectMetadata(replica)).toEqual(expected);
    } finally {
      text.free();
      replica.free();
      doc.free();
    }
  }
});

test('large workspace snapshot with freehand ink strokes stays far below the 32 MiB cap', () => {
  const sha = 'a'.repeat(64);
  const sourceCount = 200;
  const highlightsPerSource = 5;
  const sources = Array.from({ length: sourceCount }, (_, i) =>
    source(`src-${i}`, {
      citekey: `author${i}2026`,
      title: `Empirical study ${i} on scalable research workflows`,
      authors: [{ kind: 'person', first: 'Ada', last: `Lovelace${i}` }],
      year: '2026',
      abstract: `Abstract ${i} evaluating reproducibility and citation synthesis.`,
      tags: ['scale', `topic-${i % 10}`],
      attachments: [{ kind: 'pdf', path: `sources/src-${i}.pdf`, sha256: sha }],
      highlights: Array.from({ length: highlightsPerSource }, (_, h) => ({
        id: `hl-${i}-${h}`,
        sourceId: `src-${i}`,
        attachmentSha256: sha,
        anchor:
          h === highlightsPerSource - 1
            ? {
                kind: 'pdf' as const,
                page: 1,
                rects: [{ x: 0.1, y: 0.2, width: 0.35, height: 0.08 }],
                strokes: [
                  {
                    width: 0.004,
                    style: 'pen' as const,
                    points: Array.from({ length: 32 }, (_, p) => ({
                      x: 0.1 + p * 0.01,
                      y: 0.2 + Math.sin(p * 0.3) * 0.03,
                    })),
                  },
                ],
              }
            : {
                kind: 'pdf' as const,
                page: (h % 8) + 1,
                rects: [
                  { x: 0.12, y: 0.2 + h * 0.05, width: 0.7, height: 0.02 },
                ],
              },
        text: h === highlightsPerSource - 1 ? '' : `Finding ${i}-${h}`,
        annotation: h === 0 ? `Note on ${i}` : undefined,
        color: 'amber' as const,
        createdAt: time,
        updatedAt: time,
      })),
    }),
  );
  const manifest = sources.map((item) => ({
    path: item.attachments[0].path,
    docId: `blob-${item.id}`,
    kind: 'blob' as const,
    blobId: sha,
    sizeBytes: 250_000,
  }));
  const doc = MetaCrdtDoc.bootstrap({ ...workspace, sources }, manifest);
  const replica = new MetaCrdtDoc();
  try {
    const snapshot = doc.exportSnapshot();
    // Budget one fifth of a 1,000-source fixture, leaving 75% of the cap free.
    expect(snapshot.byteLength).toBeLessThan(MAX_SNAPSHOT_BYTES / 20);
    replica.import(snapshot);
    const projected = projectMetadata(replica);
    expect(projected.workspace.sources).toHaveLength(sourceCount);
    const highlights = projected.workspace.sources.flatMap(
      (item) => item.highlights,
    );
    expect(highlights).toHaveLength(sourceCount * highlightsPerSource);
    const strokes = highlights.flatMap(({ anchor }) =>
      anchor.kind === 'pdf' ? (anchor.strokes ?? []) : [],
    );
    expect(strokes).toHaveLength(sourceCount);
    expect(strokes.every((stroke) => stroke.points.length === 32)).toBe(true);
  } finally {
    replica.free();
    doc.free();
  }
});
