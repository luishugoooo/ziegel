import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EditorState } from '@codemirror/state';
import {
  analyzeProse,
  analyzeTypstFile,
  buildAcademicAllowlist,
  computeTypstWordStats,
  countTypstSelectedWords,
  countTypstSelectionWords,
  countWordsInText,
  extractMarkdownProseSpans,
  extractTypstIncludes,
  extractTypstProseSpans,
  formatWordCountLabel,
  formatWordCountTooltip,
  resolveTypstDocumentGraph,
  type SpellcheckBackend,
  setWritingContext,
  summarizeTypstFileWords,
  writingExtensions,
} from '@ziegel/editor/writing';
import { SettingsStore } from '../src/main/settings-store';
import {
  resolveSpellcheckLanguage,
  SpellcheckService,
  type SpellcheckSession,
} from '../src/main/spellcheck-service';
import { makeSource } from './helpers/fixtures';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function createMockBackend(knownWords: string[]): SpellcheckBackend {
  const dict = new Set(knownWords.map((w) => w.normalize('NFC').toLowerCase()));
  return {
    isWordMisspelled: (word) => !dict.has(word.normalize('NFC').toLowerCase()),
    getWordSuggestions: (word) =>
      dict.has(word.normalize('NFC').toLowerCase()) ? [] : ['fixed'],
  };
}

