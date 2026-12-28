import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  decodeFrame,
  encodeFrame,
  type Frame,
  type HostedWorkspace,
  LORO_BINARY_FORMAT_VERSION,
  META_DOC_ID,
  WIRE_PROTOCOL_VERSION,
} from '@ziegel-app/sync-protocol';
import { DiskSyncStorage } from '../src/main/sync/storage';
import { WorkspaceManager } from '../src/main/workspace-manager';
import { createSyncHarness } from './helpers/sync-harness';
import { trackTempDirs } from './helpers/temp-dir';

const { makeTempDir, removeTempDirs } = trackTempDirs();
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
  await removeTempDirs();
});

const SAMPLE_PNG = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0,
  0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 10, 73, 68, 65, 84, 120,
  156, 99, 0, 1, 0, 0, 5, 0, 1, 13, 10, 45, 180, 0, 0, 0, 0, 73, 69, 78, 68,
  174, 66, 96, 130,
]);

const OTHER_PNG = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 2, 0,
  0, 0, 2, 8, 6, 0, 0, 0, 114, 182, 13, 36, 0, 0, 0, 10, 73, 68, 65, 84, 120,
  156, 99, 0, 1, 0, 0, 5, 0, 1, 13, 10, 45, 180, 0, 0, 0, 0, 73, 69, 78, 68,
  174, 66, 96, 130,
]);

async function createManager() {
  const root = await makeTempDir('ziegel-copy-');
  const registryDir = join(root, 'registry');
  const workspacesDir = join(root, 'workspaces');
  const scratch = join(root, 'scratch');
  await mkdir(scratch, { recursive: true });
  const manager = new WorkspaceManager({
    registryDir,
    getWorkspacesDir: () => workspacesDir,
  });
  return { root, registryDir, workspacesDir, scratch, manager };
}

function pdfHighlightInput(sha256: string, text: string, annotation?: string) {
  return {
    attachmentSha256: sha256,
    anchor: {
      kind: 'pdf' as const,
      page: 1,
      rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
    },
    text,
    ...(annotation ? { annotation } : {}),
    color: 'amber' as const,
  };
}

