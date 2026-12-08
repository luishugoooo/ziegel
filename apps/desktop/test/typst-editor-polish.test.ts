import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  closeBrackets,
  nextSnippetField,
  snippet,
} from '@codemirror/autocomplete';
import { ensureSyntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  EditorState,
  type Transaction,
} from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { SourceHighlight, SourceItem } from '@ziegel/shared';
import {
  escapeTypst,
  formatHighlightCitation,
  formatQuote,
  noteExcerpts,
} from '../src/renderer/src/components/typst/quote-note';
import {
  citationContext,
  citationPageAt,
  knownReferences,
  matchRanges,
  tokenizeTypst,
  typstExtensions,
  unresolvedReference,
  wrapTypstSelection,
} from '../src/renderer/src/components/typst/typst-language';
import {
  callContext,
  completionRange,
  completionSnippet,
  lspPosition,
  rankCompletions,
  renderDocumentation,
  signatureParameterRange,
} from '../src/renderer/src/components/typst/typst-lsp';

function editor(doc: string, anchor = doc.length) {
  return EditorState.create({
    doc,
    selection: { anchor },
    extensions: typstExtensions,
  });
}

function tokens(doc: string) {
  const state = editor(doc);
  const result: [string, string][] = [];
  ensureSyntaxTree(state, doc.length)?.iterate({
    enter({ name, from, to }) {
      result.push([name, doc.slice(from, to)]);
    },
  });
  return result;
}