describe('prose extraction and Typst multi-file word count', () => {
  test('extracts Typst prose via typstLanguage while skipping code, math, raw, comments, refs, and URLs', () => {
    const doc = [
      '#set page(paper: "a4")',
      '#set text(font: "Inter", lang: "en")',
      '#import "@preview/charged-ieee:0.1.4": ieee',
      '// line comment with teh typo',
      '/* block /* nested */ comment with writting */',
      '= Introduction',
      'This is *bold* and _italic_ prose with @habermas1981, #myvar, and <sec-intro>.',
      'Inline math $alpha + beta = gamma$ and raw `let foo = bar` are skipped.',
      '#quote[Quoted content inside brackets] and https://example.org/foo.',
      '#figure(caption: [Caption words here])[',
      '  ```python',
      '  def mispelled_func(): pass',
      '  ```',
      ']',
    ].join('\n');

    const joined = extractTypstProseSpans(doc)
      .map((s) => s.text)
      .join(' ');

    expect(joined).toContain('Introduction');
    expect(joined).toContain('bold');
    expect(joined).toContain('italic');
    expect(joined).toContain('Quoted content inside brackets');
    expect(joined).toContain('Caption words here');

    for (const excluded of [
      'paper',
      'Inter',
      'charged-ieee',
      'teh',
      'writting',
      'habermas1981',
      'myvar',
      'sec-intro',
      'alpha',
      'foo',
      'example.org',
      'mispelled_func',
    ]) {
      expect(joined).not.toContain(excluded);
    }
  });

  test('extracts Markdown prose skipping frontmatter, code, URLs, LinkTitle, math, citations, and highlight quotes', () => {
    const doc = [
      '---',
      'title: Frontmatter ignored',
      '---',
      '# Research Notes',
      '',
      'See [the paper](https://example.org/mispelled "teh title") by @habermas1981.',
      '',
      '```ts',
      'const writting = 1;',
      '```',
      '',
      'Inline `teh_code` and $x + y$ are ignored.',
      '',
      '![[hl:hl-1]]',
      '',
      'My own editable coment here.',
    ].join('\n');

    const joined = extractMarkdownProseSpans(doc)
      .map((s) => s.text)
      .join(' ');
    expect(joined).toContain('Research Notes');
    expect(joined).toContain('the paper');
    expect(joined).toContain('My own editable coment here.');
    for (const excluded of [
      'Frontmatter',
      'https://example.org',
      'teh title',
      'habermas1981',
      'writting',
      'teh_code',
      'hl-1',
    ]) {
      expect(joined).not.toContain(excluded);
    }
  });

  test('resolves multi-file Typst #include / #import graphs (with comments, math guard, project-root paths) and per-file tooltips', () => {
    const files = new Map<string, string>([
      [
        'typst/main.typ',
        [
          '#set text(lang: "de")',
          '#import "@preview/algo:0.1.0": algo',
          '#include /* chapter */ "chapters/intro.typ"',
          '#import "/typst/chapters/methods.typ": summary',
          'Math $ #include "unrelated.typ" $ ignored.',
          '= Title',
          'Two words.',
        ].join('\n'),
      ],
      [
        'typst/chapters/intro.typ',
        '// #include "other.typ"\n= Intro\nOne two three.\n#include "nested.typ"',
      ],
      ['typst/chapters/nested.typ', 'Four five.'],
      ['typst/chapters/methods.typ', '#let summary() = [Six seven eight.]'],
      ['typst/unrelated.typ', 'Should not be counted here.'],
    ]);

    const mainDoc = files.get('typst/main.typ') ?? '';
    expect(
      extractTypstIncludes('typst/main.typ', mainDoc, new Set(files.keys())),
    ).toEqual(['typst/chapters/intro.typ']);
    expect(analyzeTypstFile('typst/main.typ', mainDoc).imports).toEqual([
      'typst/chapters/methods.typ',
    ]);

    const includes = new Map(
      [...files].map(([path, text]) => [
        path,
        extractTypstIncludes(path, text, new Set(files.keys())),
      ]),
    );
    const fromMain = resolveTypstDocumentGraph('typst/main.typ', includes);
    expect(fromMain.root).toBe('typst/main.typ');
    expect(fromMain.files).toEqual([
      'typst/main.typ',
      'typst/chapters/intro.typ',
      'typst/chapters/nested.typ',
    ]);

    const fromChapter = resolveTypstDocumentGraph(
      'typst/chapters/nested.typ',
      includes,
    );
    expect(fromChapter.root).toBe('typst/main.typ');
    expect(fromChapter.files).toEqual(fromMain.files);

    expect(resolveTypstDocumentGraph('typst/unrelated.typ', includes)).toEqual({
      root: 'typst/unrelated.typ',
      files: ['typst/unrelated.typ'],
    });

    const analyses = new Map(
      fromMain.files.map((path) => [
        path,
        analyzeTypstFile(path, files.get(path) ?? ''),
      ]),
    );
    const perFile = fromMain.files.map((path) =>
      summarizeTypstFileWords(
        path,
        analyses.get(path) ?? { words: 0, otherWords: 0, citations: [] },
      ),
    );
    const stats = computeTypstWordStats('typst/main.typ', perFile[0], perFile);
    expect(stats.fileWords).toBe(4); // Math ignored Two words (Title is in other)
    expect(stats.words).toBe(9); // 4 + 3 + 2
    expect(stats.otherWords).toBe(2); // Title + Intro
    expect(stats.citationWords).toBe(0);
    expect(stats.totalWords).toBe(11);
    expect(formatWordCountLabel(stats)).toBe('9 words');
    const tooltip = formatWordCountTooltip(stats);
    expect(tooltip).toContain('9 words (3 files)');
    expect(tooltip).toContain('Body text: 9');
    expect(tooltip).toContain('Citations: 0');
    expect(tooltip).toContain('Other: 2');
    expect(tooltip).toContain('Total: 11');
    expect(tooltip).toContain('main.typ: 4');
    expect(tooltip).toContain('chapters/intro.typ: 3');
    expect(tooltip).toContain('chapters/nested.typ: 2');
    expect(tooltip).not.toContain('methods.typ');

    // Selection + compounds + decomposed accents + CJK.
    expect(countWordsInText("state-of-the-art model doesn't fail")).toBe(4);
    expect(countWordsInText('Cafe\u0301 and re\u0301sume\u0301')).toBe(3);
    expect(countWordsInText('日本語のテスト')).toBeGreaterThanOrEqual(2);
    const selStart = mainDoc.indexOf('Two');
    const selEnd = mainDoc.indexOf('words') + 'words'.length;
    const selBreakdown = countTypstSelectionWords(mainDoc, {
      from: selStart,
      to: selEnd,
    });
    expect(
      countTypstSelectedWords(mainDoc, { from: selStart, to: selEnd }),
    ).toBe(2);
    const withSel = computeTypstWordStats(
      'typst/main.typ',
      perFile[0],
      perFile,
      selBreakdown,
    );
    expect(formatWordCountLabel(withSel)).toBe('2 / 9 words');
    expect(formatWordCountTooltip(withSel)).toContain('2 selected · 9 words');
  });

  test('breaks down Typst body text, estimated citations, and other elements conservatively', () => {
    const sources = [
      makeSource('s-1', {
        citekey: 'habermas1981',
        type: 'book',
        title: 'Theory of Communicative Action',
        authors: [{ kind: 'person', first: 'Jürgen', last: 'Habermas' }],
        year: '1981',
      }),
      makeSource('s-2', {
        citekey: 'hl1971',
        type: 'book',
        title: 'Theorie der Gesellschaft',
        authors: [
          { kind: 'person', first: 'Jürgen', last: 'Habermas' },
          { kind: 'person', first: 'Niklas', last: 'Luhmann' },
        ],
        year: '1971',
      }),
      makeSource('s-3', {
        citekey: 'smith2020',
        type: 'article',
        title: 'Multi-Author Paper',
        authors: [
          { kind: 'person', first: 'Alice', last: 'Smith' },
          { kind: 'person', first: 'Bob', last: 'Jones' },
          { kind: 'person', first: 'Carol', last: 'Brown' },
        ],
        year: '2020',
      }),
    ];
    const sourcesByCitekey = new Map(sources.map((s) => [s.citekey, s]));

    const doc = [
      '#set page(paper: "a4", header: align(right)[Running Header], footer: "Draft Footer")',
      '#set heading(numbering: "1.1", supplement: [Ch.])',
      '#show heading: it => [Chapter #it.body]',
      '#show: project.with(title: [Paper Title], abstract: [Abstract body.])',
      '= Introduction <sec-intro>',
      '#heading(level: 2)[Second Heading]',
      'Pure body text citing @habermas1981[p. 42] and #cite(<hl1971>, form: "prose").',
      'See @sec-intro, @fig-1, and #ref(<sec-intro>, supplement: [Sec.]) plus @smith2020 and @unknown2024[p. 5].',
      '#quote(attribution: [Max Weber])[Quoted body sentence.]',
      '#quote(attribution: <habermas1981>)[Second quote.]',
      '#footnote[Footnote prose with @habermas1981 and item 1) inside.]',
      '#figure(caption: [Caption text with 1) parens])[',
      '  #table(columns: 2, [Col A], "Col B", [Cell one], "Cell two")',
      ']',
      '#outline(title: [Table of Contents])',
      '#bibliography("references.bib")',
      '#raw("ignored raw words")',
    ].join('\n');

    const analysis = analyzeTypstFile('typst/main.typ', doc);
    const documentLabels = new Set(analysis.labels);
    expect(documentLabels.has('sec-intro')).toBe(true);

    const fileCount = summarizeTypstFileWords(
      'typst/main.typ',
      analysis,
      sourcesByCitekey,
      documentLabels,
    );

    // Body text:
    // - abstract: "Abstract body" (2)
    // - "Pure body text citing and" (5)
    // - "See and plus and" (4)
    // - quote 1 body: "Quoted body sentence" (3)
    // - quote 2 body: "Second quote" (2)
    // Total body = 16
    expect(fileCount.words).toBe(16);

    // Citations (6 resolved; @sec-intro, @fig-1, #ref excluded):
    // 1. @habermas1981[p. 42] -> "(Habermas, 1981)" (2) + "p. 42" (2) = 4
    // 2. #cite(<hl1971>, form: "prose") -> "Habermas and Luhmann (1971)" = 4
    // 3. @smith2020 -> "(Smith et al., 2020)" = 4
    // 4. @unknown2024[p. 5] -> fallback (2) + "p. 5" (2) = 4
    // 5. #quote(attribution: <habermas1981>) -> "(Habermas, 1981)" = 2
    // 6. @habermas1981 inside footnote -> "(Habermas, 1981)" = 2
    // Total citationWords = 20, citationCount = 6
    expect(fileCount.citationCount).toBe(6);
    expect(fileCount.citationWords).toBe(20);

    // Other:
    // - header: "Running Header" (2)
    // - footer: "Draft Footer" (2)
    // - template title: "Paper Title" (2)
    // - "= Introduction": "Introduction" (1)
    // - "#heading(level: 2)[Second Heading]": "Second Heading" (2)
    // - quote attribution: "Max Weber" (2)
    // - footnote: "Footnote prose with and item 1 inside" (7)
    // - figure caption: "Caption text with 1 parens" (5)
    // - table: "Col A" (2) + "Col B" (2) + "Cell one" (2) + "Cell two" (2) = 8
    // - outline title: "Table of Contents" (3)
    // Total other = 34
    expect(fileCount.otherWords).toBe(34);
    expect(fileCount.totalWords).toBe(16 + 20 + 34);

    const stats = computeTypstWordStats('typst/main.typ', fileCount, [
      fileCount,
    ]);
    // Default label is always conservative body text only.
    expect(formatWordCountLabel(stats)).toBe('16 words');
    const tooltip = formatWordCountTooltip(stats);
    expect(tooltip).toContain('Body text: 16');
    expect(tooltip).toContain('Citations (6): ~20');
    expect(tooltip).toContain('Other: 34');
    expect(tooltip).toContain('Total: ~70');

    // Selection spanning a heading, body text, and a citation breaks down cleanly.
    const selFrom = doc.indexOf('= Introduction');
    const selTo = doc.indexOf('form: "prose").') + 'form: "prose").'.length;
    const sel = countTypstSelectionWords(
      doc,
      { from: selFrom, to: selTo },
      sourcesByCitekey,
      documentLabels,
    );
    expect(sel.words).toBe(5);
    expect(sel.citationCount).toBe(2);
    expect(sel.citationWords).toBe(8);
    expect(sel.otherWords).toBe(3); // Introduction + Second Heading
    expect(sel.totalWords).toBe(16);
  });

  test('counts rewritten references only for unshadowed bibliography keys', () => {
    const doc = 'See #ref(<paper->, supplement: [p. 4]) and #ref(<other>).';
    const analysis = analyzeTypstFile('main.typ', doc);
    const sources = new Map([
      ['paper-', makeSource('s', { citekey: 'paper-' })],
    ]);
    const count = (labels: string[]) =>
      summarizeTypstFileWords('main.typ', analysis, sources, new Set(labels));
    expect(count([]).citationCount).toBe(1);
    expect(count(['paper-']).citationCount).toBe(0);
    expect(analysis.citations[0]?.supplementWords).toBe(2);
    expect(analysis.words).toBe(2);
    expect(analyzeTypstFile('main.typ', 'See @paper[see $]$ p. 4]').words).toBe(
      1,
    );
  });

  test('distinguishes cross-file <label> definitions from citations across included files', () => {
    const main = 'See @custom-anchor and @habermas1981.\n#include "ch.typ"';
    const ch = '= Chapter <custom-anchor>\nBody text.';
    const mainAnalysis = analyzeTypstFile('typst/main.typ', main);
    const chAnalysis = analyzeTypstFile('typst/ch.typ', ch);
    const labels = new Set([...mainAnalysis.labels, ...chAnalysis.labels]);
    const sourcesByCitekey = new Map([
      [
        'habermas1981',
        makeSource('s-1', {
          citekey: 'habermas1981',
          type: 'book',
          title: 'Book',
          authors: [{ kind: 'person', first: 'Jürgen', last: 'Habermas' }],
          year: '1981',
        }),
      ],
    ]);

    const mainSummary = summarizeTypstFileWords(
      'typst/main.typ',
      mainAnalysis,
      sourcesByCitekey,
      labels,
    );
    expect(mainSummary.words).toBe(2); // See and
    expect(mainSummary.citationCount).toBe(1); // only @habermas1981, not @custom-anchor
    expect(mainSummary.citationWords).toBe(2);
  });
});

