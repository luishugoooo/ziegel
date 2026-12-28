import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConnectorServer } from '../src/main/connector-server';
import { WorkspaceManager } from '../src/main/workspace-manager';
import type { WorkspaceChangeEvent } from '../src/shared/ipc';

let opened: unknown[];
let scratch: string;
let root: string;
let manager: WorkspaceManager;
let connector: ConnectorServer;
let workspaceEvents: WorkspaceChangeEvent[];

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-connector-test-'));
  root = join(scratch, 'workspace');
  workspaceEvents = [];
  opened = [];
  manager = new WorkspaceManager({
    registryDir: join(scratch, 'registry'),
    allowPrivatePdfHosts: true,
    onWorkspaceChange: (event) => workspaceEvents.push(event),
  });
  connector = new ConnectorServer(manager, {
    port: 0,
    onOpenSource: (source) => opened.push(source),
    authToken: 'test-token',
    version: '0.1.0',
  });
  expect(await connector.start()).toBe(true);
});

afterEach(async () => {
  await connector.stop();
  await rm(scratch, { recursive: true, force: true });
});

function authorizedFetch(url: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  headers.set('Authorization', 'Bearer test-token');
  return fetch(url, { ...init, headers });
}

const endpoint = (path: string) => `http://127.0.0.1:${connector.port}${path}`;
const extensionOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

test('only opens authenticated workspace source links', async () => {
  const request = (url: string, authorized = true) =>
    (authorized ? authorizedFetch : fetch)(endpoint('/api/open-source'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: extensionOrigin },
      body: JSON.stringify({ url }),
    });
  const link = 'ziegel://source/paper?workspace=research';
  expect((await request(link, false)).status).toBe(401);
  expect((await request('ziegel://join/token')).status).toBe(400);
  expect((await request('ziegel://source/paper')).status).toBe(400);
  expect(opened).toEqual([]);
  expect((await request(link)).status).toBe(200);
  expect(opened).toEqual([{ sourceId: 'paper', workspaceId: 'research' }]);
});

test('reports the active workspace and collections and imports a source with its PDF', async () => {
  const workspace = await manager.createWorkspace(root, 'Research');
  const collection = await manager.addCollection({ name: 'Fieldwork' });
  const response = await authorizedFetch(endpoint('/api/status'), {
    headers: { Origin: extensionOrigin },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('access-control-allow-origin')).toBe(
    extensionOrigin,
  );
  const status = await response.json();
  expect(status).toMatchObject({
    ok: true,
    app: 'ziegel',
    authenticated: true,
    canOpenSource: true,
    version: '0.1.0',
    activeWorkspaceId: workspace.workspace.meta.id,
    workspaces: [
      {
        id: workspace.workspace.meta.id,
        collections: [{ id: collection.id, name: 'Fieldwork' }],
      },
    ],
  });

  const pdfBytes = '%PDF-1.7\n';
  const pdf = createServer((_request, response) =>
    response
      .writeHead(200, { 'Content-Type': 'application/pdf' })
      .end(pdfBytes),
  );
  await new Promise<void>((done) => pdf.listen(0, '127.0.0.1', done));
  try {
    const address = pdf.address();
    if (!address || typeof address === 'string')
      throw new Error('Test PDF server is unavailable.');
    const imported = await authorizedFetch(endpoint('/api/import'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: extensionOrigin },
      body: JSON.stringify({
        collectionId: collection.id,
        source: { title: 'Field Notes', type: 'article' },
        pdfUrl: `http://127.0.0.1:${address.port}/paper.pdf`,
      }),
    });
    expect(imported.status).toBe(201);
    const body = await imported.json();
    expect(body).toMatchObject({
      ok: true,
      workspaceId: workspace.workspace.meta.id,
      attachedKind: 'pdf',
      source: { title: 'Field Notes', collectionIds: [collection.id] },
    });
    expect(
      await readFile(join(root, body.source.attachments[0].path), 'utf8'),
    ).toBe(pdfBytes);
    expect(await manager.deriveBibliography()).toContain('Field Notes');
    expect(workspaceEvents.at(-1)?.upsertedSources?.[0].id).toBe(
      body.source.id,
    );
  } finally {
    await new Promise<void>((done) => pdf.close(() => done()));
  }
});

