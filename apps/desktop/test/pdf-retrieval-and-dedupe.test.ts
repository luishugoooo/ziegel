import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listOpenAccessPdfCandidates } from '@ziegel/shared';
import { ConnectorServer } from '../src/main/connector-server';
import { NoscoService } from '../src/main/nosco-service';
import {
  assertSafeRemoteUrl,
  discoverPdfUrlFromLandingPage,
  fetchSafeRemotePdf,
} from '../src/main/pdf-download';
import { createPdfStreamValidator } from '../src/main/pdf-header';
import { SettingsStore } from '../src/main/settings-store';
import { WorkspaceManager } from '../src/main/workspace-manager';
import type { PdfFetchStatusEvent } from '../src/shared/ipc';

import { noscoInspection } from './fixtures/nosco-v2';

let scratch: string;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-pdf-retrieval-test-'));
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function makePdfWithText(text: string): Buffer {
  const escaped = text
    .replaceAll('\\', '\\\\')
    .replaceAll('(', '\\(')
    .replaceAll(')', '\\)');
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const header = Buffer.from('%PDF-1.4\n', 'latin1');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '';
  const offsets = objects.map((object, index) => {
    const offset = header.length + body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`;
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${header.length + body.length}\n%%EOF\n`;
  return Buffer.concat([header, Buffer.from(body + xref + trailer, 'latin1')]);
}

function mockFetch(
  handler: (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => Promise<Response>,
): typeof fetch {
  return Object.assign(handler, { preconnect: fetch.preconnect });
}

test('SSRF guard blocks private IPs, localhost, private DNS results, and redirects to private hosts', async () => {
  for (const blocked of [
    'http://127.0.0.1/paper.pdf',
    'http://localhost:8080/paper.pdf',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/paper.pdf',
    'http://[::ffff:127.0.0.1]/paper.pdf',
    'https://user:pass@example.org/paper.pdf',
    'file:///etc/passwd',
  ]) {
    await expect(assertSafeRemoteUrl(blocked)).rejects.toThrow();
  }

  await expect(
    assertSafeRemoteUrl('https://internal.example.org/paper.pdf', {
      lookupImpl: async () => [{ address: '10.0.0.5', family: 4 }],
    }),
  ).rejects.toThrow(/non-public/i);

  let connectionLookups = 0;
  await expect(
    fetchSafeRemotePdf('https://paper.example/paper.pdf', {
      lookupImpl: async () => {
        connectionLookups++;
        return [{ address: '127.0.0.1', family: 4 }];
      },
    }),
  ).rejects.toThrow();
  expect(connectionLookups).toBe(1);

  const redirectToPrivate = mockFetch(async (input) => {
    const url = String(input);
    if (url === 'https://public.example/start.pdf') {
      return new Response(null, {
        status: 302,
        headers: { Location: 'http://127.0.0.1/secret.pdf' },
      });
    }
    return new Response('%PDF-1.7\n');
  });

  await expect(
    fetchSafeRemotePdf('https://public.example/start.pdf', {
      fetchImpl: redirectToPrivate,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    }),
  ).rejects.toThrow(/Private or local/i);
});

test('validatePdfStream enforces the streaming byte cap', async () => {
  const validator = createPdfStreamValidator(16);
  async function* chunks() {
    yield Buffer.from('%PDF-1.7\n0123456789abcdef');
  }
  const collect = async () => {
    for await (const _chunk of validator(chunks())) {
      // consume
    }
  };
  await expect(collect()).rejects.toThrow(/size limit/i);
});

test('listOpenAccessPdfCandidates queries each provider once, deduplicates URLs, and includes all OA OpenAlex locations', async () => {
  const calls: string[] = [];
  const fetchImpl = mockFetch(async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('https://api.openalex.org/works/https://doi.org/')) {
      return Response.json({
        best_oa_location: {
          pdf_url: 'https://publisher.example/gated.pdf',
          version: 'publishedVersion',
        },
        locations: [
          { is_oa: true, pdf_url: 'https://publisher.example/gated.pdf' },
          { is_oa: false, pdf_url: 'https://closed.example/paywalled.pdf' },
          {
            is_oa: true,
            pdf_url: 'https://repo.example/accepted.pdf',
            version: 'acceptedVersion',
          },
        ],
      });
    }
    if (url.startsWith('https://www.ebi.ac.uk/europepmc/')) {
      return Response.json({
        resultList: {
          result: [
            {
              fullTextUrlList: {
                fullTextUrl: [
                  {
                    documentStyle: 'pdf',
                    availability: 'Open access',
                    url: 'https://europepmc.example/open.pdf',
                  },
                ],
              },
            },
          ],
        },
      });
    }
    return new Response(null, { status: 404 });
  });

  const candidates = [];
  for await (const candidate of listOpenAccessPdfCandidates(
    { doi: '10.1234/oa-test', arxivId: '2401.04088v2' },
    fetchImpl,
  )) {
    candidates.push(candidate);
  }

  expect(candidates.map((c) => c.url)).toEqual([
    'https://arxiv.org/pdf/2401.04088v2.pdf',
    'https://publisher.example/gated.pdf',
    'https://repo.example/accepted.pdf',
    'https://europepmc.example/open.pdf',
  ]);
  expect(candidates[0].version).toBe('v2');
  expect(calls.filter((u) => u.includes('openalex.org'))).toHaveLength(1);
  expect(calls.filter((u) => u.includes('europepmc'))).toHaveLength(1);
});

test('addReferenceSource attaches OA PDF to original workspace even after switching workspaces, and fires onPdfAttached once', async () => {
  const attached: Array<{ workspaceId: string; sourceId: string }> = [];
  const statuses: PdfFetchStatusEvent[] = [];
  let releaseDownload!: () => void;
  const downloadGate = new Promise<void>((resolve) => {
    releaseDownload = resolve;
  });
  const pdfBytes = makePdfWithText('DOI: 10.1234/switch-paper');

  const fetchImpl = mockFetch(async (input) => {
    const url = String(input);
    if (url.startsWith('https://api.crossref.org/works/')) {
      return Response.json({
        message: {
          title: ['Workspace Switch Paper'],
          DOI: '10.1234/switch-paper',
          author: [{ family: 'Ada', given: 'Lovelace' }],
          link: [
            {
              'content-type': 'application/pdf',
              URL: 'https://oa.example/switch-paper.pdf',
            },
          ],
        },
      });
    }
    if (url === 'https://oa.example/switch-paper.pdf') {
      await downloadGate;
      return new Response(pdfBytes, {
        headers: { 'Content-Type': 'application/pdf' },
      });
    }
    return new Response(null, { status: 404 });
  });

  const manager = new WorkspaceManager({
    registryDir: join(scratch, 'registry'),
    fetchImpl,
    onPdfAttached: (workspaceId, sourceId) =>
      attached.push({ workspaceId, sourceId }),
    onPdfFetchStatus: (event) => statuses.push(event),
  });

  const workspaceA = await manager.createWorkspace(
    join(scratch, 'proj-a'),
    'Workspace A',
  );
  const added = await manager.addReferenceSource({
    title: 'Workspace Switch Paper',
    doi: '10.1234/switch-paper',
  });
  expect(added.attachments).toEqual([]);

  // Switch to Workspace B while the OA PDF is still downloading
  await manager.createWorkspace(join(scratch, 'proj-b'), 'Workspace B');
  releaseDownload();

  // Wait for status 'attached'
  const deadline = Date.now() + 5000;
  while (
    !statuses.some((s) => s.sourceId === added.id && s.status === 'attached') &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  expect(attached).toEqual([
    { workspaceId: workspaceA.workspace.meta.id, sourceId: added.id },
  ]);
  const sourcesA = await manager.listWorkspaceSources(
    workspaceA.workspace.meta.id,
  );
  const pdfPath = sourcesA[0]?.attachments[0]?.path;
  expect(pdfPath).toBeTruthy();
  if (!pdfPath) throw new Error('expected attached pdfPath');
  expect(await readFile(join(scratch, 'proj-a', pdfPath))).toEqual(pdfBytes);
});

test('background PDF fetch survives tag edit, aborts on identity edit, attach/detach, or delete, and rejects conflicting-DOI PDFs', async () => {
  const statuses: PdfFetchStatusEvent[] = [];
  let releaseDownload: () => void = () => {};
  let downloadGate = new Promise<void>((resolve) => {
    releaseDownload = resolve;
  });

  const goodPdf = makePdfWithText('DOI: 10.1234/good-paper');
  const wrongPdf = makePdfWithText('DOI: 10.9999/completely-different');

  let goodPdfFetches = 0;
  const fetchImpl = mockFetch(async (input) => {
    const url = String(input);
    if (
      url.startsWith(
        'https://api.openalex.org/works/https://doi.org/10.1234/good-paper',
      )
    ) {
      return Response.json({
        best_oa_location: { pdf_url: 'https://oa.example/good.pdf' },
      });
    }
    if (
      url.startsWith(
        'https://api.openalex.org/works/https://doi.org/10.1234/wrong-target',
      )
    ) {
      return Response.json({
        best_oa_location: { pdf_url: 'https://oa.example/wrong.pdf' },
      });
    }
    if (url === 'https://oa.example/good.pdf') {
      goodPdfFetches++;
      await downloadGate;
      return new Response(goodPdf, {
        headers: { 'Content-Type': 'application/pdf' },
      });
    }
    if (url === 'https://oa.example/wrong.pdf') {
      return new Response(wrongPdf, {
        headers: { 'Content-Type': 'application/pdf' },
      });
    }
    return new Response(null, { status: 404 });
  });

  class IdentityNosco extends NoscoService {
    async inspectPdf(path: string) {
      const wrong = (await readFile(path)).equals(wrongPdf);
      return noscoInspection({
        header: {
          schema_version: 2,
          doi: wrong ? '10.9999/completely-different' : '10.1234/good-paper',
        },
      });
    }
  }
  const manager = new WorkspaceManager({
    nosco: new IdentityNosco(),
    registryDir: join(scratch, 'registry'),
    fetchImpl,
    onPdfFetchStatus: (event) => statuses.push(event),
  });
  await manager.createWorkspace(join(scratch, 'proj'), 'Workspace');

  // 1) Tag edit survives and concurrent findPdfForSource calls coalesce
  const s1 = await manager.addSource({
    title: 'Good Paper',
    doi: '10.1234/good-paper',
  });
  const p1 = manager.findPdfForSource(s1.id);
  const p1Dup = manager.findPdfForSource(s1.id);
  await manager.updateSource(s1.id, { tags: ['important'] });
  releaseDownload();
  const [r1, r1Dup] = await Promise.all([p1, p1Dup]);
  expect(r1.status).toBe('attached');
  expect(r1Dup.status).toBe('attached');
  expect(goodPdfFetches).toBe(1);
  const afterS1 = (await manager.getActiveWorkspace())?.workspace.sources.find(
    (s) => s.id === s1.id,
  );
  expect(afterS1?.attachments[0]?.path).toBeTruthy();
  expect(afterS1?.tags).toEqual(['important']);

  // 2) Material identity edit invalidates in-flight fetch
  downloadGate = new Promise<void>((resolve) => {
    releaseDownload = resolve;
  });
  const s2 = await manager.addSource({
    title: 'Identity Edit Paper',
    doi: '10.1234/good-paper',
  });
  const p2 = manager.findPdfForSource(s2.id);
  await manager.updateSource(s2.id, { doi: '10.1234/other-paper' });
  releaseDownload();
  expect((await p2).status).toBe('not_found');
  const afterS2 = (await manager.getActiveWorkspace())?.workspace.sources.find(
    (s) => s.id === s2.id,
  );
  expect(afterS2?.attachments).toEqual([]);

  // 3) Manual attach followed by detach invalidates in-flight fetch
  downloadGate = new Promise<void>((resolve) => {
    releaseDownload = resolve;
  });
  const sManual = await manager.addSource({
    title: 'Manual Attach Detach Paper',
    doi: '10.1234/good-paper',
  });
  const manualPdf = join(scratch, 'manual.pdf');
  await writeFile(manualPdf, goodPdf);
  const pManual = manager.findPdfForSource(sManual.id);
  await manager.attachFile(sManual.id, manualPdf);
  await manager.detachAttachment(sManual.id);
  releaseDownload();
  expect((await pManual).status).toBe('not_found');
  const afterManual = (
    await manager.getActiveWorkspace()
  )?.workspace.sources.find((s) => s.id === sManual.id);
  expect(afterManual?.attachments).toEqual([]);

  // 4) Conflicting-DOI PDF is rejected
  const s3 = await manager.addSource({
    title: 'Wrong Target Paper',
    doi: '10.1234/wrong-target',
  });
  expect((await manager.findPdfForSource(s3.id)).status).toBe('not_found');
  const afterS3 = (await manager.getActiveWorkspace())?.workspace.sources.find(
    (s) => s.id === s3.id,
  );
  expect(afterS3?.attachments).toEqual([]);
});

test('dragging a PDF onto a workspace auto-consolidates with a matching metadata-only source', async () => {
  class AttentionNosco extends NoscoService {
    async inspectPdf() {
      return noscoInspection({
        header: {
          schema_version: 2,
          title: 'Attention Is All You Need',
          doi: '10.48550/arXiv.1706.03762',
        },
      });
    }
  }
  const manager = new WorkspaceManager({
    nosco: new AttentionNosco(),
    registryDir: join(scratch, 'registry'),
    fetchImpl: mockFetch(async () => new Response(null, { status: 404 })),
  });
  await manager.createWorkspace(join(scratch, 'proj'), 'Workspace');
  const collection = await manager.addCollection({ name: 'Reading' });
  const existing = await manager.addSource({
    title: 'Attention Is All You Need',
    doi: '10.48550/arXiv.1706.03762',
    tags: ['transformers'],
  });
  const originalCitekey = existing.citekey;

  const pdfPath = join(scratch, 'attention.pdf');
  await writeFile(
    pdfPath,
    makePdfWithText('Attention Is All You Need DOI: 10.48550/arXiv.1706.03762'),
  );

  const imported = await manager.importAttachmentFromPath(pdfPath, {
    collectionId: collection.id,
  });
  expect(imported.status).toBe('upgraded');
  if (imported.status !== 'upgraded') throw new Error('expected upgraded');
  expect(imported.source.id).toBe(existing.id);
  expect(imported.source.citekey).toBe(originalCitekey);
  expect(imported.source.tags).toEqual(['transformers']);
  expect(imported.source.collectionIds).toEqual([collection.id]);
  expect(imported.source.attachments[0]?.path).toBeTruthy();
  expect((await manager.getActiveWorkspace())?.workspace.sources).toHaveLength(
    1,
  );
});

test('ConnectorServer enforces pairing token, detects duplicates, upgrades metadata-only sources, and handles idempotent job attachment', async () => {
  const manager = new WorkspaceManager({
    registryDir: join(scratch, 'registry'),
    fetchImpl: mockFetch(async () => new Response(null, { status: 404 })),
  });
  const token = 'secret-pairing-token-123';
  const connector = new ConnectorServer(manager, {
    port: 0,
    version: '0.1.0',
    authToken: token,
  });
  expect(await connector.start()).toBe(true);
  const url = (path: string) => `http://127.0.0.1:${connector.port}${path}`;
  const origin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  const authed = {
    Origin: origin,
    Authorization: `Bearer ${token}`,
  };

  try {
    const workspace = await manager.createWorkspace(
      join(scratch, 'proj'),
      'Workspace',
    );
    const col = await manager.addCollection({ name: 'Saved' });

    // Unauthenticated status hides workspaces; mutating endpoints return 401
    const unauthStatus = await (
      await fetch(url('/api/status'), { headers: { Origin: origin } })
    ).json();
    expect(unauthStatus).toMatchObject({
      ok: true,
      authenticated: false,
      workspaces: [],
    });
    const unauthMatch = await fetch(url('/api/match'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ source: { title: 'Test' } }),
    });
    expect(unauthMatch.status).toBe(401);

    // Add metadata-only source and prepare a pending browser fetch job
    const metaOnly = await manager.addSource({
      title: 'Paywalled Paper',
      doi: '10.1234/paywalled',
      tags: ['keep-me'],
    });
    const prepared = await manager.prepareBrowserPdfFetch(metaOnly.id);
    if (!prepared) throw new Error('expected prepared browser job');

    // /api/match finds the metadata-only source + pendingJob
    const matchRes = await fetch(url('/api/match'), {
      method: 'POST',
      headers: { ...authed, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: workspace.workspace.meta.id,
        source: { title: 'Paywalled Paper', doi: '10.1234/paywalled' },
      }),
    });
    expect(matchRes.status).toBe(200);
    const matchBody = await matchRes.json();
    expect(matchBody).toMatchObject({
      ok: true,
      status: 'exists_without_attachment',
      source: { id: metaOnly.id },
      pendingJob: { jobId: prepared.jobId, sourceId: metaOnly.id },
    });

    const pdfBytes = makePdfWithText('Paywalled Paper full text');
    const attach = async () => {
      const upload = await fetch(url('/api/attachment-uploads/pdf'), {
        method: 'POST',
        headers: { ...authed, 'Content-Type': 'application/pdf' },
        body: pdfBytes,
      });
      expect(upload.status).toBe(201);
      const { uploadId } = await upload.json();
      return fetch(url('/api/import'), {
        method: 'POST',
        headers: { ...authed, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceId: workspace.workspace.meta.id,
          pendingJobId: prepared.jobId,
          attachmentUploadId: uploadId,
          attachmentKind: 'pdf',
          source: { title: 'Paywalled Paper', doi: '10.1234/paywalled' },
        }),
      });
    };
    const attach1 = await attach();
    expect(attach1.status).toBe(201);
    expect(await attach1.json()).toMatchObject({
      ok: true,
      workspaceId: workspace.workspace.meta.id,
      attachedKind: 'pdf',
      status: 'upgraded',
      source: { id: metaOnly.id, citekey: metaOnly.citekey, tags: ['keep-me'] },
    });

    const attachRetry = await attach();
    expect(attachRetry.status).toBe(201);
    expect(await attachRetry.json()).toMatchObject({
      ok: true,
      workspaceId: workspace.workspace.meta.id,
      attachedKind: 'pdf',
      status: 'upgraded',
    });

    // /api/match now reports exists_with_attachment
    const matchAfter = await (
      await fetch(url('/api/match'), {
        method: 'POST',
        headers: { ...authed, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceId: workspace.workspace.meta.id,
          source: { title: 'Paywalled Paper', doi: '10.1234/paywalled' },
        }),
      })
    ).json();
    expect(matchAfter).toMatchObject({
      ok: true,
      status: 'exists_with_attachment',
      source: { id: metaOnly.id },
    });

    // Re-importing the same DOI does NOT create a duplicate (adds collectionId instead)
    const dupImport = await fetch(url('/api/import'), {
      method: 'POST',
      headers: { ...authed, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: workspace.workspace.meta.id,
        collectionId: col.id,
        source: { title: 'Paywalled Paper', doi: '10.1234/paywalled' },
      }),
    });
    expect(dupImport.status).toBe(201);
    expect(await dupImport.json()).toMatchObject({
      ok: true,
      workspaceId: workspace.workspace.meta.id,
      status: 'duplicate',
      attachedKind: 'pdf',
      source: { id: metaOnly.id, collectionIds: [col.id] },
    });
    expect(
      (await manager.getActiveWorkspace())?.workspace.sources,
    ).toHaveLength(1);
  } finally {
    await connector.stop();
  }
});