describe('spellcheck and repeated-word checks', () => {
  test('flags typos while respecting academic allowlist, dictionary, compounds, NFD accents, and active cursor', () => {
    const backend = createMockBackend([
      'the',
      'paper',
      'uses',
      'self',
      'attention',
      'for',
      'with',
      'also',
      'and',
      'customterm',
      'café',
      'résumé',
    ]);
    const academicWords = buildAcademicAllowlist([
      makeSource('src-1', {
        citekey: 'habermas1981',
        type: 'book',
        title: 'Theory of Communicative Action',
        authors: [
          { kind: 'person', first: 'Jürgen', last: 'Habermas' },
          { kind: 'person', first: 'Claude', last: 'Lévi-Strauss' },
        ],
        year: '1981',
        abstract: undefined,
      }),
    ]);

    const doc =
      'Habermas’s paper uses Cafe\u0301 and re\u0301sume\u0301 self-attention and self-atention for PDFs with CodeMirror (cf. Fig. 1, COVID-19). Also writting and customterm and dictterm.';
    const issues = analyzeProse(doc, {
      mode: 'markdown',
      spellcheck: backend,
      academicWords,
      dictionaryWords: new Set(['dictterm']),
    });

    expect(issues.map((i) => i.word)).toEqual(['atention', 'writting']);
    expect(doc.slice(issues[0].from, issues[0].to)).toBe('atention');

    const suppressed = analyzeProse(doc, {
      mode: 'markdown',
      spellcheck: backend,
      academicWords,
      dictionaryWords: new Set(['dictterm']),
      activeWordCursor: doc.indexOf('writting') + 4,
    });
    expect(suppressed.map((i) => i.word)).toEqual(['atention']);
  });

  test('flags repeated complete words across spaces or single line breaks, ignores compounds and paragraph breaks', () => {
    const doc = [
      'We saw the the result , and  we we-like that that idea : really ?',
      'Line wrap the',
      'the next line.',
      '',
      'next',
      '',
      'next paragraph.',
    ].join('\n');
    const issues = analyzeProse(doc, { mode: 'markdown' });
    expect(
      issues.map((i) => ({
        kind: i.kind,
        word: i.word,
        replacement: i.replacement,
      })),
    ).toEqual([
      { kind: 'repeated-word', word: 'the the', replacement: 'the' },
      { kind: 'repeated-word', word: 'the\nthe', replacement: 'the' },
    ]);
  });

  test('writingExtensions drops touched issues on edits and respects readOnly state', () => {
    const ext = writingExtensions('markdown');
    let state = EditorState.create({
      doc: 'teh world',
      extensions: [ext, EditorState.readOnly.of(true)],
    });
    state = state.update({
      effects: setWritingContext.of({
        mode: 'markdown',
        enabled: true,
        revision: 1,
        dictionaryWords: new Set(),
        academicWords: new Set(),
        ignoredWords: new Set(),
      }),
    }).state;
    expect(state.readOnly).toBe(true);
  });
});

