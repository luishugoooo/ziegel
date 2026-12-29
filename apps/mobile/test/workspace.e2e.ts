import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { SourceHighlight, SourceItem } from '@ziegel/shared';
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
} finally {
  await browser.close();
}
