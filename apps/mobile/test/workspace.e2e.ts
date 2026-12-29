import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

// A valid two-page PDF with selectable text and no external assets.
function samplePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
  ];
  for (const n of [5, 6]) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents ${n} 0 R >>`,
    );
  }
  for (const line of ['Study design', 'Conclusions']) {
    const stream = `BT /F1 24 Tf 60 700 Td (${line}) Tj ET`;
    objects.push(
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let pdf = '%PDF-1.4\n';
  let table = 'xref\n0 8\n0000000000 65535 f \n';
  for (const [i, obj] of objects.entries()) {
    table += `${pdf.length.toString().padStart(10, '0')} 00000 n \n`;
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  }
  return Buffer.from(
    `${pdf}${table}trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF`,
  );
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
});

try {
  // 1. Verify scoped Markdown editor WebView (dist/editor.html)
  const editorPage = await browser.newPage({
    viewport: { width: 800, height: 700 },
  });
  const editorMessages: Record<string, unknown>[] = [];
  await editorPage.exposeFunction('hostPost', (raw: string) => {
    editorMessages.push(JSON.parse(raw) as Record<string, unknown>);
  });
  await editorPage.addInitScript(() => {
    (
      window as unknown as {
        ReactNativeWebView: { postMessage(msg: string): void };
      }
    ).ReactNativeWebView = {
      postMessage(msg: string) {
        void (
          window as unknown as { hostPost(msg: string): Promise<void> }
        ).hostPost(msg);
      },
    };
  });
  const editorHtml = fs.readFileSync(
    path.join(import.meta.dir, '../dist/editor.html'),
    'utf8',
  );
  await editorPage.goto('about:blank');
  await editorPage.setContent(editorHtml);
  await editorPage.waitForFunction(() =>
    Boolean(
      (window as unknown as { __ziegelReceive?: unknown }).__ziegelReceive,
    ),
  );
  assert.ok(editorMessages.some((m) => m.type === 'ready'));
  await editorPage.evaluate(() => {
    (
      window as unknown as { __ziegelReceive(msg: unknown): void }
    ).__ziegelReceive({
      type: 'init',
      docId: 'note-1',
      text: '# Lecture\n\nHello',
      writable: true,
      live: true,
      context: {
        workspaceId: 'ws-1',
        notePath: 'notes/note-1.md',
        sources: [],
        noteCollections: [],
        noteSummaries: [],
        noteImages: [],
        pageLabels: [],
        noteEntries: [{ docId: 'note-1', path: 'notes/note-1.md' }],
      },
    });
  });
  await editorPage.locator('[aria-label="Markdown"]').click();
  await editorPage.keyboard.type(' world');
  const editMsg = editorMessages.find((m) => m.type === 'edits');
  assert.ok(editMsg, 'Editor should emit UTF-16 edit ops');
  await editorPage.close();

  // 2. Verify scoped PDF reader WebView (dist/pdf.html)
  const pdfBytes = samplePdf();
  const pdfPage = await browser.newPage({
    viewport: { width: 900, height: 800 },
  });
  const pdfMessages: Record<string, unknown>[] = [];
  await pdfPage.exposeFunction('hostPost', (raw: string) => {
    const msg = JSON.parse(raw) as Record<string, unknown>;
    pdfMessages.push(msg);
    if (msg.type === 'rpc' && typeof msg.id === 'number') {
      const id = msg.id;
      const args = Array.isArray(msg.args) ? msg.args : [];
      let result: unknown;
      if (msg.method === 'ensure') {
        result = pdfBytes.length;
      } else if (msg.method === 'chunk') {
        const offset = Number(args[1]);
        const length = Number(args[3] ?? 256 * 1024);
        result = pdfBytes.subarray(offset, offset + length).toString('base64');
      }
      void pdfPage.evaluate(
        (payload) => {
          (
            window as unknown as { __ziegelReceive(m: unknown): void }
          ).__ziegelReceive(payload);
        },
        { type: 'rpc-result', id, result },
      );
    }
  });
  await pdfPage.addInitScript(() => {
    (
      window as unknown as {
        ReactNativeWebView: { postMessage(msg: string): void };
      }
    ).ReactNativeWebView = {
      postMessage(msg: string) {
        void (
          window as unknown as { hostPost(msg: string): Promise<void> }
        ).hostPost(msg);
      },
    };
  });
  const pdfHtml = fs.readFileSync(
    path.join(import.meta.dir, '../dist/pdf.html'),
    'utf8',
  );
  await pdfPage.goto('about:blank');
  await pdfPage.setContent(pdfHtml);
  await pdfPage.evaluate(() => {
    (
      window as unknown as { __ziegelReceive(msg: unknown): void }
    ).__ziegelReceive({
      type: 'init',
      workspaceId: 'ws-1',
      writable: true,
      source: {
        id: 'src-1',
        title: 'Sample Paper',
        type: 'article',
        citekey: 'sample2026',
        authors: [],
        tags: [],
        collectionIds: [],
        highlights: [],
        attachments: [
          {
            kind: 'pdf',
            path: 'sources/src-1.pdf',
            name: 'sample.pdf',
            sha256: 'a'.repeat(64),
          },
        ],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      attachment: {
        kind: 'pdf',
        path: 'sources/src-1.pdf',
        name: 'sample.pdf',
        sha256: 'a'.repeat(64),
      },
    });
  });
  await pdfPage.locator('.textLayer').first().waitFor({ timeout: 5000 });
  const text = await pdfPage.locator('.textLayer').first().textContent();
  assert.ok(text?.includes('Study design'), 'PDF text layer should render');
  await pdfPage.close();
} finally {
  await browser.close();
}