test('imports into a recent workspace without changing the active workspace', async () => {
  const background = await manager.createWorkspace(root, 'Background');
  const current = await manager.createWorkspace(
    join(scratch, 'active'),
    'Current',
  );
  const response = await authorizedFetch(endpoint('/api/import'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceId: background.workspace.meta.id,
      source: { title: 'Background import' },
    }),
  });
  expect(response.status).toBe(201);
  await response.json();
  expect(
    await manager.listWorkspaceSources(background.workspace.meta.id),
  ).toMatchObject([{ title: 'Background import' }]);
  expect((await manager.getActiveWorkspace())?.workspace.sources).toEqual([]);
  expect(workspaceEvents.at(-1)).toMatchObject({
    workspaceId: background.workspace.meta.id,
    activeWorkspaceId: current.workspace.meta.id,
  });
});

test('handles an occupied port and rejects requests from an unsupported origin', async () => {
  const duplicate = new ConnectorServer(manager, {
    port: connector.port,
    authToken: 'test-token',
    version: '0.1.0',
  });
  expect(await duplicate.start()).toBe(false);
  expect((await duplicate.status()).ok).toBe(false);
  await duplicate.stop();

  const response = await authorizedFetch(endpoint('/api/status'), {
    headers: { Origin: 'https://outside.example' },
  });
  expect(response.status).toBe(403);
  expect(response.headers.has('access-control-allow-origin')).toBe(false);
  await response.json();
});

test('accepts requests from Firefox extension origins', async () => {
  await manager.createWorkspace(root, 'Firefox Research');
  const firefoxOrigin = 'moz-extension://12345678-1234-4123-8123-123456789abc';
  const statusResponse = await authorizedFetch(endpoint('/api/status'), {
    headers: { Origin: firefoxOrigin },
  });
  expect(statusResponse.status).toBe(200);
  expect(statusResponse.headers.get('access-control-allow-origin')).toBe(
    firefoxOrigin,
  );
  await statusResponse.json();

  const importResponse = await authorizedFetch(endpoint('/api/import'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: firefoxOrigin },
    body: JSON.stringify({
      source: { title: 'Firefox Import', type: 'article' },
    }),
  });
  expect(importResponse.status).toBe(201);
  expect(importResponse.headers.get('access-control-allow-origin')).toBe(
    firefoxOrigin,
  );
  await importResponse.json();
});

function upload(
  body: BodyInit,
  type = 'application/pdf',
  kind: 'pdf' | 'snapshot' = 'pdf',
) {
  return authorizedFetch(endpoint(`/api/attachment-uploads/${kind}`), {
    method: 'POST',
    headers: { 'Content-Type': type, Origin: extensionOrigin },
    body,
  });
}

function importFromConnector(
  payload: import('@ziegel/shared').ConnectorImportPayload,
) {
  return authorizedFetch(endpoint('/api/import'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: extensionOrigin },
    body: JSON.stringify(payload),
  });
}

