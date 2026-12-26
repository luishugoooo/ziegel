import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

declare const fixture: typeof import('./browser-fixture');

const bundle = await build({
  entryPoints: [resolve(import.meta.dir, 'browser-fixture.ts')],
  bundle: true,
  write: false,
  outdir: 'out',
  globalName: 'fixture',
  target: ['safari17', 'chrome120'],
});
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
});
try {
  const page = await browser.newPage({
    hasTouch: true,
    viewport: { width: 720, height: 900 },
  });
  page.setDefaultTimeout(4500);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.setContent(
    '<!doctype html><body style="height:850px"><style>:root{--hl-amber:rgb(200, 150, 100)}button,textarea{min-height:110px}textarea{field-sizing:fixed!important}</style></body>',
  );
  // Exercise the WebKit fallback even on versions of Chromium with field-sizing.
  await page.evaluate(() => {
    const supports = CSS.supports.bind(CSS);
    CSS.supports = (property: string, value?: string) =>
      property !== 'field-sizing' &&
      (value === undefined ? supports(property) : supports(property, value));
  });
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith('.css'))
      await page.addStyleTag({ content: file.text });
    else await page.addScriptTag({ content: file.text });
  }
  const comment = page.getByLabel('Highlight comment');
  assert.equal(await comment.isEditable(), false);
  await page.waitForFunction(() => {
    const input = document.querySelector('textarea');
    return (
      input &&
      input.clientHeight > 0 &&
      input.clientHeight >= input.scrollHeight
    );
  });
  assert.equal(await page.locator('.cm-selectionLayer').count(), 0);
  assert.equal(
    await page.locator('.note-table-widget').getAttribute('data-readonly'),
    'true',
  );
  assert.ok(
    await page.locator('.wiki-link').evaluate((el) => el.clientHeight < 110),
  );
  await page.locator('.wiki-link').tap();
  await page.locator('.page-link').tap();
  await page.getByText('Link', { exact: true }).tap();
  await page.getByText('Prose', { exact: true }).tap();
  await page.locator('[data-href="https://example.com/auto"]').tap();
  assert.deepEqual(await page.evaluate(() => fixture.readEvents()), [
    'notes/Research.md',
    'page 4',
    'https://example.com/',
    'https://example.com/prose',
    'https://example.com/auto',
  ]);
  for (const marker of ['- ', '- [ ] ', '> ', '-> ']) {
    const line = `${marker}Item`;
    await page.evaluate((text) => fixture.setText(text), line);
    await page.keyboard.press('Enter');
    assert.equal(
      await page.evaluate(() => fixture.readText()),
      `${line}\n${marker}`,
    );
  }
  await page.evaluate(() => fixture.setText('- '));
  await page.keyboard.press('Backspace');
  assert.equal(await page.evaluate(() => fixture.readText()), '');
  await page.evaluate(() => fixture.setText(''));
  await page.keyboard.type('/');
  await page.getByRole('option', { name: /Heading 1/ }).waitFor();
  assert.equal(
    await page.getByRole('option', { name: 'Table', exact: false }).count(),
    0,
  );
  await page.evaluate(() => fixture.mountDesktop());
  assert.equal(await page.locator('.cm-editor').count(), 1);
  assert.equal(
    await page.locator('.ziegel-collab-label').textContent(),
    'Alice',
  );
  assert.ok(await page.evaluate(() => fixture.runFormatting()));
  const beforeClick = await page.evaluate(() => fixture.readEvents());
  await page.getByText('Prose', { exact: true }).click();
  assert.deepEqual(
    await page.evaluate(() => fixture.readEvents()),
    beforeClick,
  );
  await page
    .getByText('Prose', { exact: true })
    .click({ modifiers: ['Control'] });
  assert.deepEqual(await page.evaluate(() => fixture.readEvents()), [
    ...beforeClick,
    'https://example.com/prose',
  ]);
  await page.getByLabel('Highlight options').click();
  assert.equal(
    await page
      .getByLabel('Change color to amber')
      .evaluate((el) => getComputedStyle(el).backgroundColor),
    'rgb(200, 150, 100)',
  );
  await page.getByLabel('Change color to sage').click();
  assert.ok(
    await page.evaluate(() => fixture.readEvents().includes('passage sage')),
  );
  assert.equal(
    await page.locator('.ziegel-markdown').evaluate((editor) => {
      const button = document.createElement('button');
      button.className = 'ziegel-writing-menu-item';
      editor.append(button);
      const padding = getComputedStyle(button).paddingInline;
      button.remove();
      return padding;
    }),
    '8px',
  );
  await comment.fill('Discard me');
  await comment.press('Escape');
  assert.equal(await comment.inputValue(), 'Original\nSecond\nThird\nFourth');
  assert.ok(
    !(await page.evaluate(() => fixture.readEvents())).includes(
      'passage Discard me',
    ),
  );
  await page.evaluate(() => fixture.find());
  const find = page.locator('.cm-search input[name=search]');
  for (const [needle, selector] of [
    ['Quote', '.note-highlight-card'],
    ['Third', '.note-highlight-card'],
    ['Source', 'th'],
  ]) {
    await find.fill('');
    await find.pressSequentially(needle);
    await find.press('Enter');
    await page.locator(`${selector}.cm-searchMatch-selected`).waitFor();
  }
  await find.press('Escape');
  await comment.fill('Revised');
  await comment.blur();
  await page.waitForFunction(() =>
    fixture.readEvents().includes('passage Revised'),
  );
  await page.locator('.note-table-wrap th').click();
  await page.locator('.note-table-cell-input').fill('Revised title');
  const cell = page.locator('.note-table-cell-input');
  await cell.press('End');
  await cell.evaluate((input) => {
    for (const key of ['Home', 'ArrowRight'])
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
  });
  assert.equal(
    await cell.evaluate((input) => document.activeElement === input),
    true,
  );
  await cell.press('End');
  await page.evaluate(() => fixture.addCitationSource());
  await page.keyboard.type(' @mil');
  async function acceptCompletion(label: string) {
    await page
      .locator('.cm-tooltip-autocomplete')
      .getByText(label, { exact: true })
      .waitFor();
    // CodeMirror ignores Enter for 75 ms after opening the completion list.
    await page.waitForTimeout(100);
    await page.keyboard.press('Enter');
  }
  await acceptCompletion('@miller');
  await page.waitForFunction(() => fixture.readText().includes('[@miller]'));
  await page.keyboard.type(' @sm');
  await acceptCompletion('@smith');
  await page.waitForFunction(() => fixture.readText().includes('[@smith]'));
  await page.keyboard.type(' [[Res');
  await acceptCompletion('Research');
  await page.waitForFunction(() => fixture.readText().includes('[[Research'));
  await page.keyboard.type(' **bold**');
  assert.match(await page.evaluate(() => fixture.readText()), /\*\*bold\*\*/);
  const eventCount = (await page.evaluate(() => fixture.readEvents())).length;
  await cell.locator('.wiki-link').click();
  assert.deepEqual(
    (await page.evaluate(() => fixture.readEvents())).slice(eventCount),
    ['notes/Research.md'],
  );
  await cell.press('Control+a');
  await page.keyboard.type('Revised title');
  await cell.press('Control+b');
  assert.match(
    await page.evaluate(() => fixture.readText()),
    /Revised \*\*title\*\*/,
  );
  await cell.press('Control+b');
  await cell.press('Shift+F10');
  const menu = page.getByRole('menu');
  await menu.waitFor();
  assert.equal(
    await menu.locator(':focus').getAttribute('aria-label'),
    'Align left',
  );
  await page.keyboard.press('ArrowDown');
  assert.equal(
    await menu.locator(':focus').getAttribute('aria-label'),
    'Align center',
  );
  await page.keyboard.press('Escape');
  assert.ok(
    await page
      .locator('.note-table-cell-input')
      .evaluate((node) => node === document.activeElement),
  );
  await page.locator('.note-table-cell-input').blur();
  await page.evaluate(() => fixture.switchMode(false));
  assert.match(
    (await page.locator('.cm-content').textContent()) ?? '',
    /Revised title/,
  );
  assert.equal(await page.locator('.note-highlight-card').count(), 0);
  await page.evaluate(() => fixture.switchMode(true));
  assert.equal(await page.locator('.note-highlight-card').count(), 1);
  for (const [typed, expected] of [
    ['***', '***'],
    ['___', '___'],
    ['~~~js', '~~~js'],
    ['===', '==='],
    ['***word***', '***word***'],
    ['**word**!', '**word**!'],
    ['* item', '* item'],
    ['==> test', '==> test'],
    ['~~word~~', '~~word~~'],
    ['`code`', '`code`'],
    ['2*x + 5', '2*x + 5'],
    ['- >next', '-> next'],
    ['-> -next', '- next'],
    ['**bold', '**bold**'],
    ['*word', '*word*'],
    ['==mark', '==mark=='],
    ['snake_case', 'snake_case'],
    ['==p = .03==!', '==p = .03==!'],
    ['**foo *bar***!', '**foo *bar***!'],
    ['~~about ~50~~!', '~~about ~50~~!'],
    ['a == b', 'a == b'],
    ['a ** b', 'a ** b'],
    ['_ x', '_ x'],
    ['~~ x', '~~ x'],
  ] as const) {
    await page.evaluate(() => fixture.setText(''));
    await page.keyboard.type(typed);
    assert.equal(
      await page.evaluate(() => fixture.readText()),
      expected,
      typed,
    );
  }
  await page.evaluate(() => fixture.setText('```js\nconst x = '));
  await page.keyboard.type('*');
  assert.equal(
    await page.evaluate(() => fixture.readText()),
    '```js\nconst x = *',
  );
  await page.evaluate(() => fixture.setText(''));
  await page.keyboard.type('**');
  await page.keyboard.press('Backspace');
  assert.equal(await page.evaluate(() => fixture.readText()), '');
  for (const token of ['`code`', '$x$', '[link](url)']) {
    for (const [open, close] of [
      ['(', ')'],
      ['[', ']'],
      ['*', '*'],
    ] as const) {
      await page.evaluate((text) => fixture.setText(text), token);
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.type(open);
      assert.equal(
        await page.evaluate(() => fixture.readText()),
        open + token + close,
      );
    }
  }
  await page.evaluate(() => fixture.setText('- item'));
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => fixture.readText()), '- item');
  assert.ok(
    await page
      .locator('.cm-content')
      .evaluate((node) => node !== document.activeElement),
  );
  await page.evaluate(() => fixture.mountTypst());
  assert.equal(await page.locator('.typst-syn-heading').count(), 1);
  await page.evaluate(() => fixture.mountProofreading());
  await page.waitForFunction(() => fixture.report?.issues.length === 2);
  // Two findings can cover the same range. Open the selected one by identity.
  await page.evaluate(() => fixture.report?.open(fixture.report.issues[1]));
  await page.getByText('Check agreement.').waitFor();
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => fixture.readText()), 'She goes.');
  assert.equal(await page.evaluate(() => fixture.report?.issues.length), 0);
  await page.evaluate(() => fixture.setText('She go'));
  await page.waitForFunction(() => fixture.report?.status === 'ready');
  assert.equal(await page.evaluate(() => fixture.report?.issues.length), 0);
  await page.locator('.cm-content').blur();
  await page.waitForFunction(() => fixture.report?.issues.length === 2);
  await page.evaluate(() => fixture.report?.open(fixture.report.issues[0]));
  await page.getByText('Consider revising.').waitFor();
  await page.keyboard.press('Enter');
  assert.deepEqual(
    await page.evaluate(() => fixture.report?.issues.map((i) => i.kind)),
    ['grammar'],
  );
  await page.evaluate(() => fixture.destroy());
  assert.equal(await page.locator('.cm-editor').count(), 0);
  assert.deepEqual(errors, []);
  console.log('Standalone editor browser checks passed');
} finally {
  await browser.close();
}