describe('Typst syntax and citations', () => {
  test('resolves page locators to their citation keys', () => {
    for (const [doc, key, locator, page] of [
      ['@first[p. 12] @second[pp. 34–36]', 'second', '34', 34],
      ['#cite(<paper>, supplement: [p. 12])', 'paper', '12', 12],
      ['#cite(<paper>, supplement: "page 7")', 'paper', '7', 7],
      ['@paper[12]', 'paper', '12', 12],
    ] as const) {
      const position = doc.indexOf(key);
      expect(citationPageAt(editor(doc), position)).toEqual({ position, page });
      expect(citationPageAt(editor(doc), doc.indexOf(locator))).toEqual({
        position,
        page,
      });
    }
    for (const doc of [
      '@paper[chapter 12]',
      '@paper[p. 0]',
      '// @paper[p. 12]',
      '\\@paper[p. 12]',
      'See <paper>[p. 12]',
    ]) {
      expect(citationPageAt(editor(doc), doc.indexOf('paper'))).toBeNull();
    }
  });

  test('keeps heading markers and nested Typst tokens distinct', () => {
    const doc =
      '= Heading <local> @cited *bold _nested_* $math$ #fn() // comment\n@local';
    const state = editor(doc);
    expect(tokens(doc)).toEqual(
      expect.arrayContaining([
        ['heading', '='],
        ['tagName', '<local>'],
        ['labelName', '@cited'],
        ['strong', 'bold'],
        ['strong_emphasis', 'nested'],
        ['string.special', 'math'],
        ['variableName.function', '#fn'],
        ['lineComment', '// comment'],
      ]),
    );
    expect(knownReferences(state, new Set())).toEqual(new Set(['local']));
    expect(unresolvedReference(state, doc.length, -1)).toBeNull();
    expect(unresolvedReference(state, doc.indexOf('@cited') + 2, 1)?.key).toBe(
      'cited',
    );
    expect(
      knownReferences(editor('#cite(<bib>) #ref(<missing>)'), new Set()),
    ).toEqual(new Set());
    const preview = tokenizeTypst('#set text(size: 11pt)\n= Intro\n// note\n');
    expect(preview.map((span) => span.text).join('')).toBe(
      '#set text(size: 11pt)\n= Intro\n// note\n',
    );
    expect(preview).toEqual(
      expect.arrayContaining([
        { text: '#set', className: 'typst-syn-keyword' },
        { text: '11pt', className: 'typst-syn-number' },
        { text: '= Intro', className: 'typst-syn-heading' },
        { text: '// note', className: 'typst-syn-comment' },
      ]),
    );
  });

  test('raw runs require equal closing delimiter counts', () => {
    const doc = [
      '`@inline #let *strong* $ " <fake>` @after',
      '```typst',
      '`` = Heading /* // $ " #let @raw <fake>',
      '```` @still-raw',
      '``` @end',
    ].join('\n');
    const state = editor(doc);
    expect(tokens(doc).filter(([name]) => name === 'labelName')).toEqual([
      ['labelName', '@after'],
      ['labelName', '@end'],
    ]);
    expect(knownReferences(state, new Set())).toEqual(new Set());
    for (const raw of ['@inline', '@raw', '@still-raw']) {
      expect(
        citationContext(editor(doc, doc.indexOf(raw) + raw.length)),
      ).toBeNull();
    }
  });

  test('plain prose avoids code, URL comments, intraword emphasis and spaced multiplication', () => {
    const doc =
      'in for if else set show let while return import include as 2026 2nd word(s) foo(bar) "prose @ok foo_bar_baz 2 * 3 * 4 https://example.com/a_b_c';
    const names = tokens(doc).map(([name]) => name);
    for (const name of [
      'keyword',
      'number',
      'variableName.function',
      'string',
      'strong',
      'emphasis',
      'lineComment',
    ]) {
      expect(names).not.toContain(name);
    }
    expect(tokens(doc)).toContainEqual(['labelName', '@ok']);
  });

  test('code frames, scientific units and multiline strings stay scoped', () => {
    const doc = [
      '#let result = fn(',
      '  1e5, 1.5e-3pt, .3fr, 75%, 0xAF, 0o12, 0b01, 1., none, auto, true, false,',
      '  "escaped \\" quote and \\\\',
      '  @hidden )", [for @visible],',
      '  { for x in (1, 2) { if not x or true and false { continue } } },',
      ')',
      'for 2026',
    ].join('\n');
    const state = editor(doc);
    const parsed = tokens(doc);
    expect(
      parsed.filter(([name]) => name === 'number').map(([, value]) => value),
    ).toEqual([
      '1e5',
      '1.5e-3pt',
      '.3fr',
      '75%',
      '0xAF',
      '0o12',
      '0b01',
      '1.',
      '1',
      '2',
    ]);
    for (const keyword of [
      '#let',
      'none',
      'auto',
      'true',
      'false',
      'for',
      'in',
      'if',
      'not',
      'or',
      'and',
      'continue',
    ]) {
      expect(parsed).toContainEqual(['keyword', keyword]);
    }
    expect(
      parsed.filter(([name, value]) => name === 'keyword' && value === 'for'),
    ).toHaveLength(1);
    expect(citationContext(editor(doc, doc.indexOf('@hidden') + 7))).toBeNull();
    expect(
      citationContext(editor(doc, doc.indexOf('@visible') + 8))?.query,
    ).toBe('visible');
    expect(knownReferences(state, new Set())).toEqual(new Set());
  });

  test('math strings, comments and escapes leave math active until the real closing dollar', () => {
    const doc = '$ "a $ b" \\$ // $ ( @line\n /* $ ) @block */ @math\n$ @after';
    expect(tokens(doc).filter(([name]) => name === 'labelName')).toEqual([
      ['labelName', '@after'],
    ]);
    for (const hidden of ['@line', '@block', '@math']) {
      expect(
        citationContext(editor(doc, doc.indexOf(hidden) + hidden.length)),
      ).toBeNull();
    }
    expect(citationContext(editor(doc))?.query).toBe('after');
  });

  test('citation boundaries handle escapes, email, punctuation and internal dots', () => {
    for (const doc of [
      String.raw`\@foo`,
      'user@example.com',
      '@@foo',
      '@cite.',
      '@cite:',
      '#cite(<cite.',
    ]) {
      expect(citationContext(editor(doc))).toBeNull();
    }
    expect(unresolvedReference(editor('user@example.com'), 8, 1)).toBeNull();
    expect(citationContext(editor(String.raw`\\@foo`))?.query).toBe('foo');
    expect(tokens(String.raw`\$ \\$x$`)).toContainEqual([
      'string.special',
      'x',
    ]);
    expect(citationContext(editor('@smith.2021. Next', 5))).toMatchObject({
      query: 'smit',
      from: 0,
      to: 11,
    });
    expect(citationContext(editor('#cite(<smith.2021>)', 17))).toMatchObject({
      query: 'smith.2021',
      quoteFrom: 0,
      quoteTo: 19,
    });
    expect(matchRanges('s21', 'smith.2021')).toEqual([
      { from: 0, to: 1 },
      { from: 6, to: 7 },
      { from: 9, to: 10 },
    ]);
  });

  test('wraps selected Typst text with common formatting symbols instead of overwriting it', () => {
    const applyWrap = (state: EditorState, symbol: string) => {
      const spec = wrapTypstSelection(state, symbol);
      expect(spec).not.toBeNull();
      if (!spec) throw new Error(`Expected wrap spec for ${symbol}`);
      return state.update(spec).state;
    };

    for (const [doc, target, symbol, expected] of [
      ['hello world', 'world', '*', 'hello *world*'],
      ['hello world', 'world', '_', 'hello _world_'],
      ['hello world', 'world', '`', 'hello `world`'],
      ['value x^2 + y here', 'x^2 + y', '$', 'value $x^2 + y$ here'],
    ] as const) {
      const from = doc.indexOf(target);
      const to = from + target.length;
      const state = EditorState.create({
        doc,
        selection: EditorSelection.range(from, to),
        extensions: typstExtensions,
      });
      const next = applyWrap(state, symbol);
      expect(next.doc.toString()).toBe(expected);
      expect(next.selection.main).toMatchObject({
        anchor: from + 1,
        head: to + 1,
      });
      // Pressing the same symbol again toggles the formatting off instead of doubling delimiters.
      const toggled = applyWrap(next, symbol);
      expect(toggled.doc.toString()).toBe(doc);
      expect(toggled.selection.main).toMatchObject({ anchor: from, head: to });
    }

    // Preserves backwards selection direction and allows nesting styles.
    let state = EditorState.create({
      doc: 'hello world',
      selection: EditorSelection.range(11, 6),
      extensions: typstExtensions,
    });
    state = applyWrap(state, '*');
    expect(state.doc.toString()).toBe('hello *world*');
    expect(state.selection.main).toMatchObject({ anchor: 12, head: 7 });
    state = applyWrap(state, '_');
    expect(state.doc.toString()).toBe('hello *_world_*');
    expect(state.selection.main).toMatchObject({ anchor: 13, head: 8 });

    // Falls back to #strong[...] / #emph[...] where shorthand would produce invalid Typst.
    for (const [doc, target, symbol, expected] of [
      ['foobar', 'bar', '*', 'foo#strong[bar]'],
      ['foobar', 'bar', '_', 'foo#emph[bar]'],
      ['foobar', 'foo', '*', '#strong[foo]bar'],
      ['a\n\nb', 'a\n\nb', '*', '#strong[a\n\nb]'],
      ['a\n\nb', 'a\n\nb', '_', '#emph[a\n\nb]'],
      [
        'see https://example.com here',
        'https://example.com',
        '*',
        'see #strong[https://example.com] here',
      ],
    ] as const) {
      const from = doc.indexOf(target);
      const to = from + target.length;
      const wrapped = applyWrap(
        EditorState.create({
          doc,
          selection: EditorSelection.range(from, to),
          extensions: typstExtensions,
        }),
        symbol,
      );
      expect(wrapped.doc.toString()).toBe(expected);
      expect(applyWrap(wrapped, symbol).doc.toString()).toBe(doc);
    }

    // Handles raw selections containing backticks and complete wrapped spans cleanly.
    const backtickDoc = 'use a`b here';
    const rawWrapped = applyWrap(
      EditorState.create({
        doc: backtickDoc,
        selection: EditorSelection.range(4, 7),
        extensions: typstExtensions,
      }),
      '`',
    );
    expect(rawWrapped.doc.toString()).toBe('use #raw("a`b") here');
    for (const [doc, symbol, expected] of [
      ['*word*', '*', 'word'],
      ['`code`', '`', 'code'],
      ['$x^2 + y$', '$', 'x^2 + y'],
    ] as const) {
      const unwrapped = applyWrap(
        EditorState.create({
          doc,
          selection: EditorSelection.range(0, doc.length),
          extensions: typstExtensions,
        }),
        symbol,
      );
      expect(unwrapped.doc.toString()).toBe(expected);
    }

    // Supports multiple selections, including empty primary + secondary selection and mixed prose/opaque selections.
    const multi = EditorState.create({
      doc: 'foo and bar',
      selection: EditorSelection.create([
        EditorSelection.range(0, 3),
        EditorSelection.range(8, 11),
      ]),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        typstExtensions,
      ],
    });
    const nextMulti = applyWrap(multi, '*');
    expect(nextMulti.doc.toString()).toBe('*foo* and *bar*');
    expect(nextMulti.selection.ranges.map((r) => [r.from, r.to])).toEqual([
      [1, 4],
      [11, 14],
    ]);

    const emptyPrimary = EditorState.create({
      doc: 'one two',
      selection: EditorSelection.create(
        [EditorSelection.range(0, 3), EditorSelection.cursor(7)],
        1,
      ),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        typstExtensions,
      ],
    });
    expect(applyWrap(emptyPrimary, '*').doc.toString()).toBe('*one* two*');

    const mixedOpaque = EditorState.create({
      doc: 'one // two',
      selection: EditorSelection.create([
        EditorSelection.range(0, 3),
        EditorSelection.range(7, 10),
      ]),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        typstExtensions,
      ],
    });
    const nextMixed = applyWrap(mixedOpaque, '*');
    expect(nextMixed.doc.toString()).toBe('*one* // two');

    // Ignores empty selections, non-formatting characters, multi-char input, and read-only buffers.
    expect(wrapTypstSelection(editor('hello', 5), '*')).toBeNull();
    expect(
      wrapTypstSelection(
        EditorState.create({
          doc: 'hello',
          selection: EditorSelection.range(0, 5),
          extensions: typstExtensions,
        }),
        '~',
      ),
    ).toBeNull();
    expect(
      wrapTypstSelection(
        EditorState.create({
          doc: 'hello',
          selection: EditorSelection.range(0, 5),
          extensions: typstExtensions,
        }),
        '**',
      ),
    ).toBeNull();
    expect(
      wrapTypstSelection(
        EditorState.create({
          doc: 'hello',
          selection: EditorSelection.range(0, 5),
          extensions: [EditorState.readOnly.of(true), typstExtensions],
        }),
        '*',
      ),
    ).toBeNull();

    // Does not wrap in code mode or inside single-line/multiline opaque spans,
    // but wraps markup content blocks (#foo[abc]) and whole spans in prose.
    for (const [doc, target] of [
      ['#let n = 1 + 2', '2'],
      ['#foo(bar)', 'bar'],
      ['$ a + b $', '+'],
      ['// hello world', 'world'],
      ['`raw code`', 'code'],
      ['#text("hello world")', 'world'],
      ['/*\ninterior line\n*/', 'interior line'],
      ['#let s = "line1\ninterior line\nline3"', 'interior line'],
      ['```\ninterior line\n```', 'interior line'],
      ['$\nx + y\n$', 'x + y'],
    ] as const) {
      const from = doc.indexOf(target);
      const opaqueState = EditorState.create({
        doc,
        selection: EditorSelection.range(from, from + target.length),
        extensions: typstExtensions,
      });
      expect(wrapTypstSelection(opaqueState, '*')).toBeNull();
    }

    expect(
      applyWrap(
        EditorState.create({
          doc: '#foo[abc]',
          selection: EditorSelection.range(5, 8),
          extensions: typstExtensions,
        }),
        '*',
      ).doc.toString(),
    ).toBe('#foo[*abc*]');

    const wholeMath = EditorState.create({
      doc: 'value $x$ here',
      selection: EditorSelection.range(6, 9),
      extensions: typstExtensions,
    });
    expect(applyWrap(wholeMath, '*').doc.toString()).toBe('value *$x$* here');

    // Wired into typstExtensions inputHandler facet in TypstEditor's extension order with closeBrackets.
    const runInput = (
      initial: EditorState,
      text: string,
      flags: { composing?: boolean; compositionStarted?: boolean } = {},
    ) => {
      const fakeView = {
        state: initial,
        composing: Boolean(flags.composing),
        compositionStarted: Boolean(flags.compositionStarted),
        dispatch(spec: Parameters<EditorState['update']>[0]) {
          fakeView.state = fakeView.state.update(spec).state;
        },
      };
      const { from, to } = initial.selection.main;
      const handlers = initial.facet(EditorView.inputHandler);
      const handled = handlers.some((handler) =>
        handler(fakeView as unknown as EditorView, from, to, text, () =>
          fakeView.state.update({
            changes: { from, to, insert: text },
            selection: { anchor: from + text.length },
          }),
        ),
      );
      return { handled, state: fakeView.state };
    };

    const editorExtensions = [
      EditorState.allowMultipleSelections.of(true),
      closeBrackets(),
      typstExtensions,
    ];
    const boldRun = runInput(
      EditorState.create({
        doc: 'bold',
        selection: EditorSelection.range(0, 4),
        extensions: editorExtensions,
      }),
      '*',
    );
    expect(boldRun.handled).toBe(true);
    expect(boldRun.state.doc.toString()).toBe('*bold*');

    const bracketRun = runInput(
      EditorState.create({
        doc: 'content',
        selection: EditorSelection.range(0, 7),
        extensions: editorExtensions,
      }),
      '[',
    );
    expect(bracketRun.handled).toBe(true);
    expect(bracketRun.state.doc.toString()).toBe('[content]');

    const emptyPrimaryRun = runInput(
      EditorState.create({
        doc: 'one two',
        selection: EditorSelection.create(
          [EditorSelection.range(0, 3), EditorSelection.cursor(7)],
          1,
        ),
        extensions: editorExtensions,
      }),
      '*',
    );
    expect(emptyPrimaryRun.handled).toBe(true);
    expect(emptyPrimaryRun.state.doc.toString()).toBe('*one* two*');

    const composingRun = runInput(
      EditorState.create({
        doc: 'bold',
        selection: EditorSelection.range(0, 4),
        extensions: editorExtensions,
      }),
      '*',
      { composing: true },
    );
    expect(composingRun.handled).toBe(false);
    expect(composingRun.state.doc.toString()).toBe('bold');
  });
});

