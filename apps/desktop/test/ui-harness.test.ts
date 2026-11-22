import { describe, expect, test } from 'bun:test';
import { MAPLE_PREVIEW_SOURCE } from '../src/shared/typst-preview-bridge';
import {
  createScenarioSeed,
  type HarnessScenarioName,
} from '../src/ui-harness/fixtures';
import { createMapleHarness } from '../src/ui-harness/mock-api';
import { renderMockPreviewHtml } from '../src/ui-harness/preview-page';
import {
  SAMPLE_PDF_PRIMARY,
  SAMPLE_PDF_SECONDARY,
} from '../src/ui-harness/sample-pdf';

describe('ui-harness fixtures and mock API', () => {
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
      const { api } = createMapleHarness({ scenario, latencyMs: 0 });
      const active = await api.projects.getActive();
      if (scenario === 'welcome') {
        expect(active).toBeNull();
      } else {
        expect(active).not.toBeNull();
        for (const note of active?.notes ?? []) {
          expect(Array.isArray(note.collectionIds)).toBe(true);
          expect(Array.isArray(note.mirroredCollectionIds)).toBe(true);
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
    const { api } = createMapleHarness({ scenario: 'pdf', latencyMs: 0 });
    const first = await api.sources.readPdf('src-vance-2025');
    const second = await api.sources.readPdf('src-vance-2025');
    expect(first).toBeInstanceOf(Uint8Array);
    expect(second).toBeInstanceOf(Uint8Array);
    expect(first).not.toBe(second);
    expect(first?.buffer).not.toBe(second?.buffer);
  });

  test('supports mutations, logs, failure injection, and push events', async () => {
    const { api, controller } = createMapleHarness({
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
  });

  test('mock preview HTML embeds the real Maple preview bridge protocol', () => {
    const html = renderMockPreviewHtml();
    expect(html).toContain(MAPLE_PREVIEW_SOURCE);
    expect(html).toContain("send('ready')");
    expect(html).toContain("send('render-status'");
  });
});
