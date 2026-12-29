import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import type { CanvasMountConfig, RequestMessage, Row } from '../src/api';

// A valid two-page PDF with selectable text and no external assets.
function paper() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
  ];
  for (const n of [5, 6])
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents ${n} 0 R >>`,
    );
  for (const line of ['Study design', 'Conclusions']) {
    const stream = `BT /F1 24 Tf 60 700 Td (${line}) Tj ET`;
    objects.push(
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  // A large unused comment forces separated header and trailer reads.
  let pdf = `%PDF-1.4\n%${'x'.repeat(2 * 1024 * 1024)}\n`;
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
const page = await browser.newPage({
  viewport: { width: 1180, height: 820 },
  hasTouch: true,
  deviceScaleFactor: 2,
});
const errors: string[] = [];
let interruptedWorker: string | undefined;
page.on('pageerror', (e) => {
  // Chromium reports PDF.js cancelling its unfinished cross-reference read
  // as a worker rejection. Only expect it on the deliberately interrupted read.
  if (
    interruptedWorker &&
    e.message === 'Worker was terminated' &&
    e.stack?.includes(interruptedWorker)
  ) {
    interruptedWorker = undefined;
    return;
  }
  errors.push(e.message);
  console.error(e.stack);
});
page.on('console', (m) => {
  if (m.text().includes('Setting up fake worker')) errors.push(m.text());
  if (m.type() === 'error') console.error(m.text().slice(0, 200));
});
page.setDefaultTimeout(5000);
const storage = new Map<string, Map<string, string>>();
const bytes = paper();
const ranges: number[] = [];
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const external: string[] = [];
let full = false;
let canvasSupported = true;
let mountedCanvas: CanvasMountConfig | undefined;
let interruptRange = true;
await page.exposeFunction('nativeMessage', (message: string) => {
  const { method, args } = JSON.parse(message) as RequestMessage;
  const [scope, key] = args as string[];
  const rows = storage.get(scope) ?? new Map<string, string>();
  storage.set(scope, rows);
  switch (method) {
    case 'canvasSupported':
      return canvasSupported;
    case 'canvasMount':
      mountedCanvas = args[0] as CanvasMountConfig;
      return;
    case 'canvasUpdate':
      return;
    case 'canvasFinish':
      assert.equal(args[0], mountedCanvas?.sessionId);
      mountedCanvas = undefined;
      // Final Pencil event still in transit when the user closed the pane.
      return [
        {
          revision: 1,
          opsJson: JSON.stringify([
            {
              kind: 'add-stroke',
              stroke: {
                id: 'dot',
                z: 0,
                ink: 'pen',
                color: '#261f1aff',
                seed: 1,
                createdMs: 1,
                transform: [1, 0, 0, 1, 0, 0],
                curve: 'uniform-cubic-v1',
                points: [[500, 60000, 0, 32, 32, 1, 0.5, 0, 1, 1]],
              },
            },
          ]),
        },
      ];
    case 'session':
      return null;
    case 'rows':
      return [...rows];
    case 'read':
      return rows.get(key) ?? null;
    case 'write':
      if (full && scope.endsWith('/docs')) throw new Error('Storage full');
      for (const [k, v] of args[1] as Row[])
        if (v === null) rows.delete(k);
        else rows.set(k, v);
      return null;
    case 'openExternal':
      external.push(scope);
      return null;
    case 'pick':
      if (scope === 'png')
        return { name: 'Figure.png', hash: 'b'.repeat(64), size: png.length };
      return { name: 'Research.pdf', hash: 'a'.repeat(64), size: bytes.length };
    case 'ensure':
      return key === 'b'.repeat(64) ? png.length : bytes.length;
    case 'chunk': {
      if (scope === 'b'.repeat(64)) return png.toString('base64');
      const offset = Number(key);
      const length = Number(args[3]);
      if (interruptRange && offset > 0) {
        interruptRange = false;
        interruptedWorker = page.workers()[0]?.url();
        throw new Error('Range interrupted');
      }
      ranges.push(length);
      return bytes.subarray(offset, offset + length).toString('base64');
    }
    default:
      throw new Error(method);
  }
});
await page.addInitScript(() => {
  window.ReactNativeWebView = {
    async postMessage(message: string) {
      const { id } = JSON.parse(message);
      try {
        const value = await Reflect.get(window, 'nativeMessage')(message);
        window.ziegelReply({ id, value });
      } catch (error) {
        window.ziegelReply({ id, error: String(error) });
      }
    },
  };
});
const button = (name: string) =>
  page.getByRole('button', { name, exact: true });
try {
  const html = await Bun.file('dist/workspace.html').text();
  async function launch() {
    await page.goto('about:blank');
    await page.setContent(html);
  }
  await launch();
  await button('New workspace').click();
  await page.getByLabel('Name').fill('Literature');
  await button('Create').click();
  await button('Import PDF').click();
  const retryPdf = page.getByRole('button', {
    name: /Range interrupted.*Retry/,
  });
  await retryPdf.waitFor();
  ranges.length = 0;
  const interrupted = page.workers()[0];
  if (interrupted) await interrupted.waitForEvent('close', { timeout: 5000 });
  interruptedWorker = undefined;
  await retryPdf.click();
  const text = page
    .locator('.textLayer span')
    .filter({ hasText: 'Study design' })
    .first();
  await text.waitFor();
  assert.equal(page.workers().length, 1);
  assert.equal(await page.locator('.error').count(), 0);
  assert.ok(
    ranges.length >= 2 && ranges.every((n) => n > 0 && n <= 256 * 1024),
  );
  assert.ok(ranges.reduce((a, b) => a + b, 0) < bytes.length);
  assert.equal(await page.locator('.surface canvas.ink').count(), 0);
  await text.evaluate((el) => window.getSelection()?.selectAllChildren(el));
  await button('Highlight').click();
  await page.locator('.surface canvas.ink').first().waitFor();
  // The ink overlay uses fewer pixels than the page on high-DPI screens.
  // Its highlight must still land over the selected text.
  assert.ok(
    await text.evaluate((el) => {
      const ink = el
        .closest('.surface')
        ?.querySelector<HTMLCanvasElement>('canvas.ink');
      if (!ink) return false;
      const rect = el.getBoundingClientRect();
      const box = ink.getBoundingClientRect();
      const x =
        ((rect.left + rect.width / 2 - box.left) * ink.width) / box.width;
      const y =
        ((rect.top + rect.height / 2 - box.top) * ink.height) / box.height;
      return !!ink.getContext('2d')?.getImageData(x, y, 1, 1).data[3];
    }),
  );
  await button('Create note from source').click();
  await button('Create').click();
  const card = page.locator('.note-highlight-card');
  await card.getByText('Study design').waitFor();
  const comment = page.getByLabel('Highlight comment');
  await comment.fill('Replicate this.');
  await comment.blur();
  await page.getByLabel('Highlight options').tap();
  await button('Change color to sage').tap();
  await button('Markdown source').tap();
  const markdown = page.getByLabel('Markdown', { exact: true });
  assert.match((await markdown.textContent()) ?? '', /!\[\[hl:/);
  assert.equal(await page.locator('.cm-selectionLayer').count(), 0);
  await markdown.focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('## Methods\n\nData');
  await page.keyboard.press('Shift+Home');
  await button('Bold').tap();
  assert.match((await markdown.textContent()) ?? '', /\*\*Data\*\*/);
  await button('Undo note edit').tap();
  assert.doesNotMatch((await markdown.textContent()) ?? '', /\*\*Data\*\*/);
  await button('Redo note edit').tap();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText(
    '\n\n|A|B|\n|---|---|\n|a|b|\n\n$x^2$\n\n[Read](https://example.org/)\n\n',
  );
  await button('Live preview').tap();
  const methods = page.locator('.note-h2').filter({ hasText: 'Methods' });
  await methods.waitFor();
  await page.locator('.note-strong').filter({ hasText: 'Data' }).waitFor();
  await page.locator('.note-table-widget[data-readonly=false]').waitFor();
  await page.locator('.note-table-widget td').first().tap();
  const cell = page.locator('.note-table-cell-input');
  await cell.press('Control+a');
  await page.keyboard.type('result');
  await button('Bold').tap();
  await cell.blur();
  await page.locator('td strong').filter({ hasText: 'result' }).waitFor();
  await page.locator('.note-table-widget td').last().tap();
  await cell.press('Control+a');
  await page.keyboard.type('SeeReference');
  await cell.press('Home');
  for (let i = 0; i < 3; i++) await cell.press('ArrowRight');
  await button('Cite').tap();
  await page.locator('.cm-tooltip-autocomplete li').first().tap();
  await cell.blur();
  await page.locator('td [data-source]').waitFor();
  const citationCell = await page
    .locator('.note-table-widget td')
    .last()
    .textContent();
  assert.match(citationCell ?? '', /^See .+ Reference$/);
  await page.locator('.note-math-widget .katex').waitFor();
  await page.getByText('Read', { exact: true }).tap();
  assert.deepEqual(external, ['https://example.org/']);
  await markdown.focus();
  await page.keyboard.press('Control+End');
  await button('Insert PNG').tap();
  const image = page.getByAltText('Figure');
  await image.waitFor();
  await image.evaluate((el) => (el as HTMLImageElement).decode());
  await button('Close note').click();
  await button('Pen').click();
  await page
    .getByRole('button', { name: 'Pen', exact: true, pressed: true })
    .waitFor();
  const doubleTap = () =>
    page.evaluate(() =>
      window.dispatchEvent(
        new CustomEvent('ziegel-pencil', { detail: 'eraser' }),
      ),
    );
  await doubleTap();
  await page
    .getByRole('button', { name: 'Stroke eraser', exact: true, pressed: true })
    .waitFor();
  await doubleTap();
  await page
    .getByRole('button', { name: 'Pen', exact: true, pressed: true })
    .waitFor();
  const box = await page.locator('.surface').first().boundingBox();
  assert(box);
  await page.mouse.move(box.x + 80, box.y + 240);
  await page.mouse.down();
  // Pointerdown precedes the draft canvas binding. The dot must already be visible.
  assert(
    await page
      .locator('.surface')
      .first()
      .evaluate((surface) => {
        const draft = surface.querySelector<HTMLCanvasElement>(
          'canvas.ink:last-of-type',
        );
        if (!draft) return false;
        const rect = draft.getBoundingClientRect();
        return !!draft
          .getContext('2d')
          ?.getImageData(
            (80 * draft.width) / rect.width,
            (240 * draft.height) / rect.height,
            1,
            1,
          ).data[3];
      }),
  );
  await page.mouse.move(box.x + 200, box.y + 300, { steps: 10 });
  await page.mouse.up();
  await button('Undo').click();
  await button('Redo').click();
  await button('Find in PDF').click();
  await page.getByLabel('Search PDF').fill('Conclusions');
  await button('2 / 2').waitFor();
  await button('Close search').click();
  await button('Back to library').click();
  await page.getByText('On this device').waitFor();
  await launch();
  await button('Literature').click();
  await button('Research').click();
  await button('Outline and annotations').click();
  await page.getByText('p. 1 · Ink').waitFor();
  await page.getByText('p. 1 · Replicate this.').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await button('Show in Research').click();
  await methods.waitFor();
  await image.waitFor();
  assert.equal(await comment.inputValue(), 'Replicate this.');
  await card.locator('.page-link').tap();
  assert.equal(await page.locator('.note').count(), 0);
  await button('Back to library').click();
  await button('Notes').click();
  await button('New note').click();
  await page.getByLabel('Name').fill('Synthesis');
  await button('Create').click();
  await markdown.focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('Read ');
  await button('Cite').tap();
  const firstResult = page.locator('.note-results button').first();
  await page
    .getByRole('button', { name: /In-text citation for Research/ })
    .waitFor();
  await firstResult.tap();
  await button('Markdown source').tap();
  assert.match((await markdown.textContent()) ?? '', /Read \[@paper/);
  await button('Live preview').tap();
  await page.locator('.note-citation').tap();
  await text.waitFor();
  await button('Outline and annotations').click();
  await page.getByText('p. 1 · Replicate this.').click();
  await page
    .getByLabel('Destination note')
    .selectOption({ label: 'Synthesis' });
  await button('Add to note').click();
  await page.locator('.note-h1').filter({ hasText: 'Synthesis' }).waitFor();
  await card.getByText('Study design').waitFor();
  await markdown.focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('@paper');
  await firstResult.tap();
  assert.equal(await page.locator('.note-citation').count(), 2);
  await button('Insert highlight').tap();
  await firstResult.tap();
  assert.equal(await card.count(), 2);
  await button('Link note').tap();
  await page.getByRole('searchbox', { name: 'Link note' }).fill('Research');
  await firstResult.tap();
  await page.locator('.wiki-link').tap();
  await methods.waitFor();
  // Storage failure fences the existing view. Retrying preserves its document and history.
  full = true;
  await markdown.focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('Pending edit');
  const retry = page.getByText(/Changes unsaved/);
  await retry.waitFor();
  await page.locator('.cm-content[contenteditable=false]').waitFor();
  assert.equal(await comment.isEditable(), false);
  assert.equal(await button('Bold').count(), 0);
  full = false;
  await retry.tap();
  await page.locator('.cm-content[contenteditable=true]').waitFor();
  assert.match((await markdown.textContent()) ?? '', /Pending edit/);
  await button('Undo note edit').tap();
  assert.doesNotMatch((await markdown.textContent()) ?? '', /Pending edit/);
  // The reader can append to the currently mounted editor. This change
  // should not echo back to Loro or become an undoable editor action.
  await page.setViewportSize({ width: 1180, height: 820 });
  await button('Outline and annotations').tap();
  await page.getByText('p. 1 · Replicate this.').tap();
  await page.getByLabel('Destination note').selectOption({ label: 'Research' });
  await button('Add to note').tap();
  await card.nth(1).waitFor();
  assert.equal(await card.count(), 2);
  assert.equal(await button('Undo note edit').isDisabled(), true);
  await card.first().getByLabel('Highlight options').tap();
  await button('Delete highlight everywhere').tap();
  await button('Delete annotation').tap();
  await page.getByText('Highlight unavailable').nth(1).waitFor();
  await button('Back to library').click();
  await button('Notes').click();
  await button('New canvas').click();
  await page.getByLabel('Name').fill('Long lecture');
  await button('Create').click();
  await button('Paper: Dots').waitFor();
  await page.waitForFunction(
    () => document.querySelector('.canvas-stage')?.clientWidth,
  );
  assert.ok(mountedCanvas);
  // A stale event from an earlier session must not consume a revision.
  // Simulate out-of-order delivery of the transform before the final add.
  await page.evaluate(({ docId, sessionId }) => {
    for (const [session, revision] of [
      ['old-session', 1],
      [sessionId, 2],
    ] as const) {
      window.dispatchEvent(
        new CustomEvent('ziegel-canvas', {
          detail: {
            type: 'local-ops',
            docId,
            sessionId: session,
            revision,
            opsJson: JSON.stringify([
              {
                kind: 'transform-stroke',
                id: 'dot',
                transform: [1, 0, 0, 1, 100, 0],
              },
            ]),
          },
        }),
      );
    }
  }, mountedCanvas);
  await button('Close canvas').click();
  await button('Workspaces').click();
  await button('Literature').waitFor();
  canvasSupported = false;
  await button('Literature').click();
  await button('Notes').click();
  assert.equal(await button('New canvas').count(), 0);
  await button('Long lecture').click();
  await page.getByText('Read only', { exact: true }).waitFor();
  assert.equal(await button('Paper: Dots').count(), 0);
  const scroll = page.locator('.canvas-fallback-scroll');
  await scroll.waitFor();
  await scroll.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await page.waitForFunction(() => {
    const ink = document.querySelector<HTMLCanvasElement>(
      '.canvas-fallback-sheet canvas:last-child',
    );
    if (!ink || ink.offsetTop === 0 || ink.height > innerHeight * 4)
      return false;
    const rect = ink.getBoundingClientRect();
    const scale = rect.width / 1024;
    return !!ink
      .getContext('2d')
      ?.getImageData(
        600 * scale * devicePixelRatio,
        (60000 * scale - ink.offsetTop) * devicePixelRatio,
        1,
        1,
      ).data[3];
  });
  assert.deepEqual(errors, []);
  console.log('Tablet and phone workspace passed.');
} catch (e) {
  console.error((await page.locator('body').textContent())?.slice(0, 500));
  throw e;
} finally {
  await browser.close();
}