describe('Tinymist completion and documentation', () => {
  test('ranks preselected items first, then sort text and label, preserving kinds', () => {
    const ranked = rankCompletions([
      { label: 'z', sortText: '1', kind: 3 },
      { label: 'a', sortText: '1', kind: 14 },
      { label: 'b', sortText: '2', preselect: true, kind: 21 },
      { label: 'c', sortText: '3', kind: 6 },
    ]);
    expect(ranked.map(({ item, type }) => [item.label, type])).toEqual([
      ['b', 'constant'],
      ['a', 'keyword'],
      ['z', 'function'],
      ['c', 'variable'],
    ]);
    expect(ranked[0].boost).toBeGreaterThan(ranked[1].boost);
  });

  test('completion edits preserve the prefix and suffix of the server range after typing', () => {
    const original = editor('Keep #teTail!');
    const typed = original.update({ changes: { from: 8, insert: 'x' } }).state;
    const range = {
      start: lspPosition(original, 5),
      end: lspPosition(original, 12),
    };
    for (const [state, end] of [
      [original, 8],
      [typed, 9],
    ] as const) {
      const changes = {
        ...completionRange(original, state, range, 6, 8, 6, end),
        insert: '#text()',
      };
      expect(state.update({ changes }).state.doc.toString()).toBe(
        'Keep #text()!',
      );
    }
  });

  test('translates nested brace defaults, escaped dollars and backslashes, and the final stop', () => {
    const view = {
      state: editor(''),
      dispatch: (transaction: Transaction) => {
        view.state = transaction.state;
      },
    };
    const template = completionSnippet(`\\$value \\\\ \${1:{body}}$0`);
    snippet(template)(view as EditorView, { label: 'test' }, 0, 0);
    const inserted = '$value \\ {body}';
    expect(view.state.doc.toString()).toBe(inserted);
    expect(
      view.state.sliceDoc(
        view.state.selection.main.from,
        view.state.selection.main.to,
      ),
    ).toBe('{body}');
    expect(nextSnippetField(view)).toBe(true);
    expect(view.state.selection.main.head).toBe(inserted.length);
    expect(
      completionSnippet(
        `call(\${1:value}, \${2:\${3:nested}}, \${4|a\\,b,c|})$0`,
      ),
    ).toBe(`call(\${1:value}, \${2:nested}, \${4:a,b})\${0}`);
  });

  test('renders safe, structured hover markdown and finds the parameter declaration', () => {
    const rendered = renderDocumentation(
      '# Positional Parameters\n\n## x\n\nA value.\n\n---\n\n| Name | Type |\n| --- | --- |\n| x | int |\n\n<script>bad()</script>',
    );
    for (const part of [
      '<div class="typst-doc-heading">Positional Parameters</div>',
      '<div class="typst-doc-heading">x</div>',
      '<p>A value.</p>',
      '<hr>',
      '<table>',
      '<thead>',
      '<tbody>',
      '<tr>',
      '<th>Name</th>',
      '<td>int</td>',
    ])
      expect(rendered).toContain(part);
    expect(rendered).not.toContain('bad()');
    const label = 'text(resize: length, size: length, width: length)';
    expect(signatureParameterRange(label, 'size:')).toEqual([21, 26]);
    expect(signatureParameterRange(label, 'size')).toEqual([21, 25]);
    expect(signatureParameterRange(label, [21, 26])).toEqual([21, 26]);
    const nested = 'fn(opts: (size: length), size:length)';
    expect(signatureParameterRange(nested, 'size:')).toEqual([25, 30]);
  });

  test('ignores fake call delimiters in prose, comments, strings, raw blocks and math', () => {
    const doc = '#fn("a )", `(`, /* ) */ $ ")" $, // )\n  [prose (], ';
    expect(callContext(editor(doc))).toBe(3);
    for (const text of [
      'word(',
      '#fn() prose (',
      '`#fn(`',
      '$ f( $',
      '// #fn(',
    ]) {
      expect(callContext(editor(text))).toBeNull();
    }
  });
});