function blankPdfBytes() {
  const header = Buffer.from('%PDF-1.7\n%âãÏÓ\n', 'latin1');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] /Resources << >> >>',
  ];
  let body = '';
  const offsets = objects.map((object, index) => {
    const offset = header.length + body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const xref = `xref\n0 4\n0000000000 65535 f \n${offsets.join('')}`;
  const trailer = `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${header.length + body.length}\n%%EOF\n`;
  return Buffer.concat([header, Buffer.from(body + xref + trailer)]);
}

test('validates binary uploads and consumes each verified upload exactly once', async () => {
  await manager.createWorkspace(root, 'Research');
  const wrongType = await upload('%PDF-1.7\n', 'text/plain');
  expect(wrongType.status).toBe(415);
  await wrongType.text();
  const html = await upload('<html>Sign in</html>');
  expect(html.status).toBe(422);
  await html.text();

  const bytes = blankPdfBytes();
  const uploaded = await upload(bytes, 'application/octet-stream');
  expect(uploaded.status).toBe(201);
  const receipt = await uploaded.json();
  expect(receipt).toEqual({
    ok: true,
    uploadId: expect.any(String),
    kind: 'pdf',
    bytes: bytes.length,
  });
  const { uploadId } = receipt;
  const temporary = join(tmpdir(), `ziegel-connector-${uploadId}.pdf`);
  expect(await readFile(temporary)).toEqual(bytes);
  const payload = {
    attachmentUploadId: uploadId,
    attachmentKind: 'pdf' as const,
    source: { title: 'Binary attachment', type: 'webpage' as const },
  };
  const [first, second] = await Promise.all([
    importFromConnector(payload),
    importFromConnector(payload),
  ]);
  expect([first.status, second.status].sort()).toEqual([201, 400]);
  const bodies = await Promise.all([first.json(), second.json()]);
  const attached = bodies.find((entry) => entry.ok === true);
  const rejected = bodies.find((entry) => entry.ok === false);
  expect(attached.attachedKind).toBe('pdf');
  expect(
    await readFile(join(root, attached.source.attachments[0].path)),
  ).toEqual(bytes);
  expect(await Bun.file(temporary).exists()).toBe(false);
  expect(rejected.error).toContain('already used');
});

test('saves a PDF and its page snapshot to one source and deduplicates retries', async () => {
  await manager.createWorkspace(root, 'Research');
  const pageUrl = 'https://example.org/article';
  const source = {
    title: 'Paper and appendix',
    url: pageUrl,
    type: 'webpage' as const,
  };
  const pdf = await (await upload(blankPdfBytes())).json();
  const first = await (
    await importFromConnector({
      source,
      pageUrl,
      attachmentKind: 'pdf',
      attachmentUploadId: pdf.uploadId,
    })
  ).json();
  expect(first.attachedKind).toBe('pdf');
  for (const status of ['upgraded', 'duplicate']) {
    const snapshot = await (
      await upload(
        '<html><body>Supplementary material</body></html>',
        'text/html',
        'snapshot',
      )
    ).json();
    const saved = await (
      await importFromConnector({
        source,
        pageUrl,
        targetSourceId: first.source.id,
        attachmentKind: 'snapshot',
        attachmentUploadId: snapshot.uploadId,
      })
    ).json();
    expect(saved).toMatchObject({
      status,
      attachedKind: 'snapshot',
      source: {
        id: first.source.id,
        attachments: [first.source.attachments[0], { kind: 'snapshot' }],
      },
    });
    expect(saved.source.attachments).toHaveLength(2);
  }
  expect((await manager.getActiveWorkspace())?.workspace.sources).toHaveLength(
    1,
  );
});

test('uploads, sanitizes, and attaches webpage snapshots via connector without PDF discovery', async () => {
  await manager.createWorkspace(root, 'Research');
  const html =
    '<!doctype html><html><head><title>Article</title><script>alert(1)</script></head><body><h1>Heading</h1><p onclick="evil()">Body copy</p></body></html>';
  const uploaded = await upload(html, 'text/html; charset=utf-8', 'snapshot');
  expect(uploaded.status).toBe(201);
  const receipt = await uploaded.json();
  expect(receipt).toEqual({
    ok: true,
    uploadId: expect.any(String),
    kind: 'snapshot',
    bytes: Buffer.byteLength(html),
  });
  const imported = await importFromConnector({
    attachmentUploadId: receipt.uploadId,
    attachmentKind: 'snapshot',
    pageUrl: 'https://example.org/essay',
    source: {
      title: 'Web Essay',
      type: 'webpage',
      url: 'https://example.org/essay',
    },
  });
  expect(imported.status).toBe(201);
  const body = await imported.json();
  expect(body).toMatchObject({
    ok: true,
    attachedKind: 'snapshot',
    source: {
      title: 'Web Essay',
      attachments: [{ kind: 'snapshot' }],
    },
  });
  const storedHtml = await readFile(
    join(root, body.source.attachments[0].path),
    'utf8',
  );
  expect(storedHtml).toContain('Body copy');
  expect(storedHtml).not.toContain('<script');
  expect(storedHtml).not.toContain('onclick');
});

test('rejects HTML-as-PDF, tries explicit and OA fallback URLs, and keeps metadata on failure', async () => {
  const previous = connector;
  await previous.stop();
  const attempts: Array<{ url: string; referer: string | null }> = [];
  manager = new WorkspaceManager({
    registryDir: join(scratch, 'registry'),
    fetchImpl: Object.assign(
      async (input: Parameters<typeof fetch>[0], options?: RequestInit) => {
        const url = String(input);
        attempts.push({
          url,
          referer: new Headers(options?.headers).get('Referer'),
        });
        if (url === 'https://publisher.example/paper.pdf')
          return new Response('<html>Sign in</html>');
        if (url === 'https://publisher.example/copy.pdf')
          return new Response(null, { status: 403 });
        if (url.startsWith('https://api.openalex.org/works/https://doi.org/'))
          return Response.json({
            best_oa_location: { pdf_url: 'https://archive.example/open.pdf' },
          });
        if (url === 'https://archive.example/open.pdf')
          return new Response('%PDF-1.7\n', {
            headers: { 'Content-Type': 'text/plain' },
          });
        return new Response(null, { status: 404 });
      },
      { preconnect: fetch.preconnect },
    ),
  });
  connector = new ConnectorServer(manager, {
    port: 0,
    authToken: 'test-token',
    version: '0.1.0',
  });
  await connector.start();
  await manager.createWorkspace(root, 'Research');
  const pdfUrl = 'https://publisher.example/paper.pdf';
  const pageUrl = 'https://publisher.example/paper';
  const failed = await importFromConnector({
    source: { title: 'Paywalled work', type: 'webpage' },
    pdfUrl,
    pageUrl,
  });
  expect(failed.status).toBe(201);
  expect(await failed.json()).toMatchObject({
    ok: true,
    source: { title: 'Paywalled work' },
    attachedKind: null,
    attachmentError: expect.stringContaining('PDF header'),
  });

  const forbidden = await importFromConnector({
    source: { title: 'Forbidden PDF', type: 'webpage', year: '2024' },
    pdfUrl: 'https://publisher.example/copy.pdf',
  });
  expect(forbidden.status).toBe(201);
  expect(await forbidden.json()).toMatchObject({
    ok: true,
    source: { title: 'Forbidden PDF', year: '2024' },
    attachedKind: null,
    attachmentError: expect.stringContaining('403'),
  });

  expect((await manager.getActiveWorkspace())?.workspace.sources).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ title: 'Paywalled work' }),
      expect.objectContaining({ title: 'Forbidden PDF', year: '2024' }),
    ]),
  );

  attempts.length = 0;
  const imported = await importFromConnector({
    source: {
      title: 'Open Work',
      doi: '10.1234/open',
      authors: [{ kind: 'person', last: 'Bell' }],
      year: '2024',
      venue: 'Journal',
      abstract: 'An abstract',
    },
    pdfUrl,
    pageUrl,
    pdfFallbackUrls: ['https://publisher.example/copy.pdf'],
  });
  const result = await imported.json();
  expect(result).toMatchObject({
    ok: true,
    attachedKind: 'pdf',
    source: { title: 'Open Work' },
  });
  expect(
    await readFile(join(root, result.source.attachments[0].path), 'utf8'),
  ).toBe('%PDF-1.7\n');
  expect(attempts).toEqual([
    { url: pdfUrl, referer: pageUrl },
    { url: 'https://publisher.example/copy.pdf', referer: pageUrl },
    {
      url: 'https://api.openalex.org/works/https://doi.org/10.1234/open',
      referer: null,
    },
    {
      url: 'https://archive.example/open.pdf',
      referer: 'https://publisher.example/',
    },
  ]);
});

