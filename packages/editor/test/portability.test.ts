import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { EditorState } from '@codemirror/state';
import { applyChangesToLoroText, editorChange } from '@ziegel/editor/loro';
import {
  HighlightCardWidget,
  markdownFormattingState,
  markdownPreview,
  noteBlocks,
  TableWidget,
} from '@ziegel/editor/markdown';
import { noteMarkdown } from '@ziegel/editor/markdown/syntax';
import { build } from 'esbuild';
import { LoroDoc } from 'loro-crdt/base64';

test('incremental updates preserve UTF-16 offsets in an existing Loro document', () => {
  const doc = new LoroDoc();
  try {
    const text = doc.getText('text');
    const start = 'a😀b𝛼c\nd';
    text.insert(0, start);
    doc.commit();
    const state = EditorState.create({ doc: start });
    const tr = state.update({
      changes: [
        { from: 0, insert: '🎉' },
        { from: 1, to: 3, insert: '😎😎' },
        { from: 4, to: 6 },
        { from: 8, to: 9, insert: '𝛽' },
      ],
    });
    applyChangesToLoroText(tr.changes, text);
    expect(text.toString()).toBe('🎉a😎😎bc\n𝛽');
    expect(text.toString()).toBe(tr.newDoc.toString());
    const next = text.toString().replace('😎', '😃');
    const change = editorChange(text.toString(), next);
    expect(change.insert).toBe('😃');
    applyChangesToLoroText(tr.state.changes(change), text);
    expect(text.toString()).toBe(next);
  } finally {
    doc.free();
  }
});

test('preview capabilities are isolated per editor and retain the original source', () => {
  const doc =
    'Intro\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n![[hl:missing]]\n\n$$x$$';
  for (const tables of ['interactive', 'rendered', 'source'] as const) {
    const state = EditorState.create({
      doc,
      extensions: [
        noteMarkdown,
        markdownPreview({ tables, highlightEmbeds: tables === 'interactive' }),
      ],
    });
    const widgets = state
      .field(noteBlocks)
      .ranges.map((r) => r.value.spec.widget);
    expect(widgets.some((w) => w instanceof HighlightCardWidget)).toBe(
      tables === 'interactive',
    );
    const table = widgets.find((w) => w instanceof TableWidget);
    if (tables === 'source') expect(table).toBeUndefined();
    else expect(table?.readOnly).toBe(tables === 'rendered');
    expect(state.doc.toString()).toBe(doc);
  }
});

test('formatting state follows the whole selection and composition leaves list input alone', () => {
  const doc = '**outer *inner* text**\n\n- ';
  const state = EditorState.create({
    doc,
    extensions: [noteMarkdown, markdownPreview()],
  });
  const selected = state.update({ selection: { anchor: 9, head: 14 } }).state;
  expect(markdownFormattingState(selected)).toMatchObject({
    bold: true,
    italic: true,
  });
  expect(
    markdownFormattingState(
      selected.update({ selection: { anchor: 4, head: 14 } }).state,
    ),
  ).toMatchObject({ bold: true, italic: false });
  const compose = state.update({
    changes: { from: doc.length, insert: '>' },
    userEvent: 'input.type.compose',
  });
  expect(compose.newDoc.toString()).toBe(`${doc}>`);
});

test('each entry bundles for a WebView without host APIs, other editors or implicit runtimes', async () => {
  for (const entry of [
    'markdown',
    'typst',
    'loro',
    'core',
    'citations',
    'markdown/syntax',
    'typst/syntax',
    'writing',
  ]) {
    const { metafile, outputFiles } = await build({
      absWorkingDir: resolve(import.meta.dir, '..'),
      entryPoints: [`@ziegel/editor/${entry}`],
      metafile: true,
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'esm',
      target: ['safari17', 'chrome120'],
    });
    const inputs = Object.keys(metafile.inputs);
    const graph = inputs.join('\n');
    expect(graph).not.toMatch(
      /(apps\/|\.svelte|\/(electron|react|svelte|loro-crdt|katex)\/)/,
    );
    expect(outputFiles[0].text).not.toContain('window.ziegel');
    if (entry !== 'writing' && !entry.startsWith('typst'))
      expect(graph).not.toContain('src/typst/');
    if (entry.startsWith('typst')) expect(graph).not.toContain('src/markdown/');
    if (entry.endsWith('/syntax'))
      expect(graph).not.toMatch(/src\/(markdown|typst)\/(?!syntax\/)/);
    expect(
      inputs.filter((p) => p.endsWith('/@codemirror/state/dist/index.js'))
        .length,
    ).toBeLessThanOrEqual(1);
  }
});

test('caret outside a mark is inactive while its contents and full selection are active', () => {
  for (const [mark, text] of [
    ['bold', '**word**'],
    ['italic', '*word*'],
    ['code', '`word`'],
    ['strike', '~~word~~'],
    ['link', '[word](https://example.com)'],
  ] as const) {
    const state = EditorState.create({
      doc: `Hello ${text} there`,
      extensions: [noteMarkdown],
    });
    const active = (anchor: number, head = anchor) =>
      markdownFormattingState(
        state.update({ selection: { anchor, head } }).state,
      )[mark];
    expect(active(6)).toBe(false);
    expect(active(6 + text.indexOf('word'))).toBe(true);
    expect(active(6 + text.length)).toBe(false);
    expect(active(6, 6 + text.length)).toBe(true);
  }
});