describe('copyToWorkspace', () => {
  test('copies sources and nested collections with leak-safe default highlights, dedupe, cache, and new workspace creation', async () => {
    const { scratch, workspacesDir, manager } = await createManager();
    const pdf1 = join(scratch, 'one.pdf');
    const pdf2 = join(scratch, 'two.pdf');
    await writeFile(pdf1, '%PDF-1.7\n%one\n');
    await writeFile(pdf2, '%PDF-1.7\n%two\n');

    const dest = await manager.createManagedWorkspace('Shared Lab');
    const existingCol = await manager.addCollection({
      name: 'Inbox',
      parentId: null,
    });
    const destDup = await manager.addSource({
      title: 'Already Present',
      doi: '10.1000/dup-1',
    });

    const origin = await manager.createManagedWorkspace('Personal Research');
    const theory = await manager.addCollection({
      name: 'Theory',
      parentId: null,
    });
    const methods = await manager.addCollection({
      name: 'Methods',
      parentId: theory.id,
    });
    const src1 = await manager.addSource({
      title: 'Foundations of Cognition',
      authors: [{ kind: 'person', first: 'Ada', last: 'Lovelace' }],
      year: '2024',
      localFilePath: pdf1,
      collectionIds: [theory.id],
    });
    const src2 = await manager.addSource({
      title: 'Experimental Protocol',
      authors: [{ kind: 'person', first: 'Alan', last: 'Turing' }],
      year: '2025',
      localFilePath: pdf2,
      collectionIds: [methods.id],
    });
    const srcDup = await manager.addSource({
      title: 'Already Present (copy)',
      doi: '10.1000/dup-1',
      collectionIds: [methods.id],
    });

    // Put a Nosco cache file for src1
    const sha1 = src1.attachments[0]?.sha256 ?? '';
    await mkdir(join(origin.path, '.ziegel/cache'), { recursive: true });
    await writeFile(
      join(origin.path, `.ziegel/cache/${sha1}.json`),
      JSON.stringify({ cached: true }),
    );

    await manager.addHighlight(
      src1.id,
      pdfHighlightInput(sha1, 'Private passage', 'My private note'),
    );

    // 1. Default copy of nested collection: includeHighlights defaults to false, recreates hierarchy
    const res = await manager.copyToWorkspace({
      destination: { kind: 'existing', workspaceId: dest.workspace.meta.id },
      selection: {
        kind: 'sources',
        collectionIds: [theory.id],
      },
    });

    expect(res).toMatchObject({
      destinationWorkspaceId: dest.workspace.meta.id,
      destinationWorkspaceName: 'Shared Lab',
      createdWorkspace: false,
      copiedSources: 2,
      skippedSources: 1,
      copiedCollections: 2,
      copiedHighlights: 0,
    });

    // Active workspace stays Personal Research
    expect((await manager.getActiveWorkspace())?.workspace.meta.id).toBe(
      origin.workspace.meta.id,
    );

    // Inspect destination collections & sources
    const destCollections = await manager.listWorkspaceCollections(
      dest.workspace.meta.id,
    );
    const destTheory = destCollections.collections.find(
      (c) => c.name === 'Theory',
    );
    const destMethods = destCollections.collections.find(
      (c) => c.name === 'Methods',
    );
    expect(destTheory?.parentId).toBeNull();
    expect(destMethods?.parentId).toBe(destTheory?.id);

    const destSources = await manager.listWorkspaceSources(
      dest.workspace.meta.id,
    );
    const copied1 = destSources.find(
      (s) => s.title === 'Foundations of Cognition',
    );
    const copied2 = destSources.find(
      (s) => s.title === 'Experimental Protocol',
    );
    const updatedDup = destSources.find((s) => s.id === destDup.id);
    expect(copied1).toBeDefined();
    expect(copied1?.highlights).toEqual([]);
    expect(copied1?.collectionIds).toEqual([destTheory?.id]);
    expect(copied2?.collectionIds).toEqual([destMethods?.id]);
    // Duplicate source was skipped (not duplicated), and added to recreated subcollection
    expect(updatedDup?.collectionIds).toContain(destMethods?.id);
    // Nosco cache was copied to destination
    expect(
      await readFile(join(dest.path, `.ziegel/cache/${sha1}.json`), 'utf8'),
    ).toBe(JSON.stringify({ cached: true }));
    // Quiet lineage recorded in importOrigins
    expect(copied1?.importOrigins).toContain(
      `ziegel:${origin.workspace.meta.id}:${src1.id}`,
    );

    // 2. Copy single source targeting existing destination collection with includeHighlights: true into a NEW workspace
    const newRes = await manager.copyToWorkspace({
      destination: { kind: 'new', name: 'Seminar 2026' },
      selection: {
        kind: 'sources',
        sourceIds: [src1.id, src2.id],
        includeHighlights: true,
      },
    });
    expect(newRes).toMatchObject({
      destinationWorkspaceName: 'Seminar 2026',
      createdWorkspace: true,
      copiedSources: 2,
      copiedHighlights: 1,
    });
    // Still in Personal Research!
    expect((await manager.getActiveWorkspace())?.workspace.meta.id).toBe(
      origin.workspace.meta.id,
    );
    // New workspace is registered in recents and lives under workspacesDir
    const recents = await manager.listRecentWorkspaces();
    const createdEntry = recents.find(
      (e) => e.id === newRes.destinationWorkspaceId,
    );
    expect(createdEntry?.name).toBe('Seminar 2026');
    expect(createdEntry?.path.startsWith(workspacesDir)).toBe(true);
    const newSources = await manager.listWorkspaceSources(
      newRes.destinationWorkspaceId,
    );
    const newSrc1 = newSources.find(
      (s) => s.title === 'Foundations of Cognition',
    );
    expect(newSrc1?.highlights).toHaveLength(1);
    expect(newSrc1?.highlights[0].annotation).toBe('My private note');

    // 3. Target existing collection placement for sources
    const src3 = await manager.addSource({
      title: 'Standalone Paper',
      year: '2026',
    });
    const targetRes = await manager.copyToWorkspace({
      destination: { kind: 'existing', workspaceId: dest.workspace.meta.id },
      selection: {
        kind: 'sources',
        sourceIds: [src3.id],
        collectionPlacement: { mode: 'target', collectionId: existingCol.id },
      },
    });
    expect(targetRes.copiedSources).toBe(1);
    const afterTarget = await manager.listWorkspaceSources(
      dest.workspace.meta.id,
    );
    expect(
      afterTarget.find((s) => s.title === 'Standalone Paper')?.collectionIds,
    ).toEqual([existingCol.id]);

    // 4. Reject copying into the active workspace itself
    await expect(
      manager.copyToWorkspace({
        destination: {
          kind: 'existing',
          workspaceId: origin.workspace.meta.id,
        },
        selection: { kind: 'sources', sourceIds: [srcDup.id] },
      }),
    ).rejects.toThrow('Choose a different destination workspace.');
  });

  test('copies notes and note collections with embedded highlights, assets, cited sources, collision rewrites, and without crawling wikilinks', async () => {
    const { scratch, manager } = await createManager();
    const pdfA = join(scratch, 'alpha.pdf');
    const pdfB = join(scratch, 'beta.pdf');
    await writeFile(pdfA, '%PDF-1.7\n%alpha\n');
    await writeFile(pdfB, '%PDF-1.7\n%beta\n');

    // Set up destination with a colliding citekey, a colliding note filename, and a colliding asset filename
    const dest = await manager.createManagedWorkspace('Destination');
    const destCollisionSource = await manager.addSource({
      title: 'Unrelated Dest Paper',
      authors: [{ kind: 'person', first: 'Jane', last: 'Smith' }],
      year: '2021',
    });
    await manager.updateSource(destCollisionSource.id, {
      citekey: 'smith2021',
    });
    const destAlreadyPresent = await manager.addSource({
      title: 'Shared Core Paper',
      doi: '10.1000/shared-core',
      localFilePath: pdfA,
    });
    await manager.createNote('notes/reading.md', '# Existing Dest Reading\n');
    await mkdir(join(dest.path, 'notes/assets'), { recursive: true });
    await writeFile(join(dest.path, 'notes/assets/diagram.png'), OTHER_PNG);

    // Set up origin workspace
    const origin = await manager.createManagedWorkspace('Origin');
    const notesRootCol = await manager.addNoteCollection({
      name: 'Reading Notes',
      parentId: null,
    });
    const notesSubCol = await manager.addNoteCollection({
      name: 'Deep Dives',
      parentId: notesRootCol.id,
    });

    const coreSource = await manager.addSource({
      title: 'Shared Core Paper',
      doi: '10.1000/shared-core',
      localFilePath: pdfA,
    });
    const citedSource = await manager.addSource({
      title: 'Cited Paper By Smith',
      authors: [{ kind: 'person', first: 'John', last: 'Smith' }],
      year: '2021',
      localFilePath: pdfB,
    });
    await manager.updateSource(citedSource.id, { citekey: 'smith2021' });

    const shaA = coreSource.attachments[0]?.sha256 ?? '';
    const shaB = citedSource.attachments[0]?.sha256 ?? '';
    const hlEmbedded = await manager.addHighlight(
      coreSource.id,
      pdfHighlightInput(shaA, 'Embedded passage on core paper'),
    );
    const hlPrivateOnCore = await manager.addHighlight(
      coreSource.id,
      pdfHighlightInput(shaA, 'Private unembedded highlight'),
    );
    const hlPrivateOnCited = await manager.addHighlight(
      citedSource.id,
      pdfHighlightInput(shaB, 'Private highlight on cited source'),
    );

    await mkdir(join(origin.path, 'notes/assets'), { recursive: true });
    await writeFile(join(origin.path, 'notes/assets/diagram.png'), SAMPLE_PNG);
    await manager.createNote('notes/secret-linked.md', '# Secret Note\n');

    const noteContent = [
      '# Reading Notes',
      '',
      'See [@smith2021, p. 4] and @smith2021 for details.',
      '',
      `![[hl:${hlEmbedded.id}]]`,
      '',
      '![Diagram](assets/diagram.png)',
      '',
      'Related thought: [[Secret Note]]',
      '',
    ].join('\n');
    await manager.createNote('notes/reading.md', noteContent, notesSubCol.id);

    // 1. Push note collection with default options:
    // includeCitedSources: true, includeAllSourceHighlights: false
    const res = await manager.copyToWorkspace({
      destination: { kind: 'existing', workspaceId: dest.workspace.meta.id },
      selection: {
        kind: 'notes',
        noteCollectionIds: [notesRootCol.id],
      },
    });

    expect(res.copiedNotes).toBe(1);
    expect(res.copiedNoteCollections).toBe(2);
    expect(res.copiedNoteAssets).toBe(1);
    expect(res.copiedSources).toBe(1); // citedSource copied; coreSource deduped!
    expect(res.skippedSources).toBe(1);
    expect(res.copiedHighlights).toBe(1); // ONLY hlEmbedded!
    expect(res.notePaths).toEqual(['notes/reading-copy.md']);

    // Verify destination state
    const destSnap = await manager.openRecent(dest.workspace.meta.id);
    // Wikilinked note was NOT crawled!
    expect(destSnap.notes.map((n) => n.path).sort()).toEqual([
      'notes/reading-copy.md',
      'notes/reading.md',
    ]);
    // Note collection hierarchy recreated & membership assigned
    const destRoot = destSnap.workspace.noteCollections.find(
      (c) => c.name === 'Reading Notes',
    );
    const destSub = destSnap.workspace.noteCollections.find(
      (c) => c.name === 'Deep Dives',
    );
    expect(destRoot?.parentId).toBeNull();
    expect(destSub?.parentId).toBe(destRoot?.id);
    expect(
      destSnap.workspace.noteCollectionIds['notes/reading-copy.md'],
    ).toEqual([destSub?.id]);

    // Existing dest coreSource received ONLY the embedded highlight (not the private one!)
    const destCore = destSnap.workspace.sources.find(
      (s) => s.id === destAlreadyPresent.id,
    );
    expect(destCore?.highlights).toHaveLength(1);
    const newEmbeddedId = destCore?.highlights[0].id;
    expect(newEmbeddedId).toBeDefined();
    expect(newEmbeddedId).not.toBe(hlEmbedded.id);
    expect(destCore?.highlights[0].text).toBe('Embedded passage on core paper');

    // Copied citedSource got a non-colliding citekey and NO highlights
    const destCited = destSnap.workspace.sources.find(
      (s) => s.title === 'Cited Paper By Smith',
    );
    expect(destCited).toBeDefined();
    expect(destCited?.citekey).not.toBe('smith2021');
    expect(destCited?.highlights).toEqual([]);

    // Copied note has rewritten highlight embed, rewritten citekey, renamed colliding asset, and untouched wikilink
    const copiedNoteText = await manager.readNote('notes/reading-copy.md');
    expect(copiedNoteText).toContain(`![[hl:${newEmbeddedId}]]`);
    expect(copiedNoteText).not.toContain(`![[hl:${hlEmbedded.id}]]`);
    expect(copiedNoteText).toContain(`[@${destCited?.citekey}, p. 4]`);
    expect(copiedNoteText).toContain(`@${destCited?.citekey}`);
    expect(copiedNoteText).toContain('![Diagram](assets/diagram-copy.png)');
    expect(copiedNoteText).toContain('[[Secret Note]]');
    // Both original destination asset and renamed copied asset exist with intact bytes
    expect(
      new Uint8Array(
        await readFile(join(dest.path, 'notes/assets/diagram.png')),
      ),
    ).toEqual(OTHER_PNG);
    expect(
      new Uint8Array(
        await readFile(join(dest.path, 'notes/assets/diagram-copy.png')),
      ),
    ).toEqual(SAMPLE_PNG);

    // 2. Now copy the note to a NEW workspace with includeAllSourceHighlights: true
    await manager.openRecent(origin.workspace.meta.id);
    const allHlRes = await manager.copyToWorkspace({
      destination: { kind: 'new', name: 'Full Copy' },
      selection: {
        kind: 'notes',
        notePaths: ['notes/reading.md'],
        includeAllSourceHighlights: true,
      },
    });
    expect(allHlRes.copiedHighlights).toBe(3); // hlEmbedded + hlPrivateOnCore + hlPrivateOnCited
    const fullSources = await manager.listWorkspaceSources(
      allHlRes.destinationWorkspaceId,
    );
    expect(
      fullSources
        .find((s) => s.title === 'Shared Core Paper')
        ?.highlights.map((h) => h.text),
    ).toEqual([hlEmbedded.text, hlPrivateOnCore.text]);
    expect(
      fullSources
        .find((s) => s.title === 'Cited Paper By Smith')
        ?.highlights.map((h) => h.text),
    ).toEqual([hlPrivateOnCited.text]);
  });

  test('copies Typst file graph and Typst folder with includes, imports, assets, cited sources, and collision rewrites', async () => {
    const { scratch, manager } = await createManager();
    const pdf = join(scratch, 'ref.pdf');
    await writeFile(pdf, '%PDF-1.7\n%ref\n');

    // Destination with colliding citekey + colliding main.typ + colliding paper/ folder
    const dest = await manager.createManagedWorkspace('Target Manuscript');
    const colliding = await manager.addSource({
      title: 'Other Paper',
      authors: [{ kind: 'person', first: 'A', last: 'Doe' }],
      year: '2020',
    });
    await manager.updateSource(colliding.id, { citekey: 'doe2020' });
    await manager.createTypstFile('typst/main.typ', '= Existing Main\n');
    await manager.createTypstFolder('typst/paper');

    // Origin workspace
    const origin = await manager.createManagedWorkspace('Source Manuscript');
    const cited = await manager.addSource({
      title: 'Original Doe Study',
      authors: [{ kind: 'person', first: 'J', last: 'Doe' }],
      year: '2020',
      localFilePath: pdf,
    });
    await manager.updateSource(cited.id, { citekey: 'doe2020' });
    await manager.addHighlight(
      cited.id,
      pdfHighlightInput(cited.attachments[0]?.sha256 ?? '', 'Do not leak'),
    );

    await manager.createTypstFolder('typst/shared');
    await manager.createTypstFile(
      'typst/shared/macros.typ',
      '#let emph-cite() = cite(<doe2020>)\n',
    );
    await manager.createTypstFile(
      'typst/chapter.typ',
      [
        '= Chapter 1 <sec-one>',
        'See @doe2020 and @sec-one and #image("fig.png").',
      ].join('\n'),
    );
    await manager.createTypstFile(
      'typst/main.typ',
      [
        '#import "@preview/cetz:0.2.0": canvas',
        '#import "shared/macros.typ": emph-cite',
        '#include "chapter.typ"',
        '#bibliography("../references.bib")',
      ].join('\n'),
    );
    await writeFile(join(origin.path, 'typst/fig.png'), SAMPLE_PNG);

    // 1. Copy single Typst file (graph walk!)
    const fileRes = await manager.copyToWorkspace({
      destination: { kind: 'existing', workspaceId: dest.workspace.meta.id },
      selection: {
        kind: 'typst',
        path: 'typst/main.typ',
      },
    });

    expect(fileRes.copiedTypstFiles).toBe(3); // main.typ -> main-copy.typ, chapter.typ, shared/macros.typ
    expect(fileRes.copiedTypstAssets).toBe(1); // fig.png
    expect(fileRes.copiedSources).toBe(1); // cited
    expect(fileRes.copiedHighlights).toBe(0); // includeHighlights defaults to false

    const destSources = await manager.listWorkspaceSources(
      dest.workspace.meta.id,
    );
    const copiedDoe = destSources.find((s) => s.title === 'Original Doe Study');
    expect(copiedDoe).toBeDefined();
    expect(copiedDoe?.citekey).not.toBe('doe2020');
    expect(copiedDoe?.highlights).toEqual([]);

    // Main file renamed on collision; existing main.typ untouched
    expect(await readFile(join(dest.path, 'typst/main.typ'), 'utf8')).toBe(
      '= Existing Main\n',
    );
    const copiedMain = await readFile(
      join(dest.path, 'typst/main-copy.typ'),
      'utf8',
    );
    expect(copiedMain).toContain('#import "@preview/cetz:0.2.0": canvas');
    expect(copiedMain).toContain('#include "chapter.typ"');

    // Citekeys rewritten in chapter.typ and macros.typ; local label <sec-one> preserved!
    const copiedChapter = await readFile(
      join(dest.path, 'typst/chapter.typ'),
      'utf8',
    );
    expect(copiedChapter).toContain(`@${copiedDoe?.citekey}`);
    expect(copiedChapter).toContain('@sec-one');
    const copiedMacros = await readFile(
      join(dest.path, 'typst/shared/macros.typ'),
      'utf8',
    );
    expect(copiedMacros).toContain(`cite(<${copiedDoe?.citekey}>)`);
    expect(
      new Uint8Array(await readFile(join(dest.path, 'typst/fig.png'))),
    ).toEqual(SAMPLE_PNG);
    // Destination references.bib updated immediately
    const destBib = await readFile(join(dest.path, 'references.bib'), 'utf8');
    expect(destBib).toContain(copiedDoe?.citekey ?? '');

    // 2. Copy a Typst folder with nested subfolder (including empty subfolder) and folder collision
    await manager.createTypstFolder('typst/paper');
    await manager.createTypstFolder('typst/paper/empty-dir');
    await manager.createTypstFile(
      'typst/paper/doc.typ',
      '#import "../shared/macros.typ": emph-cite\nSee @doe2020.\n',
    );

    const folderRes = await manager.copyToWorkspace({
      destination: { kind: 'existing', workspaceId: dest.workspace.meta.id },
      selection: {
        kind: 'typst',
        path: 'typst/paper',
      },
    });
    expect(folderRes.copiedTypstFolders).toBe(2); // paper-copy + paper-copy/empty-dir
    expect(folderRes.copiedTypstFiles).toBe(1); // doc.typ (shared/macros.typ already existed? wait: macros.typ differed because of citekey!)
    expect(
      (await stat(join(dest.path, 'typst/paper-copy/empty-dir'))).isDirectory(),
    ).toBe(true);
    const copiedDoc = await readFile(
      join(dest.path, 'typst/paper-copy/doc.typ'),
      'utf8',
    );
    expect(copiedDoc).toContain(`@${copiedDoe?.citekey}`);
    // Verify origin is still active
    expect((await manager.getActiveWorkspace())?.workspace.meta.id).toBe(
      origin.workspace.meta.id,
    );
  });

  test('rewrites colliding Typst dependency/asset paths, supports includeCitedSources=false, and cleans up failed new workspace creation', async () => {
    const { scratch, workspacesDir, manager } = await createManager();
    const pdf = join(scratch, 'hl.pdf');
    await writeFile(pdf, '%PDF-1.7\n%hl\n');

    const dest = await manager.createManagedWorkspace('Dest Collide');
    await manager.createTypstFile('typst/main.typ', '= Existing\n');
    await manager.createTypstFile('typst/part.typ', '= Existing Part\n');
    await writeFile(join(dest.path, 'typst/chart.png'), OTHER_PNG);

    const origin = await manager.createManagedWorkspace('Origin Collide');
    const source = await manager.addSource({
      title: 'Metadata Only Manual Source',
      localFilePath: pdf,
    });
    await manager.addHighlight(
      source.id,
      pdfHighlightInput(source.attachments[0]?.sha256 ?? '', 'Important quote'),
    );
    await manager.createTypstFile(
      'typst/part.typ',
      `See @${source.citekey} and #image("chart.png").\n`,
    );
    await manager.createTypstFile('typst/main.typ', '#include "part.typ"\n');
    await writeFile(join(origin.path, 'typst/chart.png'), SAMPLE_PNG);

    // Copy with colliding part.typ + chart.png and includeHighlights: true
    const res = await manager.copyToWorkspace({
      destination: { kind: 'existing', workspaceId: dest.workspace.meta.id },
      selection: {
        kind: 'typst',
        path: 'typst/main.typ',
        includeCitedSources: true,
        includeHighlights: true,
      },
    });
    expect(res.copiedTypstFiles).toBe(2);
    expect(res.copiedTypstAssets).toBe(1);
    expect(res.copiedSources).toBe(1);
    expect(res.copiedHighlights).toBe(1);

    // Paths inside copied files were rewritten to the collision-free -copy names
    expect(await readFile(join(dest.path, 'typst/main-copy.typ'), 'utf8')).toBe(
      '#include "part-copy.typ"\n',
    );
    expect(
      await readFile(join(dest.path, 'typst/part-copy.typ'), 'utf8'),
    ).toContain('#image("chart-copy.png")');
    expect(
      new Uint8Array(await readFile(join(dest.path, 'typst/chart-copy.png'))),
    ).toEqual(SAMPLE_PNG);

    // Copy Typst file with includeCitedSources: false into a new workspace -> 0 sources copied
    const noCiteRes = await manager.copyToWorkspace({
      destination: { kind: 'new', name: 'Draft Only' },
      selection: {
        kind: 'typst',
        path: 'typst/main.typ',
        includeCitedSources: false,
      },
    });
    expect(noCiteRes.copiedSources).toBe(0);
    expect(noCiteRes.copiedTypstFiles).toBe(2);

    // Note copy with includeCitedSources: false skips cited-only sources
    await manager.createNote(
      'notes/cited-only.md',
      `# Cited Only\n\nMentions [@${source.citekey}].\n`,
    );
    const noteNoCite = await manager.copyToWorkspace({
      destination: {
        kind: 'existing',
        workspaceId: noCiteRes.destinationWorkspaceId,
      },
      selection: {
        kind: 'notes',
        notePaths: ['notes/cited-only.md'],
        includeCitedSources: false,
      },
    });
    expect(noteNoCite.copiedNotes).toBe(1);
    expect(noteNoCite.copiedSources).toBe(0);

    // Lineage dedupe for metadata-only source with edited title in destination
    const plainSource = await manager.addSource({
      title: 'Manual Unindexed Entry',
    });
    const firstPush = await manager.copyToWorkspace({
      destination: {
        kind: 'existing',
        workspaceId: noCiteRes.destinationWorkspaceId,
      },
      selection: { kind: 'sources', sourceIds: [plainSource.id] },
    });
    expect(firstPush.copiedSources).toBe(1);
    const secondPush = await manager.copyToWorkspace({
      destination: {
        kind: 'existing',
        workspaceId: noCiteRes.destinationWorkspaceId,
      },
      selection: { kind: 'sources', sourceIds: [plainSource.id] },
    });
    expect(secondPush.copiedSources).toBe(0);
    expect(secondPush.skippedSources).toBe(1);

    // Failed copy into { kind: 'new' } cleans up the created directory and does not register it
    await expect(
      manager.copyToWorkspace({
        destination: { kind: 'new', name: 'Should Clean Up' },
        selection: { kind: 'sources', sourceIds: ['nonexistent-id'] },
      }),
    ).rejects.toThrow('Source not found');
    expect(existsSync(join(workspacesDir, 'should-clean-up'))).toBe(false);
    expect(
      (await manager.listRecentWorkspaces()).some(
        (e) => e.name === 'Should Clean Up',
      ),
    ).toBe(false);
  });
});