describe('SpellcheckService', () => {
  test('resolves BCP-47 and short language tags', () => {
    const available = ['de-DE', 'en-GB', 'en-US', 'fr-FR', 'pt-BR'];
    expect(resolveSpellcheckLanguage('de', available)).toBe('de-DE');
    expect(resolveSpellcheckLanguage('en-gb', available)).toBe('en-GB');
    expect(resolveSpellcheckLanguage('en', available)).toBe('en-US');
    expect(resolveSpellcheckLanguage('pt', available)).toBe('pt-BR');
    expect(resolveSpellcheckLanguage('xx', available)).toBeUndefined();
  });

  test('replaces active language per document, versions snapshots, and surfaces dictionary errors', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ziegel-spellcheck-'));
    tempDirs.push(dir);
    const settings = new SettingsStore(dir);

    let enabled = true;
    let activeLanguages: string[] = [];
    const words = new Set<string>();
    const listeners: Array<(_event: unknown, lang: string) => void> = [];
    let failAdd = false;
    let pauseDictionaryRead = false;
    const dictionaryReadStarted = Promise.withResolvers<void>();
    const releaseDictionaryRead = Promise.withResolvers<void>();

    const mockSession: SpellcheckSession = {
      availableSpellCheckerLanguages: ['de-DE', 'en-GB', 'en-US', 'fr-FR'],
      setSpellCheckerEnabled: (next) => {
        enabled = next;
      },
      getSpellCheckerLanguages: () => [...activeLanguages],
      setSpellCheckerLanguages: (langs) => {
        activeLanguages = [...langs];
      },
      listWordsInSpellCheckerDictionary: async () => {
        if (pauseDictionaryRead) {
          pauseDictionaryRead = false;
          dictionaryReadStarted.resolve();
          await releaseDictionaryRead.promise;
        }
        return Array.from(words);
      },
      addWordToSpellCheckerDictionary: (word) => {
        if (failAdd) return false;
        words.add(word);
        return true;
      },
      removeWordFromSpellCheckerDictionary: (word) => words.delete(word),
      on: (_event, listener) => {
        listeners.push(listener);
      },
      off: (_event, listener) => {
        const idx = listeners.indexOf(listener);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    };

    const emitted: Array<{ version: number; activeLanguages: string[] }> = [];
    const service = new SpellcheckService({
      session: mockSession,
      settings,
      platform: 'linux',
      defaultLocale: 'en-US',
      onUpdated: (state) =>
        emitted.push({
          version: state.version,
          activeLanguages: state.activeLanguages,
        }),
    });

    const initial = await service.initialize();
    expect(initial.enabled).toBe(true);
    expect(initial.activeLanguages).toEqual(['en-US']);

    const afterLangs = await service.setLanguages(['en-GB', 'fr']);
    expect(afterLangs.languages).toEqual(['en-GB', 'fr-FR']);
    expect(afterLangs.activeLanguages).toEqual(['en-GB', 'fr-FR']);

    // Out-of-order dictionary read on earlier call cannot emit stale snapshot after newer one.
    pauseDictionaryRead = true;
    const earlier = service.setDocumentLanguage('de');
    await dictionaryReadStarted.promise;
    const s2 = await service
      .setDocumentLanguage('fr')
      .finally(releaseDictionaryRead.resolve);
    const s1 = await earlier;
    expect(s2.version).toBeGreaterThan(s1.version);
    expect(emitted.at(-1)?.activeLanguages).toEqual(['fr-FR']);

    const afterClear = await service.setDocumentLanguage(null);
    expect(afterClear.activeLanguages).toEqual(['en-GB', 'fr-FR']);

    expect((await service.addWord('Ziegel')).words).toEqual(['Ziegel']);
    expect((await service.removeWord('Ziegel')).words).toEqual([]);

    // Dictionary add failure surfaces an error instead of failing silently.
    failAdd = true;
    await expect(service.addWord('Unsaveable')).rejects.toThrow(
      /Could not add/,
    );
    failAdd = false;

    expect((await service.setEnabled(false)).enabled).toBe(false);
    expect(enabled).toBe(false);

    const before = emitted.length;
    for (const listener of listeners) listener({}, 'de-DE');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(emitted.length).toBeGreaterThan(before);

    service.dispose();
  });
});