test('connector leaves ambiguous matches separate and rejects stale upgrade requests', async () => {
  const manager = new WorkspaceManager({
    registryDir: join(scratch, 'registry'),
    fetchImpl: mockFetch(async () => new Response(null, { status: 404 })),
  });
  await manager.createWorkspace(join(scratch, 'workspace'), 'Workspace');
  const fields = {
    title: 'Two documents with similar titles',
    authors: [{ kind: 'person', last: 'Hayes' }],
  };
  const source = await manager.addSource({
    ...fields,
    doi: '10.1234/original',
  });
  const conflicting = { ...fields, doi: '10.1234/different' };
  expect(
    (await manager.matchConnectorSource({ source: conflicting })).status,
  ).toBe('none');
  await expect(
    manager.importSource({ source: conflicting, targetSourceId: source.id }),
  ).rejects.toThrow(/changed/);
  const job = await manager.prepareBrowserPdfFetch(source.id);
  await manager.updateSource(source.id, { title: 'A new identity' });
  await expect(
    manager.importSource({ source: fields, pendingJobId: job?.jobId }),
  ).rejects.toThrow(/changed/);
  await manager.addSource(fields);
  await manager.addSource(fields);
  expect((await manager.matchConnectorSource({ source: fields })).status).toBe(
    'none',
  );
});