interface MockSyncServer {
  endpointUrl: string;
  docUpdates: Map<
    string,
    Map<string, Array<{ seq: number; clientOpId: string; payload: Uint8Array }>>
  >;
  uploadedBlobs: Set<string>;
  stop(): void;
}

function startMockSyncServer(): MockSyncServer {
  const workspaces = new Map<string, HostedWorkspace>();
  const docUpdates = new Map<
    string,
    Map<string, Array<{ seq: number; clientOpId: string; payload: Uint8Array }>>
  >();
  const uploadedBlobs = new Set<string>();
  const tickets = new Map<string, string>();
  let createCalls = 0;

  const ensureDoc = (workspaceId: string, docId: string) => {
    let byDoc = docUpdates.get(workspaceId);
    if (!byDoc) {
      byDoc = new Map();
      docUpdates.set(workspaceId, byDoc);
    }
    let updates = byDoc.get(docId);
    if (!updates) {
      updates = [];
      byDoc.set(docId, updates);
    }
    return updates;
  };

  const server = Bun.serve<{ workspaceId: string }>({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, srv) {
      const url = new URL(request.url);
      if (url.pathname === '/v1/ws') {
        const ticket = url.searchParams.get('ticket') ?? '';
        const workspaceId = tickets.get(ticket);
        if (!workspaceId) return new Response('Unauthorized', { status: 401 });
        tickets.delete(ticket);
        if (srv.upgrade(request, { data: { workspaceId } })) return;
        return new Response('Upgrade failed', { status: 400 });
      }
      if (url.pathname === '/v1/auth/otp/verify' && request.method === 'POST') {
        const body = (await request.json()) as { email: string };
        return Response.json({
          token: 'test-token',
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          user: { id: 'user-1', email: body.email, name: 'Ada' },
        });
      }
      if (request.headers.get('authorization') !== 'Bearer test-token') {
        return Response.json(
          { code: 'unauthenticated', message: 'Unauthorized' },
          { status: 401 },
        );
      }
      if (url.pathname === '/v1/auth/me' && request.method === 'GET') {
        return Response.json({
          id: 'user-1',
          email: 'ada@example.com',
          name: 'Ada',
          billing: {
            enabled: false,
            entitled: true,
            status: 'none',
            hasCustomer: false,
          },
        });
      }
      if (url.pathname === '/v1/auth/ws-ticket' && request.method === 'POST') {
        const body = (await request.json()) as { workspaceId: string };
        const ticket = crypto.randomUUID();
        tickets.set(ticket, body.workspaceId);
        return Response.json({
          ticket,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      if (url.pathname === '/v1/workspaces' && request.method === 'POST') {
        createCalls++;
        const body = (await request.json()) as { name: string };
        const now = new Date().toISOString();
        const workspace: HostedWorkspace = {
          id: `remote-${createCalls}`,
          name: body.name,
          role: 'owner',
          createdAt: now,
          updatedAt: now,
          encryption: 'none',
          syncAvailability: 'active',
        };
        workspaces.set(workspace.id, workspace);
        return Response.json(workspace);
      }
      const blobMatch = /^\/v1\/workspaces\/([^/]+)\/blobs\/([^/]+)$/.exec(
        url.pathname,
      );
      if (blobMatch) {
        const sha256 = decodeURIComponent(blobMatch[2]);
        if (request.method === 'HEAD') {
          return new Response(null, {
            status: uploadedBlobs.has(sha256) ? 200 : 404,
          });
        }
        if (request.method === 'PUT') {
          const bytes = await request.arrayBuffer();
          uploadedBlobs.add(sha256);
          return Response.json({
            blobId: sha256,
            sizeBytes: bytes.byteLength,
          });
        }
      }
      return Response.json(
        { code: 'not_found', message: 'Not found' },
        { status: 404 },
      );
    },
    websocket: {
      message(ws, message) {
        const raw =
          message instanceof Uint8Array
            ? message
            : new Uint8Array(message as ArrayBuffer);
        const frame = decodeFrame(raw);
        const workspaceId = ws.data.workspaceId;
        const send = (out: Frame) => ws.send(encodeFrame(out));
        if (frame.type === 'hello') {
          send({
            type: 'welcome',
            workspaceId,
            wireVersion: WIRE_PROTOCOL_VERSION,
            loroFormatVersion: LORO_BINARY_FORMAT_VERSION,
            historyGeneration: 'gen-1',
            role: 'owner',
            serverTime: Date.now(),
            limits: {
              maxFrameBytes: 4 * 1024 * 1024,
              maxBlobBytes: 64 * 1024 * 1024,
            },
          });
        } else if (frame.type === 'subscribe') {
          const updates = ensureDoc(workspaceId, frame.docId);
          for (const entry of updates) {
            if (entry.seq > frame.afterSeq) {
              send({
                type: 'update',
                docId: frame.docId,
                seq: entry.seq,
                clientOpId: entry.clientOpId,
                payload: entry.payload,
              });
            }
          }
          send({
            type: 'catchup_done',
            docId: frame.docId,
            highWaterSeq: updates.at(-1)?.seq ?? 0,
          });
        } else if (frame.type === 'update') {
          const updates = ensureDoc(workspaceId, frame.docId);
          const existing = updates.find(
            (item) => item.clientOpId === frame.clientOpId,
          );
          const seq = existing ? existing.seq : updates.length + 1;
          if (!existing) {
            updates.push({
              seq,
              clientOpId: frame.clientOpId,
              payload: frame.payload,
            });
            send({
              type: 'update',
              docId: frame.docId,
              seq,
              clientOpId: frame.clientOpId,
              payload: frame.payload,
            });
          }
          send({
            type: 'ack',
            docId: frame.docId,
            clientOpId: frame.clientOpId,
            seq,
            duplicate: Boolean(existing),
          });
        }
      },
    },
  });

  return {
    endpointUrl: `http://127.0.0.1:${server.port}`,
    docUpdates,
    uploadedBlobs,
    stop() {
      void server.stop(true);
    },
  };
}

describe('copyToWorkspace with synced-but-inactive destination', () => {
  test('records mutations in sync state, flushes in background when authenticated, and fails gracefully offline', async () => {
    const root = await makeTempDir('ziegel-copy-sync-');
    const registryDir = join(root, 'registry');
    const workspacesDir = join(root, 'workspaces');
    const scratch = join(root, 'scratch');
    await mkdir(scratch, { recursive: true });

    const server = startMockSyncServer();
    cleanups.push(() => server.stop());

    const { manager, sync } = createSyncHarness(registryDir, workspacesDir, {
      endpointOverride: server.endpointUrl,
    });
    cleanups.push(() => sync.dispose());

    await sync.verifyOtp('ada@example.com', '123456');

    // Create destination workspace and share/link it to sync
    const dest = await manager.createManagedWorkspace('Synced Dest');
    const hosted = await sync.shareActiveWorkspace();
    // Wait briefly for initial upload to finish
    await Bun.sleep(150);

    // Switch to another local workspace so Synced Dest becomes inactive!
    const origin = await manager.createManagedWorkspace('Local Origin');
    const pdfPath = join(scratch, 'synced-copy.pdf');
    await writeFile(pdfPath, '%PDF-1.7\n%synced\n');
    const source = await manager.addSource({
      title: 'Synced Paper',
      localFilePath: pdfPath,
    });
    await manager.createNote(
      'notes/brief.md',
      `# Brief\n\nSee [@${source.citekey}].\n`,
    );

    // Push note + cited source into synced-but-inactive destination
    const res = await manager.copyToWorkspace({
      destination: { kind: 'existing', workspaceId: dest.workspace.meta.id },
      selection: {
        kind: 'notes',
        notePaths: ['notes/brief.md'],
      },
    });
    expect(res.copiedNotes).toBe(1);
    expect(res.copiedSources).toBe(1);

    // Wait for the background inactive flush triggered by the copy!
    await sync.waitForInactiveFlushes();

    // Verify outbox was drained and blobs + CRDT updates reached the server!
    const storage = new DiskSyncStorage(dest.path);
    try {
      const remainingOutbox = await storage.listOutbox(hosted.id, true);
      expect(remainingOutbox).toEqual([]);
    } finally {
      await storage.close();
    }
    const sha = source.attachments[0]?.sha256 ?? '';
    expect(server.uploadedBlobs.has(sha)).toBe(true);
    expect(
      (server.docUpdates.get(hosted.id)?.get(META_DOC_ID)?.length ?? 0) > 0,
    ).toBe(true);
    // Projected files exist on disk in the inactive destination
    expect(existsSync(join(dest.path, 'notes/brief.md'))).toBe(true);
    // Active workspace is still Local Origin
    expect((await manager.getActiveWorkspace())?.workspace.meta.id).toBe(
      origin.workspace.meta.id,
    );

    // Now simulate offline / signed out: copy STILL succeeds locally and queues outbox cleanly!
    await sync.setOnline(false);
    const offlineSource = await manager.addSource({
      title: 'Offline Queued Paper',
      year: '2026',
    });
    const offlineRes = await manager.copyToWorkspace({
      destination: { kind: 'existing', workspaceId: dest.workspace.meta.id },
      selection: {
        kind: 'sources',
        sourceIds: [offlineSource.id],
      },
    });
    expect(offlineRes.copiedSources).toBe(1);
    await sync.waitForInactiveFlushes();
    const offlineStorage = new DiskSyncStorage(dest.path);
    try {
      const queued = await offlineStorage.listOutbox(hosted.id, true);
      expect(queued.length).toBeGreaterThan(0);
    } finally {
      await offlineStorage.close();
    }

    // Read-only viewer synced destination is cleanly rejected
    const viewerStorage = new DiskSyncStorage(dest.path);
    try {
      const config = await viewerStorage.loadConfig();
      if (config) {
        await viewerStorage.saveConfig({ ...config, role: 'viewer' });
      }
    } finally {
      await viewerStorage.close();
    }
    await expect(
      manager.copyToWorkspace({
        destination: { kind: 'existing', workspaceId: dest.workspace.meta.id },
        selection: {
          kind: 'sources',
          sourceIds: [offlineSource.id],
        },
      }),
    ).rejects.toThrow('This synced workspace is read-only.');
  });
});
