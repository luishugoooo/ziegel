import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertValidHighlight } from '@ziegel/shared';
import { MetaCrdtDoc, projectMetadata } from '@ziegel/sync-core';
import { ConnectorServer } from '../src/main/connector-server';
import { NoscoService } from '../src/main/nosco-service';
import { WorkspaceIndexService } from '../src/main/workspace-index-service';
import { WorkspaceManager } from '../src/main/workspace-manager';

import { attachmentTooltip } from '../src/renderer/src/lib/sources';
import { makeZip } from './helpers/zip';

function makeEpub3(): Buffer {
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0" unique-identifier="isbn">
  <metadata>
    <dc:title>Bricks and Mortar</dc:title>
    <dc:creator>Lovelace, Ada</dc:creator>
    <dc:publisher>Ziegel Press</dc:publisher>
    <dc:date>2025-04-01</dc:date>
    <dc:identifier id="isbn">urn:isbn:0-306-40615-2</dc:identifier>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`;
  const nav = `<!doctype html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">Chapter One</a></li><li><a href="ch2.xhtml">Chapter Two</a></li></ol></nav></body></html>`;
  const ch1 = `<!doctype html><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter One</title><script>evil()</script></head><body><h1>Chapter One</h1><p>Early context: shared <em>exact</em> phrase appears first here.</p></body></html>`;
  const ch2 = `<!doctype html><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter Two</title></head><body><h1>Chapter Two</h1><p>Later context: shared <em>exact</em> phrase appears second here.</p></body></html>`;
  return makeZip([
    ['mimetype', 'application/epub+zip'],
    [
      'META-INF/container.xml',
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ],
    ['OEBPS/content.opf', opf],
    ['OEBPS/nav.xhtml', nav],
    ['OEBPS/ch1.xhtml', ch1],
    ['OEBPS/ch2.xhtml', ch2],
  ]);
}

let scratch: string;
let root: string;
let manager: WorkspaceManager;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-attachments-e2e-'));
  root = join(scratch, 'workspace');
  manager = new WorkspaceManager({
    registryDir: join(scratch, 'registry'),
    fetchImpl: Object.assign(async () => new Response(null, { status: 404 }), {
      preconnect: fetch.preconnect,
    }),
  });
  await manager.createWorkspace(root, 'Attachments E2E');
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

