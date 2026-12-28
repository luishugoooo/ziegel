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
import { matchRanges, resolveLocatorPage } from '@ziegel/editor/citations';
import {
  applyTypstCitationChoice,
  citationContext,
  citationLocatorAt,
  formatTypstCodeCitation,
  formatTypstSelection,
  insertTypstBlock,
  insertTypstLink,
  insertTypstLinkSpec,
  knownReferences,
  type TypstFormatKind,
  toggleTypstFormat,
  toggleTypstLines,
  tokenizeTypst,
  typstExtensions,
  typstFormattingKeymap,
  unresolvedReference,
  wrapTypstSelection,
} from '@ziegel/editor/typst';
import {
  analyzeTypstFile,
  resolveTypstDocumentGraph,
  resolveTypstDocumentLanguage,
} from '@ziegel/editor/writing';
import type { SourceHighlight, SourceItem } from '@ziegel/shared';
import {
  escapeTypst,
  formatHighlightCitation,
  formatQuote,
  noteExcerpts,
} from '../src/renderer/src/components/typst/quote-note';
import {
  dismissEmptyCitationOnTab,
  LiveTypstAnalyses,
  typstSelection,
} from '../src/renderer/src/components/typst/typst-editor-state';
import {
  callContext,
  completionRange,
  completionSnippet,
  lspPosition,
  rankCompletions,
  renderDocumentation,
  signatureParameterRange,
} from '../src/renderer/src/components/typst/typst-lsp';
import {
  createDefaultTemplateOptions,
  generateTypstTemplateFiles,
} from '../src/renderer/src/components/typst/typst-template';

test('split templates resolve document language and exclude template controls from body word counts', () => {
  const path = 'typst/main.typ';
  const { content, components } = generateTypstTemplateFiles(
    path,
    createDefaultTemplateOptions({
      title: 'Eine kurze Arbeit',
      author: 'Ada Lovelace',
      institution: 'Universität Zürich',
      language: 'de',
      splitComponents: true,
    }),
  );
  const analyses = new Map(
    [{ path, content }, ...components].map((file) => [
      file.path,
      analyzeTypstFile(file.path, file.content),
    ]),
  );
  const graph = resolveTypstDocumentGraph(
    path,
    new Map([...analyses].map(([file, entry]) => [file, entry.includes])),
  );
  expect(graph.files).toEqual([path]);
  expect(analyses.get(path)?.language).toBe('de');
  expect(analyses.get(path)?.words).toBe(0);
  expect(resolveTypstDocumentLanguage(path, graph.root, analyses)).toBe('de');

  // Removing `lang` from main.typ still falls back to the layout default.
  const withoutLang = content.replace('  lang: "de",\n', '');
  const inheritedAnalyses = new Map([
    ...analyses,
    [path, analyzeTypstFile(path, withoutLang)],
  ]);
  expect(inheritedAnalyses.get(path)?.language).toBeUndefined();
  expect(
    resolveTypstDocumentLanguage(path, graph.root, inheritedAnalyses),
  ).toBe('de');

  // An explicit top-level `#set text(lang: ...)` in main.typ overrides `paper.with(lang: ...)`.
  expect(
    analyzeTypstFile(path, `${content}\n#set text(lang: "fr")\n`).language,
  ).toBe('fr');

  // A scoped `#set text(lang: ...)` inside a quote does not override `paper.with(lang: ...)`.
  expect(
    analyzeTypstFile(
      path,
      `${content}\n#quote[\n  #set text(lang: "en")\n  Hello world.\n]\n`,
    ).language,
  ).toBe('de');

  // Nested calls inside `paper.with(...)` and statements after `;` do not leak language or double-count.
  expect(
    analyzeTypstFile(
      path,
      '#show: paper.with(title: "A", abstract: [#text(lang: "fr")[Bonjour]])\n',
    ).language,
  ).toBeUndefined();
  const afterSemi = analyzeTypstFile(
    path,
    '#show: it => it; #text(lang: "fr")[Hi] #outline(title: "Custom")\n',
  );
  expect(afterSemi.language).toBeUndefined();
  expect(afterSemi.otherWords).toBe(1);

  // Layout `#set text(lang: lang, region: "CH")` preserves the region when resolving the `#let` default.
  expect(
    analyzeTypstFile(
      'typst/components/main-layout.typ',
      '#let paper(lang: "de", body) = [\n  #set text(lang: lang, region: "CH")\n  #body\n]\n',
    ).language,
  ).toBe('de-CH');
});

test('scoped #set text(lang: ...) inside quotes or blocks does not hijack whole-document language', () => {
  // Scoped foreign quotes without any top-level language setting stay undefined.
  expect(
    analyzeTypstFile(
      'typst/main.typ',
      'English prose.\n#quote[\n  #set text(lang: "de")\n  Hallo Welt.\n]\n',
    ).language,
  ).toBeUndefined();
  expect(
    analyzeTypstFile(
      'typst/main.typ',
      'English prose.\n#[#set text(lang: "fr") Bonjour le monde.]\n',
    ).language,
  ).toBeUndefined();
  expect(
    analyzeTypstFile(
      'typst/main.typ',
      'English prose.\n#{ set text(lang: "de"); [Hallo] }\n#box({ set text(lang: "es"); [Hola] })\n',
    ).language,
  ).toBeUndefined();

  // A chapter with a scoped foreign quote still inherits the root document's language.
  const analyses = new Map([
    [
      'typst/main.typ',
      analyzeTypstFile(
        'typst/main.typ',
        '#set text(lang: "en")\n#include "ch.typ"\n',
      ),
    ],
    [
      'typst/ch.typ',
      analyzeTypstFile(
        'typst/ch.typ',
        'Chapter text.\n#quote[#set text(lang: "de") Zitat.]\n',
      ),
    ],
  ]);
  expect(analyses.get('typst/ch.typ')?.language).toBeUndefined();
  expect(
    resolveTypstDocumentLanguage('typst/ch.typ', 'typst/main.typ', analyses),
  ).toBe('en');

  // Top-level `#set text(lang: ...)` and top-level `#show: paper.with(lang: ...)` (single & multiline) still work.
  expect(
    analyzeTypstFile('typst/main.typ', '#set text(lang: "de")\nHallo.\n')
      .language,
  ).toBe('de');
  expect(
    analyzeTypstFile(
      'typst/main.typ',
      '#set\n  text(\n    lang: "de",\n  )\nHallo.\n',
    ).language,
  ).toBe('de');
  expect(
    analyzeTypstFile(
      'typst/main.typ',
      '#show: paper.with(lang: "de")\nHallo.\n',
    ).language,
  ).toBe('de');
  expect(
    analyzeTypstFile(
      'typst/main.typ',
      '#show: paper\n  .with(\n    lang: "de",\n  )\nHallo.\n',
    ).language,
  ).toBe('de');
});

