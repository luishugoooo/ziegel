import { describe, expect, test } from 'bun:test';
import { CompletionContext } from '@codemirror/autocomplete';
import { EditorState } from '@codemirror/state';
import {
  diagnosticRange,
  linePosition,
  typstLanguage,
} from '../src/renderer/src/components/typst/typst-language';
import {
  completionSnippet,
  lspChanges,
  lspOffset,
  lspPosition,
  suppressLspCompletion,
} from '../src/renderer/src/components/typst/typst-lsp';
import { typstSnippetSource } from '../src/renderer/src/components/typst/typst-snippets';

describe('Typst editor LSP helpers', () => {
  test('round trips UTF-16 offsets across lines, including surrogate pairs', () => {
    const state = EditorState.create({ doc: 'a😀b\ncafé\n' });
    expect(lspPosition(state, 3)).toEqual({ line: 0, character: 3 });
    expect(lspOffset(state, { line: 0, character: 3 })).toBe(3);
    expect(lspPosition(state, 6)).toEqual({ line: 1, character: 1 });
    expect(lspOffset(state, { line: 1, character: 100 })).toBe(9);
    expect(lspOffset(state, { line: 100, character: 0 })).toBe(
      state.doc.length,
    );
    expect(linePosition(state, 1, 4)).toBe(3);
  });

  test('applies unsorted LSP edits against one original buffer', () => {
    const state = EditorState.create({ doc: '😀a\nsecond\nlast' });
    const changes = lspChanges(state, [
      {
        range: {
          start: { line: 2, character: 0 },
          end: { line: 2, character: 4 },
        },
        newText: 'end',
      },
      {
        range: {
          start: { line: 0, character: 2 },
          end: { line: 1, character: 0 },
        },
        newText: ' first\r\n',
      },
    ]);
    expect(state.update({ changes }).state.doc.toString()).toBe(
      '😀 first\nsecond\nend',
    );
  });

  test('converts tab stops and choices to CodeMirror fields', () => {
    expect(completionSnippet(`#fn(\${1:value}, \${2|yes,no|})$0`)).toBe(
      `#fn(\${1:value}, \${2:yes})\${0}`,
    );
    expect(completionSnippet('{$1}')).toBe(`\\{\${1}\\}`);
  });

  test('suppresses server completions in Ziegel citation contexts', () => {
    const suppressed = (doc: string) =>
      suppressLspCompletion(
        EditorState.create({
          doc,
          selection: { anchor: doc.length },
          extensions: typstLanguage,
        }),
      );
    expect(suppressed('See @brown')).toBe(true);
    expect(suppressed('#cite(<bro')).toBe(true);
    expect(suppressed('#str')).toBe(false);
    expect(suppressed('// @brown')).toBe(false);
    expect(suppressed('"@brown')).toBe(true);
  });

  test('offers Typst snippets after a markup hash and preserves the hash', async () => {
    const doc = '#ta';
    const state = EditorState.create({ doc, extensions: typstLanguage });
    const result = await typstSnippetSource(
      new CompletionContext(state, doc.length, false),
    );
    expect(result?.from).toBe(1);
    expect(result?.options.map(({ label }) => label)).toContain('table');
  });

  test('omits snippets in prose, citations, comments, code strings, raw text, and math', async () => {
    for (const doc of [
      'table',
      '@table',
      '// #ta',
      '/* #ta',
      '#text("#ta',
      '`#ta',
      '$#ta',
      '\\#ta',
    ]) {
      const state = EditorState.create({ doc, extensions: typstLanguage });
      expect(
        await typstSnippetSource(
          new CompletionContext(state, doc.length, true),
        ),
      ).toBeNull();
    }
  });

  test('maps full multi-line diagnostics and excludes other files', () => {
    const state = EditorState.create({ doc: '😀test\nmore' });
    const diagnostic = {
      severity: 'error' as const,
      message: 'Range',
      file: 'typst/main.typ',
      line: 1,
      column: 3,
      endLine: 2,
      endColumn: 3,
    };
    expect(diagnosticRange(state, diagnostic, 'typst/main.typ')).toEqual({
      from: 2,
      to: 9,
    });
    expect(diagnosticRange(state, diagnostic, 'typst/other.typ')).toBeNull();
    expect(
      diagnosticRange(
        state,
        { ...diagnostic, column: 1, endLine: undefined },
        'typst/main.typ',
      ),
    ).toEqual({ from: 0, to: 2 });
  });
});