const markdown = [
  'A &amp; B &lt; C &quot;hi&quot; &#39;yes&#39; &#65; &#x1F341;',
  'a // b and /* note',
  '## Heading',
  '> First paragraph',
  '>',
  '> Second paragraph',
  '- parent',
  '  - child',
  '  - child two',
  '',
  '```js title',
  'console.log("hi");',
  '```',
  '',
  '~~removed~~ [web](https://example.com/?a=1&b=2) [email](mailto:a@example.com) [internal](ziegel://note/a)',
].join('\n');

describe('Quote and note conversion', () => {
  test('cites the highlight page and falls back to the source for web highlights', () => {
    const source = { citekey: 'smith2021' };
    expect(
      formatHighlightCitation(source, {
        anchor: { kind: 'pdf', page: 29, rects: [] },
      }),
    ).toBe('@smith2021[p. 29]');
    expect(
      formatHighlightCitation(source, {
        anchor: {
          kind: 'snapshot',
          sectionIndex: 0,
          quote: {
            exact: 'Highlighted passage',
            prefix: '',
            suffix: '',
            start: 0,
            end: 19,
          },
        },
      }),
    ).toBe('@smith2021');
  });

  test('escapes comment openers and first-line and subsequent markup markers', () => {
    expect(
      escapeTypst('  = heading\n  + item\n- item\n / term\na // b /* c'),
    ).toBe(
      '  \\= heading\n  \\+ item\n\\- item\n \\/ term\na \\/\\/ b \\/\\* c',
    );
    expect(escapeTypst('http://example.com https://example.com')).toBe(
      'http://example.com https://example.com',
    );
  });

  test('preserves entities, block boundaries, nested lists, code language and safe links', () => {
    const excerpts = noteExcerpts(markdown)
      .map(({ insertion }) => insertion)
      .join('\n\n');
    expect(excerpts).toContain('A & B \\< C "hi" \'yes\' A 🍁');
    expect(excerpts).toContain('a \\/\\/ b and \\/\\* note');
    expect(excerpts).toContain('#quote[First paragraph\n\nSecond paragraph]');
    expect(excerpts).toContain('- parent\n  - child\n  - child two');
    expect(excerpts).toContain(
      '#raw("console.log(\\"hi\\");", lang: "js", block: true)',
    );
    expect(excerpts).toContain(
      '#strike[removed] #link("https://example.com/?a=1&b=2")[web] #link("mailto:a@example.com")[email] internal',
    );
  });
});

