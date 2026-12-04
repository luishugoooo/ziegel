import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ZIEGEL_PREVIEW_SOURCE } from '../src/shared/typst-preview-bridge';
import {
  createScenarioSeed,
  type HarnessScenarioName,
} from '../src/ui-harness/fixtures';
import { createHarnessMiddleware } from '../src/ui-harness/harness-server.mts';
import {
  createZiegelHarness,
  type InstallHarnessOptions,
} from '../src/ui-harness/mock-api';
import { renderMockPreviewHtml } from '../src/ui-harness/preview-page';
import {
  SAMPLE_PDF_PRIMARY,
  SAMPLE_PDF_SECONDARY,
} from '../src/ui-harness/sample-pdf';

import {
  decodeMessage,
  encodeMessage,
  HARNESS_HEADER,
} from '../src/ui-harness/transport';

const harness = createHarnessMiddleware();
const server = createServer(harness.middleware);
let origin = '';

beforeAll(async () => {
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await harness.dispose();
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
});

// SSE delivery is covered at the middleware boundary in the backend test.
function connectHarness(options: InstallHarnessOptions) {
  return createZiegelHarness(options, {
    origin,
    async post<T>(route: string, body?: unknown) {
      const response = await fetch(`${origin}/${route}`, {
        method: 'POST',
        headers: { [HARNESS_HEADER]: '1', 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : encodeMessage(body),
        signal: AbortSignal.timeout(3000),
      });
      const reply = decodeMessage<T & { error?: string }>(
        await response.text(),
      );
      if (!response.ok)
        throw new Error(reply.error ?? 'Harness request failed.');
      return reply;
    },
    async connect() {},
  });
}

describe('ui-harness fixtures and browser API', () => {
  const scenarios: HarnessScenarioName[] = [
    'default',
    'empty',
    'typst',
    'notes',
    'pdf',
    'welcome',
    'setup',
  ];

  test('all scenarios seed valid snapshots and NoteSummary collection arrays', async () => {
    for (const scenario of scenarios) {
      const seed = createScenarioSeed(scenario);
      expect(seed.name).toBe(scenario);
      const { api } = await connectHarness({ scenario, latencyMs: 0 });
      const active = await api.projects.getActive();
      if (scenario === 'welcome') {
        expect(active).toBeNull();
      } else {
        expect(active).not.toBeNull();
        for (const note of active?.notes ?? []) {
          expect(Array.isArray(note.collectionIds)).toBe(true);
          if (note.sourceId) expect(note.collectionIds).toEqual([]);
        }
      }
    }
  });

  test('in-memory PDF fixtures have valid PDF 1.4 header, xref, and EOF', () => {
    const decoder = new TextDecoder();
    for (const bytes of [SAMPLE_PDF_PRIMARY, SAMPLE_PDF_SECONDARY]) {
      const text = decoder.decode(bytes);
      expect(text.startsWith('%PDF-1.4\n')).toBe(true);
      expect(text).toContain('\nxref\n');
      expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    }
  });

  test('readPdf returns fresh Uint8Array copies per call', async () => {
    const { api } = await connectHarness({ scenario: 'pdf', latencyMs: 0 });
    const first = await api.sources.readPdf('src-vance-2025');
    const second = await api.sources.readPdf('src-vance-2025');
    expect(first).toBeInstanceOf(Uint8Array);
    expect(second).toBeInstanceOf(Uint8Array);
    expect(first).not.toBe(second);
    expect(first?.buffer).not.toBe(second?.buffer);
  });

  test('loads and searches seeded EPUB chapters and a snapshot', async () => {
    const { api } = await connectHarness({ scenario: 'default', latencyMs: 0 });
    const manifest = await api.sources.getReaderManifest('src-field-notes');
    expect(manifest?.kind).toBe('epub');
    expect(manifest?.sectionCount).toBe(2);
    expect(
      await api.sources.readReaderSection('src-field-notes', 1, 'wrong digest'),
    ).toBeNull();
    const hits = await api.sources.searchReaderDocument(
      'src-field-notes',
      'What does the author notice?',
      manifest?.attachmentSha256,
    );
    expect(hits.map(({ sectionIndex }) => sectionIndex)).toEqual([0, 1]);
    const chapter = await api.sources.readReaderSection(
      'src-field-notes',
      1,
      manifest?.attachmentSha256,
    );
    expect(chapter?.canonicalText.slice(hits[1].start, hits[1].end)).toBe(
      'What does the author notice?',
    );

    const snapshot = await api.sources.getReaderManifest('src-web-margins');
    expect(snapshot?.kind).toBe('snapshot');
    expect(snapshot?.sectionCount).toBe(1);
    await expect(
      api.sources.openAttachmentExternal('src-web-margins'),
    ).resolves.toBeUndefined();
  });

  test('supports mutations, logs, failure injection, and push events', async () => {
    const { api, controller } = await connectHarness({
      scenario: 'default',
      latencyMs: 0,
    });

    const receivedDiagnostics: unknown[] = [];
    const offDiag = api.events.onTypstDiagnostics((event) => {
      receivedDiagnostics.push(event);
    });
    controller.emit.diagnostics('typst/main.typ', [
      { severity: 'error', message: 'Unknown variable: foo', line: 4 },
    ]);
    offDiag();
    expect(receivedDiagnostics).toHaveLength(1);

    await api.notes.write('notes/scratchpad.md', '# Updated\nBody');
    await api.shell.openExternal('https://typst.app/docs/');
    expect(controller.logs.savedLog).toHaveLength(1);
    expect(controller.logs.externalLinks[0]?.url).toBe(
      'https://typst.app/docs/',
    );

    controller.fail('notes.write', 'Simulated disk full', { once: true });
    await expect(
      api.notes.write('notes/scratchpad.md', '# Fail'),
    ).rejects.toThrow('Simulated disk full');
    await expect(
      api.notes.write('notes/scratchpad.md', '# Succeeds again'),
    ).resolves.toMatchObject({ path: 'notes/scratchpad.md' });

    await expect(
      api.notes.updateCollections('notes/vance2025.md', ['ncol-drafts']),
    ).rejects.toThrow('Linked notes cannot be assigned to note collections.');
    await api.sources.delete('src-vance-2025');
    const afterDelete = await api.projects.getActive();
    expect(
      afterDelete?.notes.some((n) => n.path === 'notes/vance2025.md'),
    ).toBe(false);
  });

  test('mock preview HTML embeds the real Ziegel preview bridge protocol', () => {
    const html = renderMockPreviewHtml();
    expect(html).toContain(ZIEGEL_PREVIEW_SOURCE);
    expect(html).toContain("send('ready')");
    expect(html).toContain("send('render-status'");
  });
});

test('Typst harness supports nested folders, asset reads, imports, moves, and external actions', async () => {
  const { api, controller } = await connectHarness({
    scenario: 'typst',
    latencyMs: 0,
  });
  const active = await api.projects.getActive();
  expect(active?.typstFolders).toContainEqual({
    path: 'typst/appendix',
    name: 'appendix',
  });
  expect(active?.typstAssets).toContainEqual(
    expect.objectContaining({
      path: 'typst/figures/diagram.svg',
      extension: '.svg',
    }),
  );
  const diagram = await api.typst.readAsset('typst/figures/diagram.svg');
  expect(new TextDecoder().decode(diagram)).toContain('<svg');
  expect(await api.typst.readAsset('typst/figures/diagram.svg')).not.toBe(
    diagram,
  );

  const preview = await api.typst.previewStart('typst/main.typ');
  expect(new URL(preview.url).origin).toBe(origin);
  expect(new URL(preview.url).pathname).toBe('/__harness/preview.html');
  await api.typst.lspOpen('typst/main.typ', '= Initial', 1);
  await api.typst.lspChange('typst/main.typ', '= Changed', 2);
  expect(controller.logs.lspCalls).toEqual([
    expect.objectContaining({
      method: 'previewStart',
      args: { taskId: preview.taskId },
    }),
    expect.objectContaining({
      method: 'lspOpen',
      args: { version: 1, length: 9 },
    }),
    expect.objectContaining({
      method: 'lspChange',
      args: { version: 2, length: 9 },
    }),
  ]);

  await api.sources.openAttachmentExternal('src-vance-2025');
  await api.typst.openExternal('typst/figures/diagram.svg');
  expect(controller.logs.externalLinks.map(({ url }) => url)).toEqual([
    `${active?.path}/${active?.project.sources.find(({ id }) => id === 'src-vance-2025')?.attachment?.path}`,
    `${active?.path}/typst/figures/diagram.svg`,
  ]);
  await expect(api.typst.reveal('typst')).resolves.toBeUndefined();
  await expect(api.typst.importFiles('typst/appendix')).resolves.toEqual([
    { path: 'typst/appendix/intro.typ', kind: 'typst' },
  ]);
  expect(await api.typst.createFolder('typst/appendix/imported')).toEqual({
    path: 'typst/appendix/imported',
    name: 'imported',
  });
  expect(
    await api.typst.importPaths(
      [
        new File([SAMPLE_PDF_PRIMARY], 'report.pdf'),
        new File([SAMPLE_PDF_PRIMARY], 'report.pdf'),
        new File(['= Imported introduction'], 'intro.typ'),
      ].map((file) => api.files.getPath(file)),
      'typst/appendix/imported',
    ),
  ).toEqual([
    { path: 'typst/appendix/imported/report.pdf', kind: 'asset' },
    { path: 'typst/appendix/imported/report-2.pdf', kind: 'asset' },
    { path: 'typst/appendix/imported/intro.typ', kind: 'typst' },
  ]);
  expect(await api.typst.move('typst/appendix', 'typst/backmatter')).toEqual({
    path: 'typst/backmatter',
    kind: 'folder',
  });
  expect(
    await api.typst.readAsset('typst/backmatter/imported/report.pdf'),
  ).toEqual(SAMPLE_PDF_PRIMARY);
  await api.typst.delete('typst/backmatter');
  const updated = await api.projects.getActive();
  expect(
    updated?.typstAssets.some(({ path }) =>
      path.startsWith('typst/backmatter/'),
    ),
  ).toBe(false);
  expect(
    updated?.typstFiles.some(({ path }) =>
      path.startsWith('typst/backmatter/'),
    ),
  ).toBe(false);
  await expect(api.typst.reveal('typst/backmatter')).rejects.toThrow(
    'File not found',
  );
  await controller.loadScenario('empty');
  expect(controller.getState().snapshot?.project.sources).toEqual([]);
});

test('harness supports optional embeddings install, toggle, vector search, and uninstall', async () => {
  const { api } = await connectHarness({ scenario: 'default', latencyMs: 0 });
  const before = await api.semantic.checkEmbeddings();
  expect(before.installed).toBe(false);
  expect(
    await api.semantic.searchVectors({ requestId: 'r0', query: 'attention' }),
  ).toEqual([]);

  const installed = await api.toolchains.install('embeddings');
  expect(installed.installed).toBe(true);
  expect(installed.enabled).toBe(true);
  expect(installed.available).toBe(true);

  const paused = await api.semantic.setEmbeddingsEnabled(false);
  expect(paused.enabled).toBe(false);
  expect(
    await api.semantic.searchVectors({ requestId: 'r1', query: 'attention' }),
  ).toEqual([]);

  await api.semantic.setEmbeddingsEnabled(true);
  await api.semantic.cancelVectorSearch('r2');
  expect(
    await api.semantic.searchVectors({ requestId: 'r2', query: 'attention' }),
  ).toEqual([]);

  await api.toolchains.uninstall('embeddings');
  const after = await api.semantic.checkEmbeddings();
  expect(after.installed).toBe(false);
  expect(after.enabled).toBe(false);
});