test('imports EPUB with OPF metadata, highlights chapter 2, keeps notes empty, and skips Nosco PDF indexing', async () => {
  const epubPath = join(scratch, 'bricks.epub');
  await writeFile(epubPath, makeEpub3());

  let noscoCalls = 0;
  class SpyNosco extends NoscoService {
    constructor() {
      super({ binary: join(scratch, 'missing-nosco'), env: {} });
    }
    override async checkAvailability() {
      return {
        available: true,
        binaryFound: true,
        modelsFound: true,
        source: 'external' as const,
        modelMode: 'full' as const,
        version: 'nosco 0.2.0',
      };
    }
    override async processFulltext(): Promise<never> {
      noscoCalls++;
      throw new Error('Nosco must not be invoked on EPUB attachments');
    }
  }
  const workspaceIndex = new WorkspaceIndexService(manager, new SpyNosco());

  const imported = await manager.importAttachmentFromPath(epubPath);
  expect(imported.status).toBe('imported');
  if (imported.status !== 'imported') throw new Error('Expected import');
  const { source } = imported;
  expect(source).toMatchObject({
    title: 'Bricks and Mortar',
    type: 'book',
    authors: [{ kind: 'person', first: 'Ada', last: 'Lovelace' }],
    publisher: 'Ziegel Press',
    year: '2025',
    isbn: '9780306406157',
    attachments: [{ kind: 'epub' }],
  });

  // Nosco indexing must skip non-PDF attachments cleanly.
  await workspaceIndex.indexWorkspaceInBackground();
  expect(await workspaceIndex.getIndex(source.id)).toBeNull();
  expect(noscoCalls).toBe(0);

  // Reader manifest, chapter section, and whole-book search work offline.
  const manifest = await manager.getReaderManifest(source.id);
  expect(manifest).toMatchObject({
    kind: 'epub',
    attachmentSha256: source.attachments[0]?.sha256,
    sectionCount: 2,
  });
  const ch2 = await manager.readReaderSection(
    source.id,
    1,
    source.attachments[0]?.sha256,
  );
  expect(ch2?.html).toContain('Later context');
  expect(ch2?.html).not.toContain('<script');
  const hits = await manager.searchReaderDocument(
    source.id,
    'shared exact phrase',
    source.attachments[0]?.sha256,
  );
  expect(hits).toHaveLength(2);
  expect(hits[1].sectionIndex).toBe(1);

  // Keep the chapter locator on the source.
  const start = ch2?.canonicalText.indexOf('shared exact phrase') ?? -1;
  expect(start).toBeGreaterThan(-1);
  const hl = await manager.addHighlight(source.id, {
    attachmentSha256: source.attachments[0]?.sha256 ?? '',
    anchor: {
      kind: 'epub',
      sectionIndex: 1,
      spineHref: 'OEBPS/ch2.xhtml',
      quote: {
        exact: 'shared exact phrase',
        prefix: ch2?.canonicalText.slice(Math.max(0, start - 20), start) ?? '',
        suffix:
          ch2?.canonicalText.slice(
            start + 'shared exact phrase'.length,
            start + 'shared exact phrase'.length + 20,
          ) ?? '',
        start,
        end: start + 'shared exact phrase'.length,
      },
    },
    text: 'shared exact phrase',
    annotation: 'Check chapter two wording',
    section: 'Chapter Two',
    color: 'sage',
  });
  expect(await manager.listNotes()).toEqual([]);
  expect(hl.section).toBe('Chapter Two');
  expect(hl.annotation).toBe('Check chapter two wording');

  // Round-trip through sync-core MetaCrdtDoc projection preserves EPUB attachment + highlight.
  const active = await manager.getActiveWorkspace();
  const primary = source.attachments[0];
  if (!active || !primary) throw new Error('Expected active workspace');
  const meta = MetaCrdtDoc.bootstrap(active.workspace, [
    {
      path: primary.path,
      docId: 'doc-epub-1',
      kind: 'blob',
      blobId: primary.sha256,
      sizeBytes: 1024,
    },
  ]);
  const projected = projectMetadata(meta);
  expect(projected.warnings).toEqual([]);
  expect(projected.workspace.sources[0]).toMatchObject({
    id: source.id,
    attachments: [primary],
    highlights: [hl],
  });
});

