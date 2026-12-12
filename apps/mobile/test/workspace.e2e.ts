import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import type { RequestMessage, Row } from '../src/api';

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
const page = await browser.newPage({
  viewport: { width: 1180, height: 820 },
  hasTouch: true,
});
const errors: string[] = [];
page.on('pageerror', (e) => {
  errors.push(e.message);
  console.error(e.message);
});
page.on('console', (m) => {
  if (m.type() === 'error') console.error(m.text().slice(0, 200));
});
page.setDefaultTimeout(5000);
const storage = new Map<string, Map<string, string>>();
const bytes = paper();
await page.exposeFunction('nativeMessage', (message: string) => {
  const { method, args } = JSON.parse(message) as RequestMessage;
  const [scope, key] = args as string[];
  const rows = storage.get(scope) ?? new Map<string, string>();
  storage.set(scope, rows);
  switch (method) {
    case 'session':
      return null;
    case 'rows':
      return [...rows];
    case 'read':
      return rows.get(key) ?? null;
    case 'write':
      for (const [k, v] of args[1] as Row[])
        if (v === null) rows.delete(k);
        else rows.set(k, v);
      return null;
    case 'pick':
      return { name: 'Research.pdf', hash: 'a'.repeat(64), size: bytes.length };
    case 'ensure':
      return bytes.length;
    case 'chunk':
      return bytes.toString('base64');
    default:
      throw new Error(method);
  }
});
await page.addInitScript(() => {
  window.ReactNativeWebView = {
    async postMessage(message: string) {
      const value = await Reflect.get(window, 'nativeMessage')(message);
      window.ziegelReply({ id: JSON.parse(message).id, value });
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
  await button('New project').click();
  await page.getByLabel('Name').fill('Literature');
  await button('Create').click();
  await button('Import PDF').click();
  const text = page
    .locator('.textLayer span')
    .filter({ hasText: 'Study design' })
    .first();
  await text.waitFor();
  await text.evaluate((el) => window.getSelection()?.selectAllChildren(el));
  await button('Highlight').click();
  await button('Create note from source').click();
  await button('Create').click();
  await page.locator('article').getByText('Study design').waitFor();
  await button('Add comment').click();
  await page.getByLabel('Comment', { exact: true }).fill('Replicate this.');
  await button('Save').click();
  await button('Edit Markdown').click();
  const markdown = page.getByLabel('Markdown', { exact: true });
  assert.match(await markdown.inputValue(), /!\[\[hl:/);
  await markdown.fill(`${await markdown.inputValue()}\n## Methods\n`);
  await button('Preview').click();
  await page.getByRole('heading', { name: 'Methods' }).waitFor();
  await button('Close note').click();
  await button('Pen').click();
  const doubleTap = () =>
    page.evaluate(() =>
      window.dispatchEvent(
        new CustomEvent('ziegel-pencil', { detail: 'eraser' }),
      ),
    );
  await doubleTap();
  assert.equal(
    await button('Stroke eraser').getAttribute('aria-pressed'),
    'true',
  );
  await doubleTap();
  assert.equal(await button('Pen').getAttribute('aria-pressed'), 'true');
  const box = await page.locator('.surface').first().boundingBox();
  assert(box);
  await page.mouse.move(box.x + 80, box.y + 240);
  await page.mouse.down();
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
  await page.getByRole('heading', { name: 'Methods' }).waitFor();
  await button('p. 1 ↗').click();
  assert.equal(await page.locator('.note').count(), 0);
  await button('Back to library').click();
  await button('Notes').click();
  await button('New note').click();
  await page.getByLabel('Name').fill('Synthesis');
  await button('Create').click();
  await button('Edit Markdown').click();
  await markdown.fill('# Synthesis\n\nRead ');
  await button('Cite').click();
  await page.locator('.listing button').first().click();
  assert.match(await markdown.inputValue(), /\[@paper/);
  await button('Preview').click();
  await page.locator('.prose button.link').click();
  await text.waitFor();
  await button('Outline and annotations').click();
  await page.getByText('p. 1 · Replicate this.').click();
  await page
    .getByLabel('Destination note')
    .selectOption({ label: 'Synthesis' });
  await button('Add to note').click();
  await page.getByRole('heading', { name: 'Synthesis' }).waitFor();
  await page.locator('article').getByText('Study design').waitFor();
  assert.deepEqual(errors, []);
  console.log('Tablet and phone workspace passed.');
} catch (e) {
  console.error((await page.locator('body').textContent())?.slice(0, 500));
  throw e;
} finally {
  await browser.close();
}