test('multiline Typst statements stay in code mode across newlines while single-line expressions return to markup', () => {
  // 1. Multiline #import (trailing colon, trailing comma, and keyword-before-newline)
  const importColon = '#import "foo.typ":\n  bar,\n  baz\nNext paragraph.';
  expect(tokens(importColon)).toEqual(
    expect.arrayContaining([
      ['keyword', '#import'],
      ['string', '"foo.typ"'],
      ['variableName', 'bar'],
      ['variableName', 'baz'],
    ]),
  );
  const importColonAnalysis = analyzeTypstFile('typst/main.typ', importColon);
  expect(importColonAnalysis.imports).toEqual(['typst/foo.typ']);
  expect(importColonAnalysis.words).toBe(2);

  const importNewlinePath = '#import\n  "foo.typ": *\nNext paragraph.';
  expect(tokens(importNewlinePath)).toEqual(
    expect.arrayContaining([
      ['keyword', '#import'],
      ['string', '"foo.typ"'],
    ]),
  );
  const importNewlineAnalysis = analyzeTypstFile(
    'typst/main.typ',
    importNewlinePath,
  );
  expect(importNewlineAnalysis.imports).toEqual(['typst/foo.typ']);
  expect(importNewlineAnalysis.words).toBe(2);

  // 2. Multiline #show: paper\n  .with(...)
  const showWith =
    '#show: paper\n  .with(\n    title: [My Paper],\n    lang: "de",\n  )\nNext paragraph.';
  expect(tokens(showWith)).toEqual(
    expect.arrayContaining([
      ['keyword', '#show'],
      ['variableName', 'paper'],
      ['variableName.function', 'with'],
      ['string', '"de"'],
    ]),
  );
  const showWithAnalysis = analyzeTypstFile('typst/main.typ', showWith);
  expect(showWithAnalysis.language).toBe('de');
  expect(showWithAnalysis.otherWords).toBe(2);
  expect(showWithAnalysis.words).toBe(2);

  // 3. Multiline #let logo =\n  image("logo.png")
  const letImage = '#let logo =\n  image("logo.png")\nNext paragraph.';
  expect(tokens(letImage)).toEqual(
    expect.arrayContaining([
      ['keyword', '#let'],
      ['variableName', 'logo'],
      ['variableName.function', 'image'],
      ['string', '"logo.png"'],
    ]),
  );
  expect(analyzeTypstFile('typst/main.typ', letImage).words).toBe(2);

  // 4. Multiline #show heading:\n  it => ...
  const showHeading = '#show heading:\n  it =>\n    emph(it)\nNext paragraph.';
  expect(tokens(showHeading)).toEqual(
    expect.arrayContaining([
      ['keyword', '#show'],
      ['variableName', 'heading'],
      ['variableName', 'it'],
      ['variableName.function', 'emph'],
    ]),
  );
  expect(analyzeTypstFile('typst/main.typ', showHeading).words).toBe(2);

  // 5. Multiline #set
  const setMultiline = '#set\n  text(\n    lang: "fr",\n  )\nNext paragraph.';
  expect(tokens(setMultiline)).toEqual(
    expect.arrayContaining([
      ['keyword', '#set'],
      ['variableName.function', 'text'],
      ['string', '"fr"'],
    ]),
  );
  const setAnalysis = analyzeTypstFile('typst/main.typ', setMultiline);
  expect(setAnalysis.language).toBe('fr');
  expect(setAnalysis.words).toBe(2);

  // 6. Negative tests: complete single-line expressions return to markup cleanly
  const emphThenProse = '#emph[hi]\nNext paragraph.';
  expect(tokens(emphThenProse).filter(([, text]) => text === 'Next')).toEqual(
    [],
  );
  expect(analyzeTypstFile('typst/main.typ', emphThenProse).words).toBe(3);

  const letThenHeading = '#let x = 1\n= Heading\nBody text.';
  expect(tokens(letThenHeading)).toContainEqual(['heading', '=']);
  const letThenHeadingAnalysis = analyzeTypstFile(
    'typst/main.typ',
    letThenHeading,
  );
  expect(letThenHeadingAnalysis.otherWords).toBe(1);
  expect(letThenHeadingAnalysis.words).toBe(2);

  const sentenceDot = 'See #myvar.\nNext sentence.';
  expect(analyzeTypstFile('typst/main.typ', sentenceDot).words).toBe(3);
});