test('connector failed-PDF fallback attaches webpage snapshot to the same source and syncs second-occurrence highlight', async () => {
  const connector = new ConnectorServer(manager, {
    port: 0,
    authToken: 'token-123',
    version: '0.1.0',
  });
  expect(await connector.start()).toBe(true);
  const url = (path: string) => `http://127.0.0.1:${connector.port}${path}`;
  const headers = {
    Authorization: 'Bearer token-123',
    Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
  };

  try {
    // 1. Initial save with broken PDF URL creates metadata-only source
    const firstRes = await fetch(url('/api/import'), {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: {
          title: 'Short Title',
          type: 'webpage',
          url: 'https://example.org/essay',
        },
        pdfUrl: 'https://example.org/missing.pdf',
        pageUrl: 'https://example.org/essay',
      }),
    });
    expect(firstRes.status).toBe(201);
    const first = await firstRes.json();
    expect(first.attachedKind).toBeNull();

    // 2. Fallback: upload webpage snapshot and attach to that exact targetSourceId
    const html = `<!doctype html><html><head><title>Short Title</title><script>alert(1)</script></head><body><h1>Intro</h1><p>First time: repeated <em>inline</em> quote here.</p><h2>Details</h2><p>Second time: repeated <em>inline</em> quote here.</p></body></html>`;
    const upRes = await fetch(url('/api/attachment-uploads/snapshot'), {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
      body: html,
    });
    expect(upRes.status).toBe(201);
    const up = await upRes.json();

    const secondRes = await fetch(url('/api/import'), {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetSourceId: first.source.id,
        attachmentUploadId: up.uploadId,
        attachmentKind: 'snapshot',
        pageUrl: 'https://example.org/essay',
        source: {
          title: 'Short Title',
          type: 'webpage',
          url: 'https://example.org/essay',
        },
      }),
    });
    expect(secondRes.status).toBe(201);
    const second = await secondRes.json();
    expect(second).toMatchObject({
      ok: true,
      status: 'upgraded',
      attachedKind: 'snapshot',
      source: { id: first.source.id, attachments: [{ kind: 'snapshot' }] },
    });
    expect(
      (await manager.getActiveWorkspace())?.workspace.sources,
    ).toHaveLength(1);

    // 3. Read snapshot section, highlight second occurrence, verify stored HTML
    const section = await manager.readReaderSection(
      first.source.id,
      0,
      second.source.attachments[0].sha256,
    );
    expect(section?.html).not.toContain('<script');
    const quote = 'repeated inline quote';
    const firstIdx = section?.canonicalText.indexOf(quote) ?? -1;
    const secondIdx = section?.canonicalText.indexOf(quote, firstIdx + 1) ?? -1;
    expect(firstIdx).toBeGreaterThan(-1);
    expect(secondIdx).toBeGreaterThan(firstIdx);

    const hl = await manager.addHighlight(first.source.id, {
      attachmentSha256: second.source.attachments[0].sha256,
      anchor: {
        kind: 'snapshot',
        sectionIndex: 0,
        quote: {
          exact: quote,
          prefix:
            section?.canonicalText.slice(
              Math.max(0, secondIdx - 24),
              secondIdx,
            ) ?? '',
          suffix:
            section?.canonicalText.slice(
              secondIdx + quote.length,
              secondIdx + quote.length + 24,
            ) ?? '',
          start: secondIdx,
          end: secondIdx + quote.length,
        },
      },
      text: quote,
      annotation: 'Second occurrence annotation',
      section: 'Details',
      color: 'ziegel',
    });
    expect(await manager.listNotes()).toEqual([]);
    expect(hl.section).toBe('Details');
    expect(hl.annotation).toBe('Second occurrence annotation');
    const diskHtml = await readFile(
      join(root, second.source.attachments[0].path),
      'utf8',
    );
    expect(diskHtml).not.toContain('<script');
  } finally {
    await connector.stop();
  }
});

