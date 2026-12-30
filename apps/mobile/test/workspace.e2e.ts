import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { SourceHighlight, SourceItem } from '@ziegel/shared';
import { chromium } from 'playwright-core';
import { pdfIndex } from '../../../packages/shared/test/fixtures';

// Existing PDF links must not produce popups until an index arrives.
function samplePdfWithReferences() {
  const page1Stream = [
    'BT /F1 16 Tf 60 720 Td (Introduction and related work [1] see Figure 1.) Tj ET',
    'BT /F1 14 Tf 60 660 Td (Additional evidence [1, 2] and Smith \\(2021\\) confirm this.) Tj ET',
  ].join('\n');
  const page2Stream = [
    'BT /F1 14 Tf 60 700 Td (Figure 1: Architecture overview diagram) Tj ET',
    '0.85 0.35 0.25 rg 60 600 220 80 re f 0 0 0 rg',
    'BT /F1 16 Tf 60 520 Td (References) Tj ET',
    'BT /F1 12 Tf 60 480 Td ([1] Vaswani, A., & Shazeer, N. \\(2017\\). Attention is all you need.) Tj ET',
    'BT /F1 12 Tf 75 462 Td (Advances in Neural Information Processing Systems. arXiv:1706.03762) Tj ET',
    'BT /F1 12 Tf 60 430 Td ([2] Smith, J. \\(2021\\). Embodied reading workflows.) Tj ET',
    'BT /F1 12 Tf 75 412 Td (CHI Conference. https://doi.org/10.1145/3411764.3445001) Tj ET',
  ].join('\n');

  const objects = [
    // 1: Catalog with named destinations
    '<< /Type /Catalog /Pages 2 0 R /Dests << /cite.vaswani [4 0 R /XYZ 60 492 null] /fig.arch [4 0 R /XYZ 60 715 null] >> >>',
    // 2: Pages
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    // 3: Page 1 (with two internal Link annotations covering `[1]` and `Figure 1`)
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 5 0 R /Annots [8 0 R 9 0 R] >>',
    // 4: Page 2
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>',
    // 5: Page 1 contents
    `<< /Length ${page1Stream.length} >>\nstream\n${page1Stream}\nendstream`,
    // 6: Page 2 contents
    `<< /Length ${page2Stream.length} >>\nstream\n${page2Stream}\nendstream`,
    // 7: Font
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    // 8: Link annotation for `[1]` on page 1 -> /cite.vaswani
    '<< /Type /Annot /Subtype /Link /Rect [285 715 312 738] /Border [0 0 0] /Dest /cite.vaswani >>',
    // 9: Link annotation for `Figure 1` on page 1 -> /fig.arch
    '<< /Type /Annot /Subtype /Link /Rect [342 715 415 738] /Border [0 0 0] /Dest /fig.arch >>',
  ];

  let pdf = '%PDF-1.4\n';
  let table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const [i, obj] of objects.entries()) {
    table += `${pdf.length.toString().padStart(10, '0')} 00000 n \n`;
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  }
  return Buffer.from(
    `${pdf}${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF`,
  );
}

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
  for (const line of [
    'Study design and experimental protocol',
    'Conclusions and future work',
  ]) {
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
      text: '# Lecture\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\nHello',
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

  // 1a. Pen -> Touch switch on already-focused Markdown editor forces a clean
  //     blur -> focus transition so iPadOS re-presents the software keyboard,
  //     while subsequent Touch -> Touch taps do not spuriously blur.
  const penToTouch = await editorPage.evaluate(async () => {
    const content = document.querySelector<HTMLElement>(
      '[aria-label="Markdown"]',
    );
    if (!content) throw new Error('Missing Markdown contentDOM');
    content.focus();
    const events: string[] = [];
    const onBlur = () => events.push('blur');
    const onFocus = () => events.push('focus');
    content.addEventListener('blur', onBlur);
    content.addEventListener('focus', onFocus);

    const rect = content.getBoundingClientRect();
    const x = rect.left + 40;
    const y = rect.top + 30;
    const fire = (
      target: EventTarget,
      type: string,
      pointerType: string,
      pointerId: number,
      cx = x,
      cy = y,
    ) =>
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId,
          pointerType,
          isPrimary: true,
          button: 0,
          buttons: type === 'pointerup' ? 0 : 1,
          clientX: cx,
          clientY: cy,
        }),
      );

    // Apple Pencil interaction while editor stays focused.
    fire(content, 'pointerdown', 'pen', 1);
    fire(content, 'pointerup', 'pen', 1);

    // Switch to finger tap on the same focused editor.
    fire(content, 'pointerdown', 'touch', 2);
    const blurredOnDown = document.activeElement !== content;
    fire(content, 'pointerup', 'touch', 2);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const focusedAfterTap = document.activeElement === content;
    const eventsAfterSwitch = [...events];

    // Subsequent finger tap must not spuriously blur.
    events.length = 0;
    fire(content, 'pointerdown', 'touch', 3);
    fire(content, 'pointerup', 'touch', 3);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const eventsAfterSecondTouch = [...events];

    // Pen -> Touch scroll (drag > 10px) blurs on down and must NOT refocus.
    events.length = 0;
    fire(content, 'pointerdown', 'pen', 4);
    fire(content, 'pointerup', 'pen', 4);
    fire(content, 'pointerdown', 'touch', 5, x, y);
    fire(window, 'pointermove', 'touch', 5, x, y + 36);
    fire(window, 'pointerup', 'touch', 5, x, y + 36);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const focusedAfterScroll = document.activeElement === content;

    // Host keyboard-hidden while focused (e.g. Scribble / split-screen Pencil)
    // arms recovery on next touch tap; keyboard-shown prevents blur.
    content.focus();
    events.length = 0;
    const receive = (window as unknown as { __ziegelReceive(m: unknown): void })
      .__ziegelReceive;
    receive({ type: 'keyboard-shown' });
    fire(content, 'pointerdown', 'touch', 6);
    fire(content, 'pointerup', 'touch', 6);
    const eventsWhileKeyboardOpen = [...events];

    receive({ type: 'keyboard-hidden' });
    fire(content, 'pointerdown', 'touch', 7);
    fire(content, 'pointerup', 'touch', 7);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const eventsAfterKeyboardHidden = [...events];
    const focusedAfterKeyboardHidden = document.activeElement === content;

    content.removeEventListener('blur', onBlur);
    content.removeEventListener('focus', onFocus);

    return {
      blurredOnDown,
      focusedAfterTap,
      eventsAfterSwitch,
      eventsAfterSecondTouch,
      focusedAfterScroll,
      eventsWhileKeyboardOpen,
      eventsAfterKeyboardHidden,
      focusedAfterKeyboardHidden,
    };
  });
  assert.equal(
    penToTouch.blurredOnDown,
    true,
    'Touch pointerdown after pen must blur already-focused editor',
  );
  assert.equal(
    penToTouch.focusedAfterTap,
    true,
    'Touch tap after pen must refocus editor',
  );
  assert.deepEqual(
    penToTouch.eventsAfterSwitch,
    ['blur', 'focus'],
    'Pen-to-touch tap should emit a clean blur -> focus cycle',
  );
  assert.deepEqual(
    penToTouch.eventsAfterSecondTouch,
    [],
    'Subsequent touch-to-touch tap must not spuriously blur',
  );
  assert.equal(
    penToTouch.focusedAfterScroll,
    false,
    'Touch scroll drag after pen must not refocus editor',
  );
  assert.deepEqual(
    penToTouch.eventsWhileKeyboardOpen,
    [],
    'Touch tap while keyboard is already shown must not blur',
  );
  assert.deepEqual(
    penToTouch.eventsAfterKeyboardHidden,
    ['blur', 'focus'],
    'Touch tap after keyboard hides while focused should emit blur -> focus',
  );
  assert.equal(
    penToTouch.focusedAfterKeyboardHidden,
    true,
    'Editor should remain focused after keyboard-hidden recovery tap',
  );

  // 1b. Pen -> Touch inside an interactive table cell recovers focus cleanly.
  await editorPage
    .locator('.note-table-widget td[data-row="1"]')
    .first()
    .click();
  await editorPage.locator('.note-table-cell-input').waitFor({
    timeout: 2000,
  });
  const tablePenToTouch = await editorPage.evaluate(async () => {
    const cellContent = document.querySelector<HTMLElement>(
      '.note-table-cell-input',
    );
    if (!cellContent) throw new Error('Missing table cell editor');
    const rect = cellContent.getBoundingClientRect();
    const x = rect.left + 8;
    const y = rect.top + 8;
    const fire = (
      target: EventTarget,
      type: string,
      pointerType: string,
      pointerId: number,
    ) =>
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId,
          pointerType,
          isPrimary: true,
          button: 0,
          buttons: type === 'pointerup' ? 0 : 1,
          clientX: x,
          clientY: y,
        }),
      );
    fire(cellContent, 'pointerdown', 'pen', 11);
    fire(cellContent, 'pointerup', 'pen', 11);
    fire(cellContent, 'pointerdown', 'touch', 12);
    const closedOnDown = !document.querySelector('.note-table-cell-input');
    fire(window, 'pointerup', 'touch', 12);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const reopened = document.querySelector<HTMLElement>(
      '.note-table-cell-input',
    );
    return {
      closedOnDown,
      refocused: Boolean(reopened && document.activeElement === reopened),
    };
  });
  assert.equal(
    tablePenToTouch.closedOnDown,
    true,
    'Touch pointerdown after pen should blur active table cell',
  );
  assert.equal(
    tablePenToTouch.refocused,
    true,
    'Touch tap after pen should reopen and refocus table cell',
  );

  // 1c. Pen -> Touch inside the toolbar search input recovers focus cleanly.
  await editorPage
    .locator('[aria-label="Markdown"] > .cm-line')
    .first()
    .click();
  await editorPage.locator('[aria-label="Cite"]').click();
  await editorPage.locator('.note-picker input[type="search"]').waitFor({
    timeout: 2000,
  });
  const pickerPenToTouch = await editorPage.evaluate(async () => {
    const input = document.querySelector<HTMLInputElement>(
      '.note-picker input[type="search"]',
    );
    if (!input) throw new Error('Missing picker search input');
    const events: string[] = [];
    input.addEventListener('blur', () => events.push('blur'));
    input.addEventListener('focus', () => events.push('focus'));
    const rect = input.getBoundingClientRect();
    const x = rect.left + 12;
    const y = rect.top + 12;
    const fire = (type: string, pointerType: string, pointerId: number) =>
      input.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId,
          pointerType,
          isPrimary: true,
          button: 0,
          buttons: type === 'pointerup' ? 0 : 1,
          clientX: x,
          clientY: y,
        }),
      );
    fire('pointerdown', 'pen', 21);
    fire('pointerup', 'pen', 21);
    fire('pointerdown', 'touch', 22);
    fire('pointerup', 'touch', 22);
    await new Promise((resolve) => setTimeout(resolve, 120));
    return {
      events,
      focused: document.activeElement === input,
    };
  });
  assert.deepEqual(
    pickerPenToTouch.events,
    ['blur', 'focus'],
    'Pen-to-touch tap on toolbar search input should emit blur -> focus',
  );
  assert.equal(
    pickerPenToTouch.focused,
    true,
    'Toolbar search input should regain focus after pen-to-touch tap',
  );

  await editorPage.close();

  // 2. Verify scoped PDF reader WebView (dist/pdf.html) at 2x Retina DPR
  //    and with `crypto.randomUUID` removed (matching iPadOS about:blank WKWebView).
  const pdfBytes = samplePdf();
  const pdfContext = await browser.newContext({
    viewport: { width: 900, height: 800 },
    deviceScaleFactor: 2,
  });
  const pdfPage = await pdfContext.newPage();
  const pdfErrors: string[] = [];
  pdfPage.on('pageerror', (err) => pdfErrors.push(err.message));

  const sourceState: SourceItem = {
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
  };

  let ensureCount = 0;
  let deferHostEcho = false;
  const pdfMessages: Record<string, unknown>[] = [];
  const pushSourceToWebView = async () => {
    await pdfPage.evaluate(
      (payload) => {
        (
          window as unknown as { __ziegelReceive(m: unknown): void }
        ).__ziegelReceive(payload);
      },
      { type: 'set-source', source: sourceState, writable: true },
    );
  };

  await pdfPage.exposeFunction('hostPost', (raw: string) => {
    const msg = JSON.parse(raw) as Record<string, unknown>;
    pdfMessages.push(msg);
    if (msg.type === 'rpc' && typeof msg.id === 'number') {
      const id = msg.id;
      const args = Array.isArray(msg.args) ? msg.args : [];
      let result: unknown;
      if (msg.method === 'ensure') {
        ensureCount++;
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
    } else if (msg.type === 'highlight' && msg.highlight) {
      const h = msg.highlight as SourceHighlight;
      if (msg.remove) {
        sourceState.highlights = sourceState.highlights.filter(
          (item) => item.id !== h.id,
        );
      } else {
        sourceState.highlights = [
          ...sourceState.highlights.filter((item) => item.id !== h.id),
          h,
        ];
      }
      if (!deferHostEcho) {
        void pushSourceToWebView();
      }
    }
  });

  await pdfPage.addInitScript(() => {
    // Simulate non-secure iPadOS WKWebView (about:blank) where crypto.randomUUID is absent.
    Object.defineProperty(crypto, 'randomUUID', {
      value: undefined,
      configurable: true,
    });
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
  await pdfPage.evaluate(
    (payload) => {
      (
        window as unknown as { __ziegelReceive(msg: unknown): void }
      ).__ziegelReceive(payload);
    },
    {
      type: 'init',
      workspaceId: 'ws-1',
      writable: true,
      source: sourceState,
      attachment: sourceState.attachments[0],
    },
  );

  await pdfPage.locator('.textLayer span').first().waitFor({ timeout: 5000 });
  const text = await pdfPage.locator('.textLayer').first().textContent();
  assert.ok(text?.includes('Study design'), 'PDF text layer should render');

  // 2a. Verify default Apple Pencil mode is selection highlighting (`Highlight text`).
  const defaultToolPressed = await pdfPage
    .locator('[aria-label="Highlight text"]')
    .getAttribute('aria-pressed');
  assert.equal(
    defaultToolPressed,
    'true',
    'Default mode must be text selection highlighting',
  );

  // 2b. Verify Apple Pencil drag-to-highlight creates live preview and commits immediately
  //     with zero disappearance even while host round-trip is deferred.
  deferHostEcho = true;
  const spanBox = await pdfPage
    .locator('.textLayer span')
    .first()
    .boundingBox();
  assert.ok(spanBox, 'First text span should have bounding box');

  await pdfPage.evaluate(
    ({ x1, x2, y }) => {
      const target = document.querySelector('.textLayer span');
      if (!target) throw new Error('Missing text span');
      const fire = (type: string, clientX: number, buttons: number) =>
        target.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 11,
            pointerType: 'pen',
            isPrimary: true,
            button: 0,
            buttons,
            clientX,
            clientY: y,
          }),
        );
      fire('pointerdown', x1, 1);
      fire('pointermove', (x1 + x2) / 2, 1);
      fire('pointermove', x2, 1);
    },
    {
      x1: spanBox.x + 4,
      x2: spanBox.x + Math.min(spanBox.width - 4, 180),
      y: spanBox.y + spanBox.height / 2,
    },
  );

  await pdfPage.locator('.hl-preview').first().waitFor({ timeout: 2000 });
  await pdfPage.evaluate(
    ({ x2, y }) => {
      const target = document.querySelector('.textLayer span');
      if (!target) throw new Error('Missing text span');
      target.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          cancelable: true,
          pointerId: 11,
          pointerType: 'pen',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: x2,
          clientY: y,
        }),
      );
    },
    {
      x2: spanBox.x + Math.min(spanBox.width - 4, 180),
      y: spanBox.y + spanBox.height / 2,
    },
  );

  // Immediately visible BEFORE host echoes set-source!
  const immediateRects = await pdfPage
    .locator('.hl-rect[data-highlight]')
    .count();
  assert.ok(
    immediateRects >= 1,
    'Text highlight must render immediately on Pencil lift before host echo',
  );
  assert.equal(
    sourceState.highlights.length,
    1,
    'Host should receive persisted text highlight',
  );
  assert.ok(
    sourceState.highlights[0].text.includes('Study'),
    `Expected highlighted text to include "Study", got "${sourceState.highlights[0].text}"`,
  );

  // Echo host state back and confirm zero duplicates or disappearance.
  deferHostEcho = false;
  await pushSourceToWebView();
  assert.equal(
    await pdfPage.locator('.hl-rect[data-highlight]').count(),
    immediateRects,
    'Highlight should remain stably rendered after host echo',
  );

  // 2c. Verify native DOM text selection in `Select text` mode survives iOS touch selection collapse.
  await pdfPage.locator('[aria-label="Select text"]').click();
  await pdfPage.evaluate(() => {
    const span = document.querySelector('.textLayer span');
    const node = span?.firstChild;
    if (!node) throw new Error('Missing text node');
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, Math.min(12, node.textContent?.length ?? 0));
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await pdfPage.locator('.selection-bar').waitFor({ timeout: 2000 });
  // Simulate iOS collapsing selection right before click lands on swatch!
  await pdfPage.evaluate(() => {
    window.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
  });
  await pdfPage
    .locator('.selection-bar [aria-label="Highlight in sage"]')
    .click();
  assert.equal(
    sourceState.highlights.length,
    2,
    'Native selection highlight should succeed even when selection collapses on tap',
  );
  assert.equal(sourceState.highlights[1].color, 'sage');
  assert.ok(
    (await pdfPage
      .locator('.hl-rect[data-highlight][data-color="sage"]')
      .count()) >= 1,
    'Sage selection highlight should render in DOM',
  );

  // 2d. Verify freehand Pen stroke stays visible immediately on Pencil lift (zero disappearance)
  //     and renders as crisp vector SVG (not a low-res raster ink canvas).
  await pdfPage.locator('[aria-label="Pen"]').click();
  deferHostEcho = true;
  const pageBox = await pdfPage.locator('.surface').first().boundingBox();
  assert.ok(pageBox, 'Page surface should have bounding box');

  await pdfPage.evaluate(
    ({ x, y }) => {
      const surface = document.querySelector('.surface');
      if (!surface) throw new Error('Missing surface');
      const fire = (
        type: string,
        clientX: number,
        clientY: number,
        buttons: number,
      ) =>
        surface.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 22,
            pointerType: 'pen',
            isPrimary: true,
            button: 0,
            buttons,
            clientX,
            clientY,
          }),
        );
      fire('pointerdown', x, y, 1);
      fire('pointermove', x + 40, y + 18, 1);
      fire('pointermove', x + 90, y + 26, 1);
      fire('pointerup', x + 120, y + 30, 0);
    },
    { x: pageBox.x + 80, y: pageBox.y + 240 },
  );

  assert.equal(
    await pdfPage.locator('canvas.ink').count(),
    0,
    'Legacy blurry raster ink canvas must not be used',
  );
  const immediateInkStrokes = await pdfPage
    .locator('.ink-layer g[data-highlight] path.ink-stroke')
    .count();
  assert.equal(
    immediateInkStrokes,
    1,
    'Pen stroke must stay immediately visible as crisp SVG after Pencil lift before host echo',
  );
  const penPath = await pdfPage
    .locator('.ink-layer g[data-highlight] path.ink-stroke')
    .first()
    .getAttribute('d');
  assert.ok(
    penPath?.startsWith('M ') && penPath.length > 10,
    'SVG pen stroke path should be populated',
  );

  deferHostEcho = false;
  await pushSourceToWebView();
  assert.equal(
    await pdfPage
      .locator('.ink-layer g[data-highlight] path.ink-stroke')
      .count(),
    1,
    'Pen stroke should persist cleanly after host echo',
  );

  // 2e. Verify Eraser scrubs away the pen stroke immediately.
  await pdfPage.locator('[aria-label="Stroke eraser"]').click();
  await pdfPage.evaluate(
    ({ x, y }) => {
      const surface = document.querySelector('.surface');
      if (!surface) throw new Error('Missing surface');
      const fire = (
        type: string,
        clientX: number,
        clientY: number,
        buttons: number,
      ) =>
        surface.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 33,
            pointerType: 'pen',
            isPrimary: true,
            button: 0,
            buttons,
            clientX,
            clientY,
          }),
        );
      fire('pointerdown', x, y, 1);
      fire('pointermove', x + 50, y + 20, 1);
      fire('pointerup', x + 50, y + 20, 0);
    },
    { x: pageBox.x + 80, y: pageBox.y + 240 },
  );
  assert.equal(
    await pdfPage
      .locator('.ink-layer g[data-highlight] path.ink-stroke')
      .count(),
    0,
    'Eraser should immediately remove the pen stroke',
  );

  // 2f. Verify Undo restores the erased pen stroke immediately.
  await pdfPage.locator('[aria-label="Undo"]').click();
  assert.equal(
    await pdfPage
      .locator('.ink-layer g[data-highlight] path.ink-stroke')
      .count(),
    1,
    'Undo should restore the erased pen stroke',
  );

  // 2g. Verify high-DPR rendering at 100% AND crisp high-DPR detail tile at deep zoom (300%)
  //     with zero canvas blanking during zoom.
  await pdfPage.waitForFunction(() => {
    const c = document.querySelector(
      '.paper-canvas',
    ) as HTMLCanvasElement | null;
    return Boolean(c && c.width > 1000);
  });
  const baseCanvas100 = await pdfPage.evaluate(() => {
    const c = document.querySelector('.paper-canvas') as HTMLCanvasElement;
    return {
      width: c.width,
      height: c.height,
      cssWidth: c.getBoundingClientRect().width,
    };
  });
  assert.ok(
    baseCanvas100.width >= baseCanvas100.cssWidth * 1.9,
    `Expected full 2x Retina backing store at 100% zoom, got ${baseCanvas100.width}px for ${baseCanvas100.cssWidth}px CSS`,
  );

  // Zoom in to 300% (1 -> 1.25 -> 1.5 -> 2 -> 2.5 -> 3)
  for (let i = 0; i < 5; i++) {
    await pdfPage.locator('[aria-label="Zoom in"]').click();
  }
  const zoomText = await pdfPage.locator('.zoom-readout').textContent();
  assert.equal(zoomText?.trim(), '300%');

  // Canvas must NOT have been blanked to 0x0 on zoom.
  const midZoomWidth = await pdfPage.evaluate(() => {
    const c = document.querySelector('.paper-canvas') as HTMLCanvasElement;
    return c.width;
  });
  assert.ok(
    midZoomWidth > 0,
    'Double-buffered paper canvas must stay painted while zooming',
  );

  // Wait for settled high-DPR viewport detail tile at 300% zoom.
  await pdfPage.waitForFunction(
    () => {
      const tile = document.querySelector(
        '.tile-canvas',
      ) as HTMLCanvasElement | null;
      return Boolean(
        tile && getComputedStyle(tile).display === 'block' && tile.width > 1000,
      );
    },
    { timeout: 5000 },
  );

  // 2h. Verify two-finger pinch zoom settles without post-zoom snap/re-centering jumps
  //     and swallows trailing single-finger lift movement until all touches end.
  await pdfPage.locator('.zoom-readout').click();
  assert.equal(
    (await pdfPage.locator('.zoom-readout').textContent())?.trim(),
    '100%',
  );

  const pinchChecks = await pdfPage.evaluate(() => {
    const el = document.querySelector('.pages') as HTMLDivElement;
    const runPinch = (
      setup: { scrollLeft?: number; scrollTop?: number },
      p1Start: [number, number],
      p2Start: [number, number],
      p1End: [number, number],
      p2End: [number, number],
    ) => {
      if (setup.scrollLeft != null) el.scrollLeft = setup.scrollLeft;
      if (setup.scrollTop != null) el.scrollTop = setup.scrollTop;
      const rect = el.getBoundingClientRect();
      const mk = (id: number, x: number, y: number) =>
        new Touch({
          identifier: id,
          target: el,
          clientX: rect.left + x,
          clientY: rect.top + y,
        });
      const fire = (type: string, list: Touch[]) => {
        const ev = new TouchEvent(type, {
          bubbles: true,
          cancelable: true,
          touches: list,
          targetTouches: list,
          changedTouches: list,
        });
        el.dispatchEvent(ev);
        return ev.defaultPrevented;
      };
      fire('touchstart', [
        mk(1, p1Start[0], p1Start[1]),
        mk(2, p2Start[0], p2Start[1]),
      ]);
      fire('touchmove', [mk(1, p1End[0], p1End[1]), mk(2, p2End[0], p2End[1])]);
      const paper = document.querySelector('.paper[data-page="1"]');
      if (!paper) throw new Error('Missing page 1 element');
      const before = paper.getBoundingClientRect();
      const endPrevented = fire('touchend', [mk(1, p1End[0], p1End[1])]);
      const after = paper.getBoundingClientRect();
      const trailPrevented = fire('touchmove', [
        mk(1, p1End[0] + 35, p1End[1] + 35),
      ]);
      fire('touchend', []);
      return {
        dx: Math.abs(after.left - before.left),
        dy: Math.abs(after.top - before.top),
        endPrevented,
        trailPrevented,
      };
    };

    return [
      runPinch(
        { scrollLeft: 0, scrollTop: 0 },
        [120, 180],
        [220, 180],
        [120, 180],
        [320, 180],
      ),
      runPinch(
        { scrollLeft: 500, scrollTop: 180 },
        [220, 360],
        [620, 360],
        [320, 360],
        [520, 360],
      ),
      runPinch(
        { scrollLeft: 0, scrollTop: 0 },
        [100, 260],
        [300, 260],
        [140, 260],
        [260, 260],
      ),
      runPinch(
        { scrollLeft: 0, scrollTop: 0 },
        [50, 260],
        [150, 260],
        [50, 260],
        [350, 260],
      ),
    ];
  });

  for (const [idx, result] of pinchChecks.entries()) {
    assert.ok(
      result.dx <= 1.5 && result.dy <= 1.5,
      `Pinch scenario ${idx + 1} jumped by (${result.dx.toFixed(1)}, ${result.dy.toFixed(1)})px on release`,
    );
    assert.equal(
      result.endPrevented,
      true,
      `Pinch scenario ${idx + 1} should prevent default on partial finger lift`,
    );
    assert.equal(
      result.trailPrevented,
      true,
      `Pinch scenario ${idx + 1} should swallow trailing single-finger drag after pinch`,
    );
  }

  assert.equal(
    ensureCount,
    1,
    `PDF document must not reload on set-source / highlight updates (ensure called ${ensureCount} times)`,
  );

  assert.deepEqual(
    pdfErrors,
    [],
    `Unexpected page errors in PDF WebView: ${pdfErrors.join('; ')}`,
  );

  await pdfContext.close();

  // 3. Receive the Nosco index after opening a PDF, without reloading it.
  const refPdfBytes = samplePdfWithReferences();
  const refContext = await browser.newContext({
    viewport: { width: 820, height: 760 },
    deviceScaleFactor: 2,
  });
  const refPage = await refContext.newPage();
  const refErrors: string[] = [];
  refPage.on('pageerror', (err) => refErrors.push(err.message));

  const refHostEvents: Record<string, unknown>[] = [];
  const refSource: SourceItem = {
    id: 'src-ref-test',
    title: 'Paper with References',
    type: 'article',
    citekey: 'reftest2026',
    authors: [],
    tags: [],
    collectionIds: [],
    highlights: [],
    attachments: [
      {
        kind: 'pdf',
        path: 'sources/ref-test.pdf',
        name: 'ref-test.pdf',
        sha256: 'c'.repeat(64),
      },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  const paragraph =
    'Introduction and related work [1] see Figure 1. Additional evidence [1, 2] and Smith (2021) confirm this.';
  const callout = (marker: string, ...ids: string[]) => ({
    kind: marker === 'Figure 1' ? ('Figure' as const) : ('Bibr' as const),
    text: marker,
    start: paragraph.indexOf(marker),
    end: paragraph.indexOf(marker) + marker.length,
    target_ids: ids,
    target_groups: ids.map((id) => [id]),
    target_match: ids.length > 1 ? ('multiple' as const) : ('single' as const),
  });
  const index = pdfIndex(refSource.attachments[0].sha256, 2, {
    body: [
      {
        elements: [
          {
            Paragraph: {
              text: paragraph,
              bboxes: [{ page: 1, x: 50, y: 40, width: 500, height: 110 }],
              callouts: [
                callout('[1]', 'a'),
                callout('Figure 1', 'fig'),
                callout('[1, 2]', 'a', 'b'),
                callout('Smith (2021)', 'b'),
              ],
            },
          },
        ],
      },
    ],
    references: [
      {
        schema_version: 2,
        id: 'a',
        title: 'Attention is all you need',
        arxiv_id: '1706.03762',
        bboxes: [{ page: 2, x: 60, y: 300, width: 440, height: 32 }],
      },
      {
        schema_version: 2,
        id: 'b',
        title: 'Embodied reading workflows',
        doi: '10.1145/3411764.3445001',
      },
    ],
    figures: [
      {
        id: 'fig',
        caption: 'Architecture overview',
        bboxes: [{ page: 2, x: 60, y: 112, width: 220, height: 80 }],
      },
    ],
  });
  const indexBytes = gzipSync(JSON.stringify(index));
  const indexBlob = 'd'.repeat(64);

  await refPage.exposeFunction('hostPost', (raw: string) => {
    const msg = JSON.parse(raw) as Record<string, unknown>;
    refHostEvents.push(msg);
    if (msg.type === 'rpc' && typeof msg.id === 'number') {
      const id = msg.id;
      const args = Array.isArray(msg.args) ? msg.args : [];
      const bytes = args[2] === 'nosco' ? indexBytes : refPdfBytes;
      let result: unknown;
      if (msg.method === 'ensure') {
        result = bytes.length;
      } else if (msg.method === 'chunk') {
        const offset = Number(args[1]);
        const length = Number(args[3] ?? 256 * 1024);
        result = bytes.subarray(offset, offset + length).toString('base64');
      } else if (msg.method === 'matchReferences') {
        const candidates = Array.isArray(args[0])
          ? (args[0] as Array<{ arxiv_id?: string; doi?: string }>)
          : [];
        result = candidates.map((c) =>
          c.arxiv_id === '1706.03762'
            ? {
                sourceId: 'ws-vaswani',
                title: 'Attention is all you need',
                hasPdf: true,
                attachmentLabel: 'PDF',
              }
            : null,
        );
      }
      void refPage.evaluate(
        (payload) => {
          (
            window as unknown as { __ziegelReceive(m: unknown): void }
          ).__ziegelReceive(payload);
        },
        { type: 'rpc-result', id, result },
      );
    }
  });

  await refPage.addInitScript(() => {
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

  await refPage.goto('about:blank');
  await refPage.setContent(pdfHtml);
  await refPage.evaluate(
    (payload) => {
      (
        window as unknown as { __ziegelReceive(msg: unknown): void }
      ).__ziegelReceive(payload);
    },
    {
      type: 'init',
      workspaceId: 'ws-1',
      writable: true,
      source: refSource,
      attachment: refSource.attachments[0],
    },
  );

  await refPage.locator('.textLayer span').first().waitFor({ timeout: 5000 });

  const tapPageNormalized = async (
    nx: number,
    ny: number,
    pointerType = 'touch',
  ) => {
    await refPage.evaluate(
      ({ xFrac, yFrac, pType }) => {
        const surface = document.querySelector<HTMLElement>(
          '.paper[data-page="1"] .surface',
        );
        if (!surface) throw new Error('Missing page 1 surface');
        const box = surface.getBoundingClientRect();
        const clientX = box.left + box.width * xFrac;
        const clientY = box.top + box.height * yFrac;
        const fire = (type: string, buttons: number) =>
          surface.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              cancelable: true,
              pointerId: 41,
              pointerType: pType,
              isPrimary: true,
              button: 0,
              buttons,
              clientX,
              clientY,
            }),
          );
        fire('pointerdown', 1);
        fire('pointerup', 0);
      },
      { xFrac: nx, yFrac: ny, pType: pointerType },
    );
  };

  const markerHit = async (label: string) =>
    refPage.evaluate((marker) => {
      const spans = Array.from(
        document.querySelectorAll<HTMLElement>(
          '.paper[data-page="1"] .textLayer span',
        ),
      );
      const targetSpan = spans.find((s) => s.textContent?.includes(marker));
      const node = targetSpan?.firstChild;
      if (!targetSpan || !(node instanceof Text)) return null;
      const idx = node.data.indexOf(marker);
      const range = document.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + marker.length);
      const rect = range.getBoundingClientRect();
      const surface = document
        .querySelector<HTMLElement>('.paper[data-page="1"] .surface')
        ?.getBoundingClientRect();
      if (!surface) return null;
      return {
        nx: (rect.left + rect.width / 2 - surface.left) / surface.width,
        ny: (rect.top + rect.height / 2 - surface.top) / surface.height,
      };
    }, label);

  const citeHit = await markerHit('[1]');
  assert.ok(citeHit);
  await tapPageNormalized(citeHit.nx, citeHit.ny);
  assert.equal(await refPage.locator('.ref-popup').count(), 0);
  const setIndex = (indexBlob?: string) =>
    refPage.evaluate(
      (payload) => {
        (
          window as unknown as { __ziegelReceive(msg: unknown): void }
        ).__ziegelReceive(payload);
      },
      { type: 'set-source', source: refSource, indexBlob },
    );
  await setIndex(indexBlob);
  await refPage.waitForFunction(
    () => document.querySelector('.surface[data-callouts="4"]'),
    undefined,
    { timeout: 3000 },
  );
  assert.equal(refHostEvents.filter((e) => e.method === 'ensure').length, 2);
  await tapPageNormalized(citeHit.nx, citeHit.ny);
  await refPage.locator('.ref-popup').waitFor({ timeout: 3000 });
  const citeText = await refPage.locator('.ref-popup').textContent();
  assert.ok(
    citeText?.includes('Attention is all you need'),
    `Expected citation popup to show title, got: "${citeText}"`,
  );
  assert.ok(
    (await refPage.locator('.ref-active-rect').count()) >= 1,
    'Tapped reference should show active highlight underline while popup is open',
  );

  // Workspace match button (`Open PDF`) and external `arXiv` button should appear and emit host events.
  await refPage.locator('.ref-popup .ref-open-btn').waitFor({ timeout: 2000 });
  await refPage
    .locator('.ref-popup .ref-link-btn', { hasText: 'arXiv' })
    .click();
  assert.ok(
    refHostEvents.some(
      (e) =>
        e.type === 'open-external' &&
        e.url === 'https://arxiv.org/abs/1706.03762',
    ),
    'Tapping arXiv should ask host to open external URL',
  );

  await refPage.locator('.ref-popup .ref-open-btn').click();
  assert.ok(
    refHostEvents.some(
      (e) => e.type === 'open-source' && e.sourceId === 'ws-vaswani',
    ),
    'Tapping Open PDF should ask host to open matched workspace source',
  );
  assert.equal(
    await refPage.locator('.ref-popup').count(),
    0,
    'Opening matched source should close the reference popup',
  );

  const figureHit = await markerHit('Figure 1');
  assert.ok(figureHit);
  await tapPageNormalized(figureHit.nx, figureHit.ny);
  await refPage.locator('.ref-popup .ref-crop-img').waitFor({ timeout: 4000 });
  const cropSrc = await refPage
    .locator('.ref-popup .ref-crop-img')
    .getAttribute('src');
  assert.ok(
    cropSrc?.startsWith('data:image/png;base64,'),
    'Figure popup should render a PNG preview crop from target page',
  );

  // Jump to p. 2 from popup, verify scroll moves and Jump Back returns to page 1.
  const scrollBeforeJump = await refPage.evaluate(
    () => (document.querySelector('.pages') as HTMLElement).scrollTop,
  );
  await refPage
    .locator('.ref-popup .ref-link-btn', { hasText: 'Jump to p. 2' })
    .click();
  assert.equal(await refPage.locator('.ref-popup').count(), 0);
  const scrollAfterJump = await refPage.evaluate(
    () => (document.querySelector('.pages') as HTMLElement).scrollTop,
  );
  assert.ok(
    scrollAfterJump > scrollBeforeJump + 200,
    `Jumping to p. 2 should scroll down (before=${scrollBeforeJump}, after=${scrollAfterJump})`,
  );
  await refPage
    .locator('[aria-label="Jump back to p. 1"]')
    .waitFor({ timeout: 2000 });
  await refPage.locator('[aria-label="Jump back to p. 1"]').click();
  const scrollAfterBack = await refPage.evaluate(
    () => (document.querySelector('.pages') as HTMLElement).scrollTop,
  );
  assert.ok(
    Math.abs(scrollAfterBack - scrollBeforeJump) <= 2,
    `Jump back should restore original scroll position (expected ${scrollBeforeJump}, got ${scrollAfterBack})`,
  );

  // A single callout can resolve to several bibliography entries.
  const compoundHit = await markerHit('[1, 2]');
  assert.ok(compoundHit, 'Should find [1, 2] span in text layer');
  await tapPageNormalized(compoundHit.nx, compoundHit.ny, 'touch');
  await refPage.locator('.ref-popup').waitFor({ timeout: 3000 });
  assert.equal(
    await refPage.locator('.ref-popup .ref-card').count(),
    2,
    'Compound citation [1, 2] should show two reference cards in popup',
  );
  const compoundText = await refPage.locator('.ref-popup').textContent();
  assert.ok(
    compoundText?.includes('Attention is all you need') &&
      compoundText?.includes('Embodied reading workflows'),
    `Expected both references in compound popup, got: "${compoundText}"`,
  );

  // Tapping the same citation again toggles the popup closed.
  await tapPageNormalized(compoundHit.nx, compoundHit.ny, 'touch');
  assert.equal(
    await refPage.locator('.ref-popup').count(),
    0,
    'Re-tapping the same reference should toggle the popup closed',
  );

  // 3c-2. Stationary Apple Pencil tap in default text-highlight mode on narrative
  //       author-year citation `Smith (2021)` opens reference popup with DOI link.
  const authorYearHit = await markerHit('Smith (2021)');
  assert.ok(authorYearHit, 'Should find Smith (2021) span in text layer');
  await tapPageNormalized(authorYearHit.nx, authorYearHit.ny, 'pen');
  await refPage.locator('.ref-popup').waitFor({ timeout: 3000 });
  const smithText = await refPage.locator('.ref-popup').textContent();
  assert.ok(
    smithText?.includes('Embodied reading workflows'),
    `Expected author-year popup to show Smith (2021) title, got: "${smithText}"`,
  );
  await refPage.locator('.ref-popup .ref-link-btn', { hasText: 'DOI' }).click();
  assert.ok(
    refHostEvents.some(
      (e) =>
        e.type === 'open-external' &&
        e.url === 'https://doi.org/10.1145/3411764.3445001',
    ),
    'Tapping DOI should ask host to open DOI URL externally',
  );
  await refPage.locator('.ref-popup .ref-close').click();
  assert.equal(await refPage.locator('.ref-popup').count(), 0);

  // 3d. Finger tap still opens reference popup when Apple Pencil is in Pen mode (finger draw off).
  await refPage.locator('[aria-label="Pen"]').click();
  await tapPageNormalized(compoundHit.nx, compoundHit.ny, 'touch');
  await refPage.locator('.ref-popup').waitFor({ timeout: 2000 });
  await tapPageNormalized(0.9, 0.3);
  assert.equal(await refPage.locator('.ref-popup').count(), 0);
  await tapPageNormalized(compoundHit.nx, compoundHit.ny);
  await refPage.locator('.ref-popup').waitFor({ timeout: 2000 });
  await refPage.keyboard.press('Escape');
  assert.equal(
    await refPage.locator('.ref-popup').count(),
    0,
    'Escape should close the reference popup',
  );

  await setIndex();
  await refPage
    .locator('.surface[data-callouts]')
    .waitFor({ state: 'detached', timeout: 3000 });
  await tapPageNormalized(compoundHit.nx, compoundHit.ny);
  assert.equal(await refPage.locator('.ref-popup').count(), 0);

  assert.deepEqual(
    refErrors,
    [],
    `Unexpected page errors in Reference PDF WebView: ${refErrors.join('; ')}`,
  );

  await refContext.close();
} finally {
  await browser.close();
}