test('removes unused uploads on stop and closeNow', async () => {
  for (const stop of [() => connector.stop(), () => connector.closeNow()]) {
    const response = await upload('%PDF-1.7\n');
    expect(response.status).toBe(201);
    const { uploadId } = await response.json();
    const path = join(tmpdir(), `ziegel-connector-${uploadId}.pdf`);
    expect(await readFile(path, 'utf8')).toBe('%PDF-1.7\n');
    await stop();
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await connector.start()).toBe(true);
  }
});

test('CLI round trips metadata, PDF uploads, collections and comments through the live workspace', async () => {
  const { runCli } = await import('@ziegel/cli');
  await manager.createWorkspace(root, 'Research');
  async function execute(...args: string[]) {
    let stdout = '',
      stderr = '';
    const code = await runCli([...args, '--json'], {
      cwd: root,
      env: {
        ZIEGEL_BRIDGE_URL: endpoint(''),
        ZIEGEL_BRIDGE_TOKEN: connector.cliAuthToken,
      },
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    if (code) throw new Error(stderr);
    return JSON.parse(stdout);
  }
  expect((await execute('status')).mode).toBe('bridge');
  await expect(execute('status', '--standalone')).rejects.toThrow(
    'OPEN_WORKSPACE_CONFLICT',
  );
  const pdf = join(scratch, 'field.pdf');
  await writeFile(pdf, '%PDF-1.7\n');
  const { source } = await execute(
    'sources',
    'add',
    '--title',
    'Field Methods',
    '--author',
    'Ada Jones',
    '--citekey',
    'jones',
    '--pdf',
    pdf,
  );
  expect(source).toMatchObject({
    citekey: 'jones',
    authors: [{ kind: 'person', last: 'Jones', first: 'Ada' }],
  });
  expect(source.attachments[0].name).toBe('field.pdf');
  await execute('sources', 'add', '--title', 'Survey', '--citekey', 'survey');
  const attached = await execute('sources', 'attach', 'survey', pdf);
  expect(attached.source.attachments[0].sha256).toBe(
    source.attachments[0].sha256,
  );
  expect(attached.source.attachments[0].name).toBe('field.pdf');
  await execute(
    'sources',
    'tag',
    'jones',
    'survey',
    '--add',
    'field',
    '--add',
    'methods',
  );
  expect(
    (await execute('sources', 'list', '--tag', 'field', '--tag', 'methods'))
      .count,
  ).toBe(2);
  const collection = (await execute('collections', 'create', 'Methods'))
    .collection;
  workspaceEvents.length = 0;
  const edited = await execute(
    'sources',
    'update',
    'jones',
    '--add-collection',
    'Methods',
    '--year',
    '2026',
    '--read',
  );
  expect(edited.read).toBe(true);
  expect(
    workspaceEvents
      .flatMap((event) => event.upsertedSources ?? [])
      .filter((item) => item.id === source.id),
  ).toHaveLength(1);
  await execute('collections', 'update', 'Methods', '--name', 'Design');
  expect(
    (await execute('sources', 'list', '--collection', 'Design')).count,
  ).toBe(1);
  await execute('collections', 'delete', collection.id);
  await execute('collections', 'create', 'Reading', '--notes');
  await execute('notes', 'create', 'Summary', '--collection', 'Reading');
  expect(
    (await execute('collections', 'list', '--notes')).collections[0].noteCount,
  ).toBe(1);
  await execute('collections', 'remove', 'Reading', 'Summary', '--notes');
  expect(
    (await execute('collections', 'list', '--notes')).collections[0].noteCount,
  ).toBe(0);
  const highlight = await manager.addHighlight(source.id, {
    attachmentSha256: source.attachments[0].sha256,
    text: 'Quote',
    color: 'sage',
    annotation: 'Before',
    anchor: {
      kind: 'pdf',
      page: 1,
      rects: [{ x: 0.1, y: 0.1, width: 0.1, height: 0.1 }],
    },
  });
  await execute(
    'highlights',
    'update',
    'jones',
    highlight.id,
    '--clear-comment',
  );
  const latest = (await manager.getActiveWorkspace())?.workspace.sources.find(
    (s) => s.id === source.id,
  );
  expect(latest?.highlights[0].annotation).toBeUndefined();
  expect(latest?.collectionIds).toEqual([]);
  expect(latest?.year).toBe('2026');
  expect((await execute('bib', '--write')).bibtex).toContain('jones');
  const cleared = await execute(
    'sources',
    'update',
    'jones',
    '--year',
    '',
    '--unread',
  );
  expect(cleared.read).toBe(false);
  expect(cleared.source.year).toBeUndefined();
  await execute('sources', 'delete', 'survey', '--yes');
  expect((await manager.getActiveWorkspace())?.workspace.sources).toHaveLength(
    1,
  );
});

test('keeps browser extension token and CLI bridge token strictly separated', async () => {
  await manager.createWorkspace(root, 'Research');
  // Browser extension token must be rejected on /api/cli/*
  const cliWithExtToken = await authorizedFetch(endpoint('/api/cli/workspace'));
  expect(cliWithExtToken.status).toBe(401);

  // CLI token must be rejected on browser extension endpoints
  const extStatusWithCliToken = await fetch(endpoint('/api/status'), {
    headers: { Authorization: `Bearer ${connector.cliAuthToken}` },
  });
  expect(extStatusWithCliToken.status).toBe(200);
  expect((await extStatusWithCliToken.json()).authenticated).toBe(false);

  const extOpenWithCliToken = await fetch(endpoint('/api/open-source'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${connector.cliAuthToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ url: 'ziegel://source/paper?workspace=research' }),
  });
  expect(extOpenWithCliToken.status).toBe(401);
});

test('CLI rejects a failed bridge authentication without writing behind the desktop', async () => {
  const { runCli } = await import('@ziegel/cli');
  await manager.createWorkspace(root, 'Research');
  let error = '';
  const code = await runCli(
    ['sources', 'add', '--title', 'Unexpected', '--json'],
    {
      cwd: root,
      env: { ZIEGEL_BRIDGE_URL: endpoint(''), ZIEGEL_BRIDGE_TOKEN: 'wrong' },
      stdout: () => {},
      stderr: (text) => {
        error += text;
      },
    },
  );
  expect(code).toBe(1);
  expect(JSON.parse(error).code).toBe('BRIDGE_AUTH');
  expect((await manager.getActiveWorkspace())?.workspace.sources).toHaveLength(
    0,
  );
});