test('external snapshot opens sanitized copy, path allocator avoids un-materialized sync collisions, and cross-workspace copy preserves highlights', async () => {
  const workspaceB = join(scratch, 'workspace-b');
  const workspaceASnapshot = await manager.getActiveWorkspace();
  const workspaceAId = workspaceASnapshot?.workspace.meta.id;
  expect(workspaceAId).toBeTruthy();

  const htmlFile = join(scratch, 'article.html');
  await writeFile(
    htmlFile,
    '<!doctype html><html><head><title>Original Title</title></head><body><h1>Heading</h1><p>Highlighted sentence here.</p></body></html>',
  );
  const imported = await manager.importAttachmentFromPath(htmlFile);
  if (imported.status !== 'imported') throw new Error('Expected import');
  const sourceA = imported.source;
  const originalPath = sourceA.attachments[0]?.path;
  const originalHash = sourceA.attachments[0]?.sha256;
  expect(originalPath).toBeTruthy();
  expect(originalHash).toBeTruthy();

  const hl = await manager.addHighlight(sourceA.id, {
    attachmentSha256: originalHash as string,
    anchor: {
      kind: 'snapshot',
      sectionIndex: 0,
      quote: {
        exact: 'Highlighted sentence',
        prefix: 'Heading\n',
        suffix: ' here.',
        start: 8,
        end: 28,
      },
    },
    text: 'Highlighted sentence',
    color: 'amber',
  });
  expect(hl.attachmentSha256).toBe(originalHash);
  expect(() =>
    assertValidHighlight({ ...hl, id: '../unsafe' }, sourceA),
  ).toThrow('Invalid highlight');

  // #2: Tamper with stored snapshot (simulating unsanitized synced blob); external open must return a sanitized copy.
  const storedAbs = join(root, originalPath as string);
  const originalDiskBytes = await readFile(storedAbs);
  await writeFile(
    storedAbs,
    '<html><body><p>Body</p><script>alert(1)</script></body></html>',
  );
  const externalPath = await manager.prepareExternalAttachmentPath(sourceA.id);
  expect(externalPath).not.toBe(storedAbs);
  const externalHtml = await readFile(externalPath, 'utf8');
  expect(externalHtml).not.toContain('<script');
  expect(externalHtml).toContain('Body');
  // Restore clean snapshot bytes for copy test.
  await writeFile(storedAbs, originalDiskBytes);

  // #6: Edit title before cross-workspace copy — copied highlight must stay bound to the copied attachment hash.
  await manager.updateSource(sourceA.id, {
    title: 'Edited Title After Import',
  });
  await manager.createWorkspace(workspaceB, 'Workspace B');
  const copyRes = await manager.copySourcesFromWorkspace({
    fromWorkspaceId: workspaceAId as string,
    sourceIds: [sourceA.id],
    includeHighlights: true,
  });
  expect(copyRes.copied).toHaveLength(1);
  const copied = copyRes.copied[0];
  expect(copied.attachments[0]?.sha256).toBe(originalHash);
  expect(copied.highlights[0]?.attachmentSha256).toBe(
    copied.attachments[0]?.sha256,
  );

  // #3: Rename sourceA's citekey and delete its file on disk (un-materialized sync blob), then attach to a new source with the old citekey.
  await manager.openWorkspace(root);
  const oldCitekey = sourceA.citekey;
  await manager.updateSource(sourceA.id, { citekey: `${oldCitekey}-renamed` });
  await rm(storedAbs, { force: true });
  const sourceB = await manager.addSource({
    title: 'Another Paper',
    type: 'webpage',
  });
  await manager.updateSource(sourceB.id, { citekey: oldCitekey });
  const secondHtml = join(scratch, 'second.html');
  await writeFile(secondHtml, '<html><body><p>Second doc</p></body></html>');
  const attachedB = await manager.attachFile(sourceB.id, secondHtml);
  expect(attachedB.attachments[0]?.path).not.toBe(originalPath);
});