test('chapters follow cyclic local imports only after checking explicit languages', () => {
  const analyses = new Map([
    ['main.typ', analyzeTypstFile('main.typ', '#import "theme.typ": paper')],
    [
      'theme.typ',
      analyzeTypstFile('theme.typ', '#import "main.typ"\n#import "locale.typ"'),
    ],
    ['locale.typ', analyzeTypstFile('locale.typ', '#set text(lang: "fr")')],
  ]);
  const language = () =>
    resolveTypstDocumentLanguage('chapter.typ', 'main.typ', analyses);
  expect(language()).toBe('fr');
  analyses.set(
    'main.typ',
    analyzeTypstFile('main.typ', '#set text(lang: "de")\n#import "theme.typ"'),
  );
  expect(language()).toBe('de');
  analyses.set(
    'chapter.typ',
    analyzeTypstFile('chapter.typ', '#set text(lang: "es")'),
  );
  expect(language()).toBe('es');
});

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

describe('Typst toolbar commands', () => {
  function viewFor(state: EditorState) {
    const view = {
      state,
      dispatch(update: Transaction | Parameters<EditorState['update']>[0]) {
        view.state =
          'state' in update ? update.state : view.state.update(update).state;
      },
    };
    return view as EditorView;
  }

  test('changes and toggles line markers without altering indentation, blank lines, or the next line', () => {
    const doc = 'One\n\n  - Two\nNext';
    const view = viewFor(
      EditorState.create({
        doc,
        selection: { anchor: doc.indexOf('Next'), head: 0 },
      }),
    );
    expect(toggleTypstLines('-')(view)).toBe(true);
    expect(view.state.sliceDoc()).toBe('- One\n\n  - Two\nNext');
    expect(toggleTypstLines('+')(view)).toBe(true);
    expect(view.state.sliceDoc()).toBe('+ One\n\n  + Two\nNext');
    expect(toggleTypstLines('+')(view)).toBe(true);
    expect(view.state.sliceDoc()).toBe('One\n\n  Two\nNext');
    expect(view.state.selection.main).toMatchObject({ anchor: 11, head: 0 });
  });

  test('adds a heading at the caret and changes levels once per selected line', () => {
    const view = viewFor(editor(''));
    toggleTypstLines('=')(view);
    expect(view.state.sliceDoc()).toBe('= ');
    expect(view.state.selection.main.head).toBe(2);
    toggleTypstLines('==')(view);
    expect(view.state.sliceDoc()).toBe('== ');
    expect(view.state.selection.main.head).toBe(3);
    const multi = viewFor(
      EditorState.create({
        doc: 'Title',
        extensions: EditorState.allowMultipleSelections.of(true),
        selection: EditorSelection.create([
          EditorSelection.cursor(1),
          EditorSelection.cursor(4),
        ]),
      }),
    );
    toggleTypstLines('===')(multi);
    expect(multi.state.sliceDoc()).toBe('=== Title');
    expect(multi.state.selection.ranges.map((r) => r.head)).toEqual([5, 8]);
  });

  test('skips comments, raw blocks, equations and code across lines', () => {
    const protectedText = [
      '// note',
      '/*',
      'comment',
      '*/',
      '```',
      'raw',
      '```',
      '$',
      'x',
      '$',
      '#let x = (',
      '  1,',
      ')',
    ].join('\n');
    const doc = `Before\n${protectedText}\nAfter`;
    const view = viewFor(
      EditorState.create({ doc, selection: { anchor: 0, head: doc.length } }),
    );
    toggleTypstLines('-')(view);
    expect(view.state.sliceDoc()).toBe(`- Before\n${protectedText}\n- After`);
  });

  test('inserts a footnote at a caret without moving the preceding word into it', () => {
    const view = viewFor(editor('Result'));
    toggleTypstFormat('footnote')(view);
    expect(view.state.sliceDoc()).toBe('Result#footnote[]');
    expect(view.state.selection.main.head).toBe(view.state.doc.length - 1);
  });

  test('inserts blocks on their own lines with editable snippet fields', () => {
    const view = viewFor(editor('BeforeAfter', 6));
    expect(insertTypstBlock('table')(view)).toBe(true);
    expect(view.state.sliceDoc()).toBe(
      'Before\n#table(\n  columns: (1fr, 1fr),\n  table.header([Column A], [Column B]),\n  [First value], [Second value],\n)\nAfter',
    );
    for (const field of [
      'Column A',
      'Column B',
      'First value',
      'Second value',
    ]) {
      const { from, to } = view.state.selection.main;
      expect(view.state.sliceDoc(from, to)).toBe(field);
      expect(nextSnippetField(view)).toBe(true);
    }
    expect(view.state.selection.main.head).toBe(
      view.state.sliceDoc().indexOf('\nAfter'),
    );
    for (const [label, field] of [
      ['figure', 'image.png'],
      ['outline', '2'],
    ] as const) {
      const block = viewFor(editor(''));
      insertTypstBlock(label)(block);
      const { from, to } = block.state.selection.main;
      expect(block.state.sliceDoc(from, to)).toBe(field);
    }
  });

  test('respects read-only state and skips block insertion inside code', () => {
    const locked = viewFor(
      EditorState.create({ extensions: EditorState.readOnly.of(true) }),
    );
    expect(toggleTypstLines('-')(locked)).toBe(false);
    expect(insertTypstBlock('table')(locked)).toBe(false);
    expect(insertTypstBlock('table')(viewFor(editor('#let x = 1')))).toBe(
      false,
    );
  });
});