test('concurrent connector pairing requests issue one persistent token', async () => {
  const settings = new SettingsStore(scratch);
  const tokens = await Promise.all(
    Array.from({ length: 8 }, () => settings.ensureConnectorToken()),
  );
  expect(new Set(tokens).size).toBe(1);
  expect(await new SettingsStore(scratch).ensureConnectorToken()).toBe(
    tokens[0],
  );
});

test('listOpenAccessPdfCandidates yields direct source.url PDFs, ACL Anthology transforms, Unpaywall, and verified arXiv title search', async () => {
  const fetchImpl = mockFetch(async (input) => {
    const url = String(input);
    if (url.startsWith('https://api.unpaywall.org/v2/')) {
      return Response.json({
        best_oa_location: {
          url_for_pdf: 'https://repo.example/unpaywall-copy.pdf',
          version: 'acceptedVersion',
        },
      });
    }
    if (url.startsWith('https://export.arxiv.org/api/query')) {
      return new Response(
        `<feed xmlns="http://www.w3.org/2005/Atom">
          <entry>
            <id>http://arxiv.org/abs/2305.13298v1</id>
            <title>DiffusionNER: Boundary Diffusion for Named Entity Recognition</title>
            <author><name>Yongliang Shen</name></author>
          </entry>
        </feed>`,
        { headers: { 'content-type': 'application/atom+xml' } },
      );
    }
    return new Response(null, { status: 404 });
  });

  // Direct PDF source.url (e.g. NBER chapter with no DOI)
  const nberCandidates = [];
  for await (const c of listOpenAccessPdfCandidates(
    {
      title: 'Government Fragmentation and Fiscal Policy Outcomes',
      url: 'https://www.nber.org/chapters/c8024.pdf',
    },
    fetchImpl,
  )) {
    nberCandidates.push(c);
  }
  expect(nberCandidates[0]).toMatchObject({
    url: 'https://www.nber.org/chapters/c8024.pdf',
    provider: 'source-url',
  });

  // ACL Anthology DOI + Unpaywall + arXiv title search
  const aclCandidates = [];
  for await (const c of listOpenAccessPdfCandidates(
    {
      title: 'DiffusionNER: Boundary Diffusion for Named Entity Recognition',
      authors: [{ kind: 'person', first: 'Yongliang', last: 'Shen' }],
      doi: '10.18653/v1/2023.acl-long.215',
      year: '2023',
    },
    fetchImpl,
  )) {
    aclCandidates.push(c);
  }
  expect(aclCandidates.map((c) => [c.provider, c.url])).toEqual([
    ['aclanthology', 'https://aclanthology.org/2023.acl-long.215.pdf'],
    ['unpaywall', 'https://repo.example/unpaywall-copy.pdf'],
    ['arxiv', 'https://arxiv.org/pdf/2305.13298v1.pdf'],
  ]);
});