test('multiple files retain distinct locations through promotion, copying, detach and reattach', async () => {
  const originalWorkspace = (await manager.getActiveWorkspace())?.workspace.meta
    .id;
  if (!originalWorkspace) throw new Error('Missing workspace');
  const pdf = join(scratch, 'main.pdf');
  const appendix = join(scratch, 'appendix.pdf');
  const epub = join(scratch, 'book.epub');
  await writeFile(pdf, '%PDF-1.7\nMain paper');
  await writeFile(appendix, '%PDF-1.7\nExtra material');
  await writeFile(epub, makeEpub3());
  const source = await manager.addSource({
    title: 'Paper',
    localFilePath: pdf,
  });
  const { id } = source;
  const invalid = join(scratch, 'invalid.pdf');
  await writeFile(invalid, 'invalid');
  await expect(manager.attachFiles(id, [appendix, invalid])).rejects.toThrow();
  expect(
    (await manager.getActiveWorkspace())?.workspace.sources[0].attachments,
  ).toHaveLength(1);
  await manager.attachFiles(id, [appendix, epub]);
  const all = await manager.attachFile(id, appendix);
  expect(all.attachments[0]).toEqual(source.attachments[0]);
  expect(all.attachments).toHaveLength(3);
  const [, extra, book] = all.attachments;
  expect((await manager.getReaderManifest(id, book.sha256))?.kind).toBe('epub');
  expect(await manager.readPdf(id, book.sha256)).toBeNull();
  expect(await manager.readPdf(id, extra.sha256)).toEqual(
    new Uint8Array(await readFile(appendix)),
  );
  const highlight = await manager.addHighlight(id, {
    attachmentSha256: extra.sha256,
    anchor: {
      kind: 'pdf',
      page: 1,
      rects: [{ x: 0, y: 0, width: 0.1, height: 0.1 }],
    },
    text: 'Evidence',
    color: 'sage',
  });
  await manager.changeAttachment(id, extra.sha256, 'rename', 'Appendix A');
  await manager.changeAttachment(id, extra.sha256, 'primary');
  await manager.closeWorkspace();
  const reopened = (await manager.openWorkspace(root)).workspace.sources[0];
  expect(reopened.attachments[0]).toMatchObject({
    ...extra,
    name: 'Appendix A',
  });
  expect(reopened.highlights).toEqual([highlight]);
  expect(reopened.citekey).toBe(source.citekey);
  const destination = join(scratch, 'second-workspace');
  await manager.createWorkspace(destination, 'Copy');
  const {
    copied: [copy],
  } = await manager.copySourcesFromWorkspace({
    fromWorkspaceId: originalWorkspace,
    sourceIds: [id],
    includeHighlights: true,
  });
  expect(copy.attachments).toHaveLength(3);
  expect(copy.attachments[0]?.sha256).toBe(extra.sha256);
  expect(copy.highlights[0].attachmentSha256).toBe(extra.sha256);
  await manager.deleteSource(copy.id);
  for (const file of copy.attachments) {
    expect(await Bun.file(join(destination, file.path)).exists()).toBe(false);
  }
  await manager.openWorkspace(root);
  const remaining = await manager.detachAttachment(id, extra.sha256);
  expect(remaining.attachments[0]).toEqual(source.attachments[0]);
  expect(remaining.highlights).toEqual([highlight]);
  expect(await manager.readPdf(id, extra.sha256)).toBeNull();
  await expect(
    manager.addHighlight(id, { ...highlight, attachmentSha256: extra.sha256 }),
  ).rejects.toThrow('attachment changed');
  await manager.attachFile(id, appendix);
  expect(await manager.readPdf(id, highlight.attachmentSha256)).toEqual(
    new Uint8Array(await readFile(appendix)),
  );
});

test('source copy reserves filenames case-insensitively even for untracked files', async () => {
  const workspaceId = (await manager.getActiveWorkspace())?.workspace.meta.id;
  if (!workspaceId) throw new Error('Missing workspace');
  const pdf = join(scratch, 'copy.pdf');
  await writeFile(pdf, '%PDF-1.7\nTest');
  const source = await manager.addSource({
    title: 'Paper',
    localFilePath: pdf,
  });
  const destination = join(scratch, 'destination');
  await manager.createWorkspace(destination, 'Destination');
  const filename = `${source.citekey}.pdf`.toUpperCase();
  await writeFile(join(destination, 'sources', filename), 'untracked');
  const { copied } = await manager.copySourcesFromWorkspace({
    fromWorkspaceId: workspaceId,
    sourceIds: [source.id],
  });
  expect(copied[0].attachments[0].path.toUpperCase()).not.toBe(
    `SOURCES/${filename}`,
  );
  expect(await readFile(join(destination, 'sources', filename), 'utf8')).toBe(
    'untracked',
  );
});

test('primary attachment tooltips always include the file path', () => {
  const file = {
    kind: 'pdf' as const,
    path: 'sources/primary.pdf',
    sha256: 'f'.repeat(64),
  };
  expect(attachmentTooltip(file)).toBe(file.path);
  expect(attachmentTooltip({ ...file, name: 'Title' })).toBe(
    'Title — sources/primary.pdf',
  );
});