describe('Typst syntax and citations', () => {
  test('follows citation keys without a page supplement, including the @ sign', () => {
    for (const doc of [
      'See @paper.',
      '#ref(<paper>)',
      '@paper @other[p. 9]',
      '#cite(<paper>)\n#cite(<other>, supplement: [p. 12])',
      '#cite(<paper>, form: "prose")',
      '#cite(<paper>, form: nested(supplement: [p. 12]))',
    ]) {
      const position = doc.indexOf('paper');
      const state = editor(doc);
      for (const pos of [position - 1, position, position + 5]) {
        expect(citationLocatorAt(state, pos)).toEqual({
          citekey: 'paper',
          locator: '',
          position,
        });
      }
    }
    expect(citationLocatorAt(editor('@paper. More'), 8)).toBeNull();
    expect(citationLocatorAt(editor('= Local <paper>\n@paper'), 18)).toBeNull();
  });

  test('resolves page locators to their citation keys', () => {
    for (const [doc, key, locator, page] of [
      ['@first[p. 12] @second[pp. 34–36]', 'second', '34', 34],
      ['#cite(<paper>, supplement: [p. 12])', 'paper', '12', 12],
      ['#ref(<paper->, supplement: [p. 12])', 'paper-', '12', 12],
      ['#cite(<paper>, form: "prose", supplement: [p. 12])', 'paper', '12', 12],
      ['#cite(<paper>, supplement: "page 7")', 'paper', '7', 7],
      ['@paper[12]', 'paper', '12', 12],
      ['@paper[p.2]', 'paper', '2', 2],
      [
        '#cite(\n  <paper>,\n  form: "prose",\n  supplement: [p. 7],\n)',
        'paper',
        '7',
        7,
      ],
      [
        '#let c = cite(\n  /* key */ <paper>,\n  supplement: "p. 8",\n)',
        'paper',
        '8',
        8,
      ],
      ['@paper[pp. 10–12]', 'paper', '10', 10],
      [
        '#cite(<paper>, // supplement: [p. 11]\n supplement: [p. 9])',
        'paper',
        '9',
        9,
      ],
    ] as const) {
      const position = doc.indexOf(key);
      for (const pos of [position, doc.indexOf(locator)]) {
        const match = citationLocatorAt(editor(doc), pos);
        expect(match?.position).toBe(position);
        expect(match?.citekey).toBe(key);
        expect(resolveLocatorPage(match?.locator)).toBe(page);
      }
    }
    const labels = ['i', 'ii', '1', '2', 'S-[1]'];
    for (const [locator, page] of [
      ['p. 2', 4],
      ['pp. ii–2', 2],
      ['p. S-\\[1\\]', 5],
      ['chapter 12', undefined],
      ['p. 0', undefined],
    ] as const) {
      const doc = `@davenportStateStateRepression2012[${locator}]`;
      const match = citationLocatorAt(editor(doc), 8);
      expect(match?.citekey).toBe('davenportStateStateRepression2012');
      expect(resolveLocatorPage(match?.locator, labels)).toBe(page);
    }
    for (const doc of [
      '= Local <paper>\n@paper[p. 12]',
      '= Local <paper>\n#ref(<paper>, supplement: [p. 12])',
      '// @paper[p. 12]',
      '`#cite(<paper>, supplement: [p. 12])`',
      '#other(<paper>, supplement: [p. 12])',
      '\\@paper[p. 12]',
      'See <paper>[p. 12]',
    ]) {
      expect(
        citationLocatorAt(editor(doc), doc.lastIndexOf('paper')),
      ).toBeNull();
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
    expect(
      citationContext(editor('#cite(<smith.2021>, supplement: [p. 7])', 17)),
    ).toMatchObject({
      query: 'smith.2021',
      quoteFrom: 0,
      quoteTo: 39,
    });

    const applyTypstChoice = (
      doc: string,
      anchor: number,
      citekey: string,
      form: 'parenthetical' | 'intext',
    ) => {
      const state = editor(doc, anchor);
      const ctx = citationContext(state);
      expect(ctx).not.toBeNull();
      if (!ctx) throw new Error(`Expected citationContext for ${doc}`);
      const edit = applyTypstCitationChoice(state, ctx, citekey, form);
      return doc.slice(0, edit.from) + edit.insert + doc.slice(edit.to);
    };

    expect(applyTypstChoice('See @abc', 8, 'new2024', 'parenthetical')).toBe(
      'See @new2024',
    );
    expect(applyTypstChoice('See @abc', 8, 'new2024', 'intext')).toBe(
      'See #cite(<new2024>, form: "prose")',
    );
    expect(
      applyTypstChoice(
        '#cite(<abc>, supplement: [p. 7])',
        10,
        'new2024',
        'intext',
      ),
    ).toBe('#cite(<new2024>, form: "prose", supplement: [p. 7])');
    expect(
      applyTypstChoice(
        '#cite(<abc>, supplement: [p. 7])',
        10,
        'new2024',
        'parenthetical',
      ),
    ).toBe('#cite(<new2024>, supplement: [p. 7])');
    expect(
      applyTypstChoice('#let c = cite(<abc>)', 18, 'new2024', 'intext'),
    ).toBe('#let c = cite(<new2024>, form: "prose")');
    expect(
      applyTypstChoice('#cite(<abc>, form: "normal")', 10, 'new2024', 'intext'),
    ).toBe('#cite(<new2024>, form: "prose")');
    expect(
      applyTypstChoice(
        '#cite(<abc>, form: "prose")',
        10,
        'new2024',
        'parenthetical',
      ),
    ).toBe('#cite(<new2024>)');
    expect(
      applyTypstChoice(
        '#cite(<abc>, form: "prose", supplement: [p. 7])',
        10,
        'new2024',
        'parenthetical',
      ),
    ).toBe('#cite(<new2024>, supplement: [p. 7])');
    expect(
      applyTypstChoice(
        '#cite(<abc>, /* style */ form: get-form())',
        10,
        'new2024',
        'intext',
      ),
    ).toBe('#cite(<new2024>, form: "prose")');
    expect(
      applyTypstChoice(
        '#cite(<abc>, supplement: [sec. (a])',
        10,
        'new2024',
        'intext',
      ),
    ).toBe('#cite(<new2024>, form: "prose", supplement: [sec. (a])');
    expect(
      applyTypstChoice(
        '#cite(<abc>, supplement: [sec. (a])',
        10,
        'new2024',
        'parenthetical',
      ),
    ).toBe('#cite(<new2024>, supplement: [sec. (a])');
    expect(
      applyTypstChoice(
        '#cite(<abc>, form: get-form())',
        10,
        'new2024',
        'intext',
      ),
    ).toBe('#cite(<new2024>, form: "prose")');
    expect(
      applyTypstChoice(
        '#cite(<abc>,\n  supplement: [p. 7],\n)',
        10,
        'new2024',
        'intext',
      ),
    ).toBe('#cite(<new2024>, form: "prose",\n  supplement: [p. 7],\n)');
    expect(
      applyTypstChoice(
        '#cite(\n  <abc>,\n  supplement: [p. 7],\n)',
        13,
        'new2024',
        'intext',
      ),
    ).toBe('#cite(\n  <new2024>, form: "prose",\n  supplement: [p. 7],\n)');
    expect(
      citationContext(editor('#cite(<abc\n\nLater paragraph (note).', 10)),
    ).toMatchObject({
      quoteFrom: 0,
      quoteTo: 10,
    });
    expect(applyTypstChoice('See @abc[p. 7]', 8, 'new2024', 'intext')).toBe(
      'See #cite(<new2024>, form: "prose", supplement: [p. 7])',
    );
    expect(applyTypstChoice('See @abc[p.\n7]', 8, 'new2024', 'intext')).toBe(
      'See #cite(<new2024>, form: "prose", supplement: [p.\n7])',
    );
    expect(
      applyTypstChoice('See @abc[p. 7]', 8, 'new2024', 'parenthetical'),
    ).toBe('See @new2024[p. 7]');
    expect(citationContext(editor('#let c = cite(<abc>)', 18))).toMatchObject({
      codeMode: true,
      quoteFrom: 9,
      quoteTo: 20,
    });
    expect(formatTypstCodeCitation('new2024', 'intext', '12')).toBe(
      'cite(<new2024>, form: "prose", supplement: [p. 12])',
    );
    expect(formatTypstCodeCitation('new2024', 'parenthetical')).toBe(
      'cite(<new2024>)',
    );
    expect(applyTypstChoice('#cite(<abc', 10, 'new2024', 'intext')).toBe(
      '#cite(<new2024>, form: "prose")',
    );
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

  test('applies conventional formatting shortcuts in Typst markup and skips code/opaque spans', () => {
    const applyFormat = (state: EditorState, kind: TypstFormatKind) => {
      const spec = formatTypstSelection(state, kind);
      expect(spec).not.toBeNull();
      if (!spec) throw new Error(`Expected format spec for ${kind}`);
      return state.update(spec).state;
    };

    // Selection wrap and toggle off for all formatting kinds.
    for (const [doc, target, kind, expected] of [
      ['hello world', 'world', 'bold', 'hello *world*'],
      ['hello world', 'world', 'italic', 'hello _world_'],
      ['hello world', 'world', 'code', 'hello `world`'],
      ['hello world', 'world', 'strike', 'hello #strike[world]'],
      ['hello world', 'world', 'underline', 'hello #underline[world]'],
      ['hello world', 'world', 'footnote', 'hello #footnote[world]'],
      ['value x', 'x', 'math', 'value $x$'],
      ['foobar', 'bar', 'bold', 'foo#strong[bar]'],
      ['foobar', 'bar', 'italic', 'foo#emph[bar]'],
    ] as const) {
      const from = doc.indexOf(target);
      const to = from + target.length;
      const state = EditorState.create({
        doc,
        selection: EditorSelection.range(from, to),
        extensions: typstExtensions,
      });
      const formatted = applyFormat(state, kind);
      expect(formatted.doc.toString()).toBe(expected);
      const toggled = applyFormat(formatted, kind);
      expect(toggled.doc.toString()).toBe(doc);
      expect(toggled.selection.main).toMatchObject({ anchor: from, head: to });
    }

    // Complete wrapped function spans unwrap when balanced and stay intact when unbalanced.
    expect(
      applyFormat(
        EditorState.create({
          doc: '#strike[a [b] c]',
          selection: EditorSelection.range(0, 16),
          extensions: typstExtensions,
        }),
        'strike',
      ).doc.toString(),
    ).toBe('a [b] c');
    expect(
      applyFormat(
        EditorState.create({
          doc: '#strike[a] and #strike[b]',
          selection: EditorSelection.range(0, 25),
          extensions: typstExtensions,
        }),
        'strike',
      ).doc.toString(),
    ).toBe('#strike[#strike[a] and #strike[b]]');

    // Collapsed cursor on a word toggles bold and italic cleanly in either nesting order.
    let wordState = EditorState.create({
      doc: 'hello world',
      selection: EditorSelection.cursor(8),
      extensions: typstExtensions,
    });
    wordState = applyFormat(wordState, 'italic');
    expect(wordState.doc.toString()).toBe('hello _world_');
    expect(wordState.selection.main.head).toBe(9);
    wordState = applyFormat(wordState, 'bold');
    expect(wordState.doc.toString()).toBe('hello *_world_*');
    expect(wordState.selection.main.head).toBe(10);
    wordState = applyFormat(wordState, 'italic');
    expect(wordState.doc.toString()).toBe('hello *world*');
    expect(wordState.selection.main.head).toBe(9);
    wordState = applyFormat(wordState, 'bold');
    expect(wordState.doc.toString()).toBe('hello world');
    expect(wordState.selection.main.head).toBe(8);

    // Collapsed cursor in empty space inserts an empty delimiter pair and toggles it off.
    for (const [kind, emptyWrapped, caretOffset] of [
      ['bold', '**', 1],
      ['italic', '__', 1],
      ['code', '``', 1],
      ['strike', '#strike[]', 8],
      ['underline', '#underline[]', 11],
    ] as const) {
      const inserted = applyFormat(editor(''), kind);
      expect(inserted.doc.toString()).toBe(emptyWrapped);
      expect(inserted.selection.main.head).toBe(caretOffset);
      const cleared = applyFormat(inserted, kind);
      expect(cleared.doc.toString()).toBe('');
      expect(cleared.selection.main.head).toBe(0);
    }

    // Link insertion handles selected text, selected URL, and empty cursor.
    const textLink = insertTypstLinkSpec(
      EditorState.create({
        doc: 'click here',
        selection: EditorSelection.range(0, 10),
        extensions: typstExtensions,
      }),
    );
    expect(textLink).not.toBeNull();
    if (textLink) {
      const linked = EditorState.create({
        doc: 'click here',
        selection: EditorSelection.range(0, 10),
        extensions: typstExtensions,
      }).update(textLink).state;
      expect(linked.doc.toString()).toBe('#link("https://")[click here]');
      expect(
        linked.sliceDoc(linked.selection.main.from, linked.selection.main.to),
      ).toBe('https://');
    }

    const urlDoc = 'https://example.com/a"b';
    const urlState = EditorState.create({
      doc: urlDoc,
      selection: EditorSelection.range(0, urlDoc.length),
      extensions: typstExtensions,
    });
    const urlSpec = insertTypstLinkSpec(urlState);
    expect(urlSpec).not.toBeNull();
    if (urlSpec) {
      const linkedUrl = urlState.update(urlSpec).state;
      expect(linkedUrl.doc.toString()).toBe(
        '#link("https://example.com/a\\"b")[]',
      );
      expect(linkedUrl.selection.main.head).toBe(
        linkedUrl.doc.toString().length - 1,
      );
    }

    const emptyLinkSpec = insertTypstLinkSpec(editor(''));
    expect(emptyLinkSpec).not.toBeNull();
    if (emptyLinkSpec) {
      const emptyLinked = editor('').update(emptyLinkSpec).state;
      expect(emptyLinked.doc.toString()).toBe('#link("https://")[]');
      expect(
        emptyLinked.sliceDoc(
          emptyLinked.selection.main.from,
          emptyLinked.selection.main.to,
        ),
      ).toBe('https://');
    }

    // Skips code mode, comments, math, raw blocks, and read-only buffers.
    for (const [doc, target] of [
      ['#let n = 1 + 2', '2'],
      ['// comment text', 'text'],
      ['$ x + y $', 'x'],
      ['#text("a string")', 'string'],
    ] as const) {
      const from = doc.indexOf(target);
      const opaqueState = EditorState.create({
        doc,
        selection: EditorSelection.range(from, from + target.length),
        extensions: typstExtensions,
      });
      expect(formatTypstSelection(opaqueState, 'bold')).toBeNull();
      expect(insertTypstLinkSpec(opaqueState)).toBeNull();
    }

    // Keymap exposes all conventional shortcuts and consumes them outside markup without mutating.
    const keymapByKey = new Map(
      typstFormattingKeymap.map((binding) => [binding.key, binding.run]),
    );
    expect([...keymapByKey.keys()]).toEqual([
      'Mod-b',
      'Mod-i',
      'Mod-Shift-x',
      'Mod-u',
      'Mod-e',
      'Mod-`',
      'Mod-k',
    ]);

    const runKey = (initial: EditorState, key: string) => {
      const fakeView = {
        state: initial,
        dispatch(spec: Parameters<EditorState['update']>[0]) {
          fakeView.state = fakeView.state.update(spec).state;
        },
      };
      const handled = Boolean(
        keymapByKey.get(key)?.(fakeView as unknown as EditorView),
      );
      return { handled, state: fakeView.state };
    };

    const codeState = EditorState.create({
      doc: '#let x = 1',
      selection: EditorSelection.cursor(6),
      extensions: typstExtensions,
    });
    const inCode = runKey(codeState, 'Mod-u');
    expect(inCode.handled).toBe(true);
    expect(inCode.state.doc.toString()).toBe('#let x = 1');

    const roState = EditorState.create({
      doc: 'hello',
      selection: EditorSelection.range(0, 5),
      extensions: [EditorState.readOnly.of(true), typstExtensions],
    });
    expect(runKey(roState, 'Mod-b').handled).toBe(false);
    expect(
      toggleTypstFormat('bold')({
        state: roState,
        dispatch() {},
      } as unknown as EditorView),
    ).toBe(false);
    expect(
      insertTypstLink({
        state: roState,
        dispatch() {},
      } as unknown as EditorView),
    ).toBe(false);

    // Never strips delimiters belonging to two separate spans.
    const crossStrikeDoc = '#strike[a] and #strike[b]';
    const crossStrikeFrom = crossStrikeDoc.indexOf('a]');
    const crossStrikeTo = crossStrikeDoc.lastIndexOf(']');
    const crossStrike = applyFormat(
      EditorState.create({
        doc: crossStrikeDoc,
        selection: EditorSelection.range(crossStrikeFrom, crossStrikeTo),
        extensions: typstExtensions,
      }),
      'strike',
    );
    expect(crossStrike.doc.toString()).toBe(
      '#strike[#strike[a] and #strike[b]]',
    );
    const crossBoldDoc = '*a* and *b*';
    const crossBold = applyFormat(
      EditorState.create({
        doc: crossBoldDoc,
        selection: EditorSelection.range(1, crossBoldDoc.length - 1),
        extensions: typstExtensions,
      }),
      'bold',
    );
    expect(crossBold.doc.toString()).not.toBe('a* and *b');
    const crossItalicDoc = '_a_ and _b_';
    const crossItalic = applyFormat(
      EditorState.create({
        doc: crossItalicDoc,
        selection: EditorSelection.range(1, crossItalicDoc.length - 1),
        extensions: typstExtensions,
      }),
      'italic',
    );
    expect(crossItalic.doc.toString()).not.toBe('a_ and _b');
    // Intraword underscore inside an italic span still unwraps cleanly.
    const intrawordItalic = applyFormat(
      EditorState.create({
        doc: '_foo_bar_',
        selection: EditorSelection.range(1, 8),
        extensions: typstExtensions,
      }),
      'italic',
    );
    expect(intrawordItalic.doc.toString()).toBe('foo_bar');

    // Two carets in the same word format once and map both carets cleanly.
    const twoCarets = EditorState.create({
      doc: 'hello',
      selection: EditorSelection.create([
        EditorSelection.cursor(1),
        EditorSelection.cursor(4),
      ]),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        typstExtensions,
      ],
    });
    const boldOnce = applyFormat(twoCarets, 'bold');
    expect(boldOnce.doc.toString()).toBe('*hello*');
    expect(boldOnce.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [2, 2],
      [5, 5],
    ]);
    const unboldOnce = applyFormat(boldOnce, 'bold');
    expect(unboldOnce.doc.toString()).toBe('hello');
    expect(unboldOnce.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [1, 1],
      [4, 4],
    ]);

    // Raw formatting skips selections that end inside a code expression after a closed raw span.
    const rawIntoCodeDoc = 'plain `raw` #let x = 1';
    const rawIntoCodeState = EditorState.create({
      doc: rawIntoCodeDoc,
      selection: EditorSelection.range(0, rawIntoCodeDoc.indexOf(' x')),
      extensions: typstExtensions,
    });
    expect(formatTypstSelection(rawIntoCodeState, 'code')).toBeNull();
    expect(wrapTypstSelection(rawIntoCodeState, '`')).toBeNull();

    // Mod+E round-trips #raw("...") including backticks, quotes, backslashes, and newlines.
    const rawInput = 'a `b` "c" \\d\ne';
    const rawWrapped = applyFormat(
      EditorState.create({
        doc: rawInput,
        selection: EditorSelection.range(0, rawInput.length),
        extensions: typstExtensions,
      }),
      'code',
    );
    expect(rawWrapped.doc.toString()).toBe('#raw("a `b` \\"c\\" \\\\d\\ne")');
    const rawUnwrapped = applyFormat(rawWrapped, 'code');
    expect(rawUnwrapped.doc.toString()).toBe(rawInput);
    expect(
      rawUnwrapped.sliceDoc(
        rawUnwrapped.selection.main.from,
        rawUnwrapped.selection.main.to,
      ),
    ).toBe(rawInput);
    // Fully selected #raw("...") also unwraps, while two separate #raw calls do not.
    expect(
      applyFormat(
        EditorState.create({
          doc: rawWrapped.doc.toString(),
          selection: EditorSelection.range(0, rawWrapped.doc.length),
          extensions: typstExtensions,
        }),
        'code',
      ).doc.toString(),
    ).toBe(rawInput);
    const twoRawDoc = '#raw("a") + #raw("b")';
    expect(
      applyFormat(
        EditorState.create({
          doc: twoRawDoc,
          selection: EditorSelection.range(0, twoRawDoc.length),
          extensions: typstExtensions,
        }),
        'code',
      ).doc.toString(),
    ).toBe('`#raw("a") + #raw("b")`');

    // Caret inside a Typst citation formats the whole @reference rather than splitting it.
    const citeState = EditorState.create({
      doc: 'See @doe2024 here',
      selection: EditorSelection.cursor(8),
      extensions: typstExtensions,
    });
    const boldCite = applyFormat(citeState, 'bold');
    expect(boldCite.doc.toString()).toBe('See *@doe2024* here');
    expect(boldCite.selection.main.head).toBe(9);
    const unboldCite = applyFormat(boldCite, 'bold');
    expect(unboldCite.doc.toString()).toBe('See @doe2024 here');
    expect(unboldCite.selection.main.head).toBe(8);

    // Caret inside a <label> is left untouched instead of breaking the label.
    const labelState = EditorState.create({
      doc: '= Intro <sec-intro>',
      selection: EditorSelection.cursor(12),
      extensions: typstExtensions,
    });
    expect(formatTypstSelection(labelState, 'bold')).toBeNull();

    // Multi-cursor Mod+K links every markup selection and preserves secondary selections.
    const multiLinkState = EditorState.create({
      doc: 'foo and bar // baz',
      selection: EditorSelection.create([
        EditorSelection.range(0, 3),
        EditorSelection.range(8, 11),
        EditorSelection.range(15, 18),
      ]),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        typstExtensions,
      ],
    });
    const multiLinkSpec = insertTypstLinkSpec(multiLinkState);
    expect(multiLinkSpec).not.toBeNull();
    if (multiLinkSpec) {
      const linked = multiLinkState.update(multiLinkSpec).state;
      expect(linked.doc.toString()).toBe(
        '#link("https://")[foo] and #link("https://")[bar] // baz',
      );
      expect(
        linked.selection.ranges.map((r) => linked.sliceDoc(r.from, r.to)),
      ).toEqual(['https://', 'https://', 'baz']);
    }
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

test('quotes and in-text citations use the embedded page label and escape Typst markup', () => {
  const source = { citekey: 'ziegel' } as SourceItem;
  const highlight = {
    anchor: { kind: 'pdf', page: 5, rects: [] },
    text: 'Passage',
  } as SourceHighlight;
  expect(formatHighlightCitation(source, highlight, 'S-[1]')).toBe(
    String.raw`@ziegel[p. S-\[1\]]`,
  );
  expect(formatHighlightCitation(source, highlight, 'S-[1]', 'intext')).toBe(
    String.raw`#cite(<ziegel>, form: "prose", supplement: [p. S-\[1\]])`,
  );
  expect(
    formatHighlightCitation(
      source,
      {
        anchor: {
          kind: 'snapshot',
          sectionIndex: 0,
          quote: { exact: 'Passage', start: 0, end: 7 },
        },
      },
      undefined,
      'intext',
    ),
  ).toBe('#cite(<ziegel>, form: "prose")');
  expect(
    formatHighlightCitation(source, highlight, '5', 'parenthetical', '7'),
  ).toBe('@ziegel[pp. 5–7]');
  expect(formatQuote(source, highlight, 'S-[1]')).toBe(
    String.raw`#quote[Passage] @ziegel[p. S-\[1\]]`,
  );
  expect(formatQuote(source, highlight, 'iv')).toBe(
    '#quote[Passage] @ziegel[p. iv]',
  );
});

const bundled = join(
  import.meta.dir,
  '../resources/tinymist',
  process.platform === 'win32' ? 'tinymist.exe' : 'tinymist',
);
test.skipIf(!existsSync(bundled))(
  'bundled Tinymist compiles generated quotes, in-text citations, and notes',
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
        'S-[1]',
      );
      const inText = formatHighlightCitation(
        source,
        {
          anchor: { kind: 'pdf', page: 3, rects: [] },
        },
        undefined,
        'intext',
      );
      const inTextNoPage = formatHighlightCitation(
        source,
        {
          anchor: {
            kind: 'snapshot',
            sectionIndex: 0,
            quote: { exact: 'x', start: 0, end: 1 },
          },
        },
        undefined,
        'intext',
      );
      const excerpts = noteExcerpts(
        markdown,
        undefined,
        new Set(['ziegel']),
      ).map(({ insertion }) => insertion);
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
          inText,
          inTextNoPage,
          inline,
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

test('note excerpts expand highlight embeds using workspace highlights and omit unresolved markers', () => {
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

test('note excerpts convert known Markdown citations to Typst citations while keeping unknown mentions and link labels escaped', () => {
  const note = String.raw`See [@smith2021, p. S-\[1\]], @smith2021 [p. 4], @smith2021, [@smith2021; @jones2022], [@smith2021](https://example.com), and @unknown.`;
  const excerpts = noteExcerpts(
    note,
    undefined,
    new Set(['smith2021', 'jones2022']),
  );
  expect(excerpts).toEqual([
    {
      text: note,
      insertion: String.raw`See @smith2021[p. S-\[1\]], #cite(<smith2021>, form: "prose", supplement: [p. 4]), #cite(<smith2021>, form: "prose"), @smith2021 @jones2022, #link("https://example.com")[\@smith2021], and \@unknown.`,
    },
  ]);
});

test('Tab leaves an empty citation menu without triggering indentation or cancelling focus traversal', () => {
  for (const shiftKey of [true, false]) {
    let stopped = false;
    const event = {
      key: 'Tab',
      shiftKey,
      stopPropagation() {
        stopped = true;
      },
    } as KeyboardEvent;
    expect(dismissEmptyCitationOnTab(event, false)).toBe(false);
    expect(stopped).toBe(false);
    expect(dismissEmptyCitationOnTab(event, true)).toBe(true);
    expect(stopped).toBe(true);
  }
});

test('selection offsets follow edits immediately and split panes keep independent analyses', () => {
  const state = editor('old').update({
    changes: { from: 0, insert: 'new words ' },
  }).state;
  const selection = typstSelection(
    state.update({ selection: { anchor: 4, head: 9 } }).state,
  );
  expect(selection?.doc.sliceString(selection.from, selection.to)).toBe(
    'words',
  );
  const live = new LiveTypstAnalyses();
  const first = analyzeTypstFile('paper.typ', 'one');
  const second = analyzeTypstFile('paper.typ', 'two words');
  live.set('paper', 'first', first);
  live.set('paper', 'second', second);
  expect(live.get('paper', 'first')).toBe(first);
  expect(live.get('paper')).toBe(second);
  live.delete('paper', 'second');
  expect(live.get('paper')).toBe(first);
  live.delete('paper', 'first');
  expect(live.get('paper')).toBeUndefined();
});

test('counts entire nested headings and resolves label calls with reordered or computed supplements', () => {
  expect(
    analyzeTypstFile('main.typ', '= Results #emph[of] the study\nBody'),
  ).toMatchObject({ words: 1, otherWords: 4 });
  for (const [doc, locator] of [
    ['#cite(supplement: [p. 7], label("paper"))', 'p. 7'],
    ['#cite(<paper>, supplement: [see ) p. 4])', 'see ) p. 4'],
    ['#ref(label("paper"), supplement: pages.at(1))', ''],
    ['#cite(form: "prose", key: <paper>, supplement: dynamic)', ''],
    ['#ref(supplement: "p. 2", target: label("paper"))', 'p. 2'],
  ]) {
    const position = doc.indexOf('paper');
    expect(
      analyzeTypstFile('main.typ', doc).citations.map((c) => c.key),
    ).toEqual(['paper']);
    expect(citationLocatorAt(editor(doc), position)).toEqual({
      citekey: 'paper',
      position,
      locator,
    });
    if (locator)
      expect(citationLocatorAt(editor(doc), doc.indexOf(locator))).toEqual({
        citekey: 'paper',
        position,
        locator,
      });
  }
  const local = '= Local <paper>\n#ref(label("paper"))';
  expect(
    citationLocatorAt(editor(local), local.lastIndexOf('paper')),
  ).toBeNull();
});