const mathMarkdown = String.raw`Mean $\bar{x}$.

$$
\frac{1}{n}
$$

Unsupported $\unknown{x}$.`;

test('quotes cite the embedded page label and escape Typst markup', () => {
  const source = { citekey: 'ziegel' } as SourceItem;
  const highlight = {
    anchor: { kind: 'pdf', page: 5, rects: [] },
    text: 'Passage',
  } as SourceHighlight;
  expect(formatHighlightCitation(source, highlight, 'S-[1]')).toBe(
    String.raw`@ziegel[p. S-\[1\]]`,
  );
  expect(formatQuote(source, highlight, false, 'S-[1]')).toBe(
    String.raw`#quote[Passage] @ziegel[p. S-\[1\]]`,
  );
  expect(formatQuote(source, highlight, true)).toContain('@ziegel[p. 5]');
  expect(formatQuote(source, highlight, true, 'iv')).toBe(
    '#quote(block: true, attribution: [@ziegel[p. iv]])[Passage]',
  );
});

const bundled = join(
  import.meta.dir,
  '../resources/tinymist',
  process.platform === 'win32' ? 'tinymist.exe' : 'tinymist',
);
test.skipIf(!existsSync(bundled))(
  'bundled Tinymist compiles generated quotes and notes',
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'ziegel-typst-polish-'));
    try {
      writeFileSync(
        join(dir, 'refs.bib'),
        '@book{ziegel, title={Ziegel}, author={Smith, Alex}, year={2021}}',
      );
      const source = { citekey: 'ziegel' } as SourceItem;
      const inline = formatQuote(
        source,
        {
          anchor: { kind: 'pdf', page: 2, rects: [] },
          text: 'a // b',
        } as SourceHighlight,
        false,
        'S-[1]',
      );
      const block = formatQuote(
        source,
        {
          anchor: { kind: 'pdf', page: 3, rects: [] },
          text: '/* note',
        } as SourceHighlight,
        true,
      );
      const excerpts = noteExcerpts(markdown).map(({ insertion }) => insertion);
      const citation = formatHighlightCitation(source, {
        anchor: { kind: 'pdf', page: 1, rects: [] },
      });
      const wrappedSamples = [
        ['hello world', 'world', '*'],
        ['hello world', 'world', '_'],
        ['hello world', 'world', '`'],
        ['value x^2 + y here', 'x^2 + y', '$'],
        ['foobar', 'bar', '*'],
        ['foobar', 'bar', '_'],
        ['a\n\nb', 'a\n\nb', '*'],
        ['see https://example.com here', 'https://example.com', '*'],
        ['use a`b here', 'a`b', '`'],
      ].map(([doc, target, symbol]) => {
        const from = doc.indexOf(target);
        const state = EditorState.create({
          doc,
          selection: EditorSelection.range(from, from + target.length),
          extensions: typstExtensions,
        });
        const spec = wrapTypstSelection(state, symbol);
        if (!spec) throw new Error(`Expected wrap spec for ${doc}`);
        return state.update(spec).state.doc.toString();
      });
      writeFileSync(
        join(dir, 'main.typ'),
        [
          citation,
          inline,
          block,
          escapeTypst(' = heading\n + item\n - item\n / term'),
          ...wrappedSamples,
          ...excerpts,
          ...noteExcerpts(mathMarkdown).map(({ insertion }) => insertion),
          '#bibliography("refs.bib")',
        ].join('\n\n'),
      );
      const result = Bun.spawnSync(
        [bundled, 'compile', 'main.typ', 'out.pdf'],
        { cwd: dir },
      );
      expect(result.stderr.toString()).not.toContain('error:');
      expect(result.exitCode).toBe(0);
      expect(existsSync(join(dir, 'out.pdf'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('note excerpts convert inline and display equations to Typst', () => {
  expect(noteExcerpts(mathMarkdown).map(({ insertion }) => insertion)).toEqual([
    'Mean $macron(x)$.',
    '$ 1/n $',
    'Unsupported #raw("$\\\\unknown{x}$").',
  ]);
});

test('note excerpts expand highlight embeds using project highlights and omit unresolved markers', () => {
  const highlights = new Map<string, SourceHighlight>([
    [
      'abc123',
      {
        id: 'abc123',
        sourceId: 'src-pdf',
        color: 'amber',
        text: 'Knowledge is situated in activity.',
        annotation: 'Connects to **practice** theory.',
        section: 'Methods',
        anchor: { kind: 'pdf', page: 12, rects: [] },
        createdAt: '2026-01-01T00:00:00Z',
      },
    ],
    [
      'epub-1',
      {
        id: 'epub-1',
        sourceId: 'src-epub',
        color: 'sage',
        text: 'Chapter passage.',
        anchor: {
          kind: 'epub',
          sectionIndex: 1,
          href: 'ch2.xhtml',
          quote: { exact: 'Chapter passage.', start: 0, end: 16 },
        },
        createdAt: '2026-01-01T00:00:00Z',
      },
    ],
    [
      'web-1',
      {
        id: 'web-1',
        sourceId: 'src-web',
        color: 'sky',
        text: 'Snapshot quote.',
        section: 'Section [1]',
        anchor: {
          kind: 'snapshot',
          sectionIndex: 0,
          quote: { exact: 'Snapshot quote.', start: 0, end: 15 },
        },
        createdAt: '2026-01-01T00:00:00Z',
      },
    ],
    [
      'freehand-1',
      {
        id: 'freehand-1',
        sourceId: 'src-pdf',
        color: 'rose',
        text: '',
        annotation: 'Check denominator.',
        anchor: { kind: 'pdf', page: 3, rects: [] },
        createdAt: '2026-01-01T00:00:00Z',
      },
    ],
  ]);

  const note = [
    '# Source Notes',
    '',
    '![[hl:abc123]]',
    '',
    '![[hl:epub-1]]',
    '',
    '![[hl:web-1]]',
    '',
    '![[hl:freehand-1]]',
    '',
    '![[hl:missing]]',
    '',
    'Intro line',
    '![[hl:epub-1]]',
    'Outro line',
    '',
    '~~~markdown',
    '![[hl:abc123]]',
    '~~~',
  ].join('\n');

  const excerpts = noteExcerpts(note, highlights);
  expect(excerpts).toEqual([
    {
      insertion: '#quote[Knowledge is situated in activity.]',
      text: 'Knowledge is situated in activity.',
    },
    {
      insertion: 'Connects to *practice* theory.',
      text: 'Connects to **practice** theory.',
    },
    {
      insertion: '#quote[Chapter passage.]',
      text: 'Chapter passage.',
    },
    {
      insertion: '#quote[Snapshot quote.]',
      text: 'Snapshot quote.',
    },
    {
      insertion: 'Check denominator.',
      text: 'Check denominator.',
    },
    {
      insertion: 'Intro line',
      text: 'Intro line',
    },
    {
      insertion: '#quote[Chapter passage.]',
      text: 'Chapter passage.',
    },
    {
      insertion: 'Outro line',
      text: 'Outro line',
    },
    {
      insertion: '#raw("![[hl:abc123]]", lang: "markdown", block: true)',
      text: '~~~markdown\n![[hl:abc123]]\n~~~',
    },
  ]);

  // Even without a highlight map, raw embed lines outside code fences are not emitted.
  expect(noteExcerpts('![[hl:abc123]]\n\nOwn paragraph.')).toEqual([
    { insertion: 'Own paragraph.', text: 'Own paragraph.' },
  ]);
});