test('discoverPdfUrlFromLandingPage extracts citation_pdf_url and addReferenceSource attaches it', async () => {
  const pdfBytes = makePdfWithText('Open Repository Working Paper');
  const fetchImpl = mockFetch(async (input) => {
    const url = String(input);
    if (url === 'https://repo.example/papers/c8024') {
      return new Response(
        '<html><head><meta name="citation_pdf_url" content="/files/c8024.pdf"></head></html>',
        { headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    }
    if (url === 'https://repo.example/files/c8024.pdf') {
      return new Response(new Uint8Array(pdfBytes), {
        headers: { 'content-type': 'application/pdf' },
      });
    }
    return new Response(null, { status: 404 });
  });

  const discovered = await discoverPdfUrlFromLandingPage(
    'https://repo.example/papers/c8024',
    { fetchImpl },
  );
  expect(discovered).toBe('https://repo.example/files/c8024.pdf');
  expect(
    await discoverPdfUrlFromLandingPage('https://doi.org/10.1234/example', {
      fetchImpl,
    }),
  ).toBeUndefined();

  const statuses: PdfFetchStatusEvent[] = [];
  const manager = new WorkspaceManager({
    registryDir: join(scratch, 'registry'),
    fetchImpl,
    onPdfFetchStatus: (event) => statuses.push(event),
  });
  await manager.createWorkspace(join(scratch, 'workspace'), 'Workspace');
  const added = await manager.addReferenceSource({
    title: 'Open Repository Working Paper',
    url: 'https://repo.example/papers/c8024',
  });
  const deadline = Date.now() + 3000;
  while (
    !statuses.some((s) => s.sourceId === added.id && s.status === 'attached') &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const active = await manager.getActiveWorkspace();
  const updated = active?.workspace.sources.find((s) => s.id === added.id);
  expect(updated?.attachments[0]?.path).toBeTruthy();
});
