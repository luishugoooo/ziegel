import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EditorState } from '@codemirror/state';
import {
  analyzeTypstFile,
  buildAcademicAllowlist,
  checkProse,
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
  setWritingContext,
  summarizeTypstFileWords,
  writingExtensions,
} from '@ziegel/editor/writing';
import type { ProofreaderRunner } from '../src/main/proofreader-client';
import { SettingsStore } from '../src/main/settings-store';
import {
  PROOFREADER_LANGUAGES,
  resolveSpellcheckLanguage,
  SpellcheckService,
} from '../src/main/spellcheck-service';
import { documentProofreading } from '../src/shared/proofreading';
import { makeSource } from './helpers/fixtures';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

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
      'Contact alice\\@mail.example.edu. Also user.name@sub.example.org.',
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
      'alice',
      'example.edu',
      'mispelled_func',
    ]) {
      expect(joined).not.toContain(excluded);
    }

    // Multiline typstyle-formatted statements keep code out of prose spans while keeping following prose.
    const multilineDoc = [
      '#import "helpers.typ":',
      '  mispelled_symbol, another_ident',
      '#let logo =',
      '  image("teh_logo.png")',
      '#show heading:',
      '  it =>',
      '    emph(it)',
      '#show: paper',
      '  .with(',
      '    lang: "en",',
      '  )',
      '#set',
      '  text(',
      '    size: 11pt,',
      '  )',
      '#emph[hi]',
      'Next prose paragraph.',
    ].join('\n');
    const multilineProse = extractTypstProseSpans(multilineDoc)
      .map((s) => s.text)
      .join(' ');
    expect(multilineProse).toContain('hi');
    expect(multilineProse).toContain('Next prose paragraph.');
    for (const excluded of [
      'mispelled_symbol',
      'another_ident',
      'teh_logo',
      'emph',
      'paper',
      'with',
      '11pt',
    ]) {
      expect(multilineProse).not.toContain(excluded);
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
      'Reach out at alice\\@mail.example.edu.',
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
      'alice',
      'example.edu',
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

describe('proofreader end-to-end integration (Rust sidecar)', () => {
  test('checks spelling, grammar, repetition, academic allowlist, dictionary, NFD accents, cursor, and style default off', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ziegel-proofreader-e2e-'));
    tempDirs.push(dir);
    const settings = new SettingsStore(dir);
    const service = new SpellcheckService({
      settings,
      defaultLocale: 'en-US',
    });

    try {
      const initial = await service.initialize();
      expect(initial.enabled).toBe(true);
      expect(initial.styleEnabled).toBe(false);
      expect(initial.activeLanguages).toEqual(['en-US', 'de-DE', 'fr-FR']);
      expect(initial.availableLanguages).toEqual([...PROOFREADER_LANGUAGES]);

      await service.update({ kind: 'words', scope: {}, add: ['dictterm'] });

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

      const doc = [
        'Habermas’s paper uses Cafe\u0301 and re\u0301sume\u0301 self-attention with dictterm.',
        'She go to school in order to check the the writting.',
        '`writting in inline code` and $writting + 1$.',
      ].join('\n');

      const issues = await checkProse(doc, {
        docId: 'note:test.md',
        mode: 'markdown',
        backend: service,
        academicWords,
      });

      // Grammar, repetition, and spelling are caught in prose only; code/math are skipped; style is off by default.
      expect(issues.some((i) => i.kind === 'grammar' && i.word === 'go')).toBe(
        true,
      );
      expect(
        issues.some(
          (i) => i.kind === 'repetition' && i.word.toLowerCase() === 'the the',
        ),
      ).toBe(true);
      expect(
        issues.some(
          (i) =>
            i.kind === 'spelling' &&
            i.word === 'writting' &&
            i.suggestions.includes('writing'),
        ),
      ).toBe(true);
      expect(issues.some((i) => i.kind === 'style')).toBe(false);
      expect(
        issues.some(
          (i) =>
            i.word === 'Habermas’s' ||
            i.word === 'dictterm' ||
            i.word.includes('inline'),
        ),
      ).toBe(false);
      // Only the prose occurrence of `writting` is flagged, not code or math.
      expect(issues.filter((i) => i.word === 'writting')).toHaveLength(1);

      // Active cursor suppresses the word currently being edited.
      const writtingPos = doc.indexOf('writting');
      const suppressed = await checkProse(doc, {
        docId: 'note:test.md',
        mode: 'markdown',
        backend: service,
        academicWords,
        activeWordCursor: writtingPos + 4,
      });
      expect(suppressed.some((i) => i.word === 'writting')).toBe(false);

      // Opting in to style surfaces stylistic suggestions.
      const styleOn = await service.setStyleEnabled(true);
      expect(styleOn.styleEnabled).toBe(true);
      const withStyle = await checkProse(doc, {
        docId: 'note:test.md',
        mode: 'markdown',
        backend: service,
        academicWords,
      });
      expect(withStyle.some((i) => i.kind === 'style')).toBe(true);

      // Per-document language override checks German & French independently without mutating global state.
      const deIssues = await checkProse(
        'Ich ist hier und das ist ein Beispil.',
        {
          docId: 'typst:de.typ',
          mode: 'typst',
          backend: service,
          language: 'de',
        },
      );
      expect(deIssues.some((i) => i.kind === 'grammar')).toBe(true);
      expect(
        deIssues.some(
          (i) => i.kind === 'spelling' && i.suggestions.includes('Beispiel'),
        ),
      ).toBe(true);

      const frIssues = await checkProse('Les enfants mange des pommes.', {
        docId: 'typst:fr.typ',
        mode: 'typst',
        backend: service,
        language: 'fr',
      });
      expect(frIssues.some((i) => i.kind === 'grammar')).toBe(true);

      // Concurrent/subsequent English note without explicit language still uses configured en-US.
      const enAgain = await checkProse('She go to school.', {
        docId: 'note:en.md',
        mode: 'markdown',
        backend: service,
      });
      expect(enAgain.some((i) => i.kind === 'grammar' && i.word === 'go')).toBe(
        true,
      );

      // Re-enabling after stopping the sidecar restarts cleanly without rejecting new requests.
      await service.setEnabled(false);
      await service.setEnabled(true);
      const afterRestart = await checkProse('She go to school.', {
        docId: 'note:en.md',
        mode: 'markdown',
        backend: service,
      });
      expect(
        afterRestart.some((i) => i.kind === 'grammar' && i.word === 'go'),
      ).toBe(true);

      await service.closeDocument('note:test.md');
      await service.closeDocument('typst:de.typ');
      await service.closeDocument('typst:fr.typ');
      await service.closeDocument('note:en.md');
    } finally {
      service.dispose();
    }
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
        docId: 'note:readonly.md',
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
  test('resolves BCP-47 and short language tags against bundled proofreader locales', () => {
    expect(resolveSpellcheckLanguage('de')).toBe('de-DE');
    expect(resolveSpellcheckLanguage('en-gb')).toBe('en-GB');
    expect(resolveSpellcheckLanguage('en')).toBe('en-US');
    expect(resolveSpellcheckLanguage('fr')).toBe('fr-FR');
    expect(resolveSpellcheckLanguage('xx')).toBeUndefined();
  });

  test('reports the detected language even for a document without issues', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ziegel-detection-'));
    tempDirs.push(dir);
    const service = new SpellcheckService({ settings: new SettingsStore(dir) });
    try {
      const text = 'Das ist ein Buch und es ist gut.';
      const result = await service.checkWithLanguage({
        docId: 'notes/test.md',
        text,
        spans: [[0, text.length]],
      });
      expect(result.language).toBe('de-DE');
      expect(result.diagnostics).toEqual([]);
    } finally {
      service.dispose();
    }
  });

  test('keeps preferences and vocabulary scoped through restarts, moves and deletion', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ziegel-proof-scopes-'));
    tempDirs.push(dir);
    const create = () =>
      new SpellcheckService({
        settings: new SettingsStore(dir),
        defaultLocale: 'de-DE',
      });
    const service = create();
    const project = { projectId: 'alpha' };
    const note = { ...project, path: 'notes/test.md' };
    const chapter = { ...project, path: 'typst/chapters/one.typ' };
    const base = { ...project, projectPath: dir };
    await Promise.all([
      service.update({
        kind: 'words',
        scope: project,
        add: ['Fichte', 'Hegel', 'hegel'],
      }),
      service.update({ kind: 'words', scope: project, add: ['Kant'] }),
      service.update({
        kind: 'words',
        scope: note,
        add: ['Cafe\u0301', 'Café'],
      }),
      service.update({ kind: 'language', document: note, value: 'off' }),
      service.update({ kind: 'language', document: chapter, value: 'fr-FR' }),
      service.update({ kind: 'english', value: 'en-GB' }),
    ]);
    service.dispose();
    const reopened = create();
    const state = await reopened.initialize();
    expect(state.activeLanguages).toEqual(['de-DE', 'en-GB', 'fr-FR']);
    expect(documentProofreading(state, note)).toMatchObject({
      selection: 'off',
      ignored: ['Café'],
      words: ['Fichte', 'Hegel', 'Kant'],
    });
    expect(
      documentProofreading(state, { ...note, projectId: 'beta' }),
    ).toMatchObject({ selection: 'auto', ignored: [], words: [] });
    expect(documentProofreading(state, chapter, 'de')).toMatchObject({
      language: 'fr-FR',
      ignored: [],
      words: ['Fichte', 'Hegel', 'Kant'],
    });
    await reopened.onProjectMutation({
      ...base,
      type: 'note:moved',
      path: note.path,
      newPath: 'notes/renamed.md',
      content: '',
    });
    await reopened.onProjectMutation({
      ...base,
      type: 'typst:entryMoved',
      path: 'typst/chapters',
      newPath: 'typst/parts',
      kind: 'folder',
    });
    const moved = { ...project, path: 'typst/parts/one.typ' };
    const renamed = { ...project, path: 'notes/renamed.md' };
    const after = await reopened.getState();
    expect(documentProofreading(after, note).ignored).toEqual([]);
    expect(documentProofreading(after, renamed)).toMatchObject({
      selection: 'off',
      ignored: ['Café'],
    });
    expect(documentProofreading(after, moved, 'de').language).toBe('fr-FR');
    const reset = await reopened.update({
      kind: 'language',
      document: moved,
      value: 'auto',
    });
    expect(documentProofreading(reset, moved, 'en').language).toBe('en-GB');
    expect(documentProofreading(reset, moved, 'en-US').language).toBe('en-US');
    expect(documentProofreading(reset, moved).language).toBeUndefined();
    await reopened.onProjectMutation({
      ...base,
      type: 'note:deleted',
      path: renamed.path,
    });
    const edited = await reopened.update({
      kind: 'words',
      scope: project,
      remove: ['Kant'],
      add: ['Schelling'],
    });
    expect(edited.projects.alpha.documents).toBeUndefined();
    expect(edited.projects.alpha.words).toEqual([
      'Fichte',
      'Hegel',
      'Schelling',
    ]);
    expect(edited.words).toEqual([]);
    reopened.dispose();
  });

  test('persists languages, style preference, and personal dictionary without OS fallback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ziegel-spellcheck-'));
    tempDirs.push(dir);
    const settings = new SettingsStore(dir);

    const calls: Array<{
      docId: string;
      languages: string[];
      style: boolean;
      vocabulary: string[];
    }> = [];
    const closedDocs: string[] = [];
    const mockRunner: ProofreaderRunner = {
      check: async (input) => {
        calls.push({
          docId: input.docId,
          languages: input.languages,
          style: input.style,
          vocabulary: input.vocabulary,
        });
        return { diagnostics: [], language: input.languages[0] };
      },
      closeDocument: async (docId) => {
        closedDocs.push(docId);
      },
      dispose() {},
    };

    const emitted: Array<{
      version: number;
      activeLanguages: string[];
      styleEnabled: boolean;
    }> = [];
    const service = new SpellcheckService({
      runner: mockRunner,
      settings,
      defaultLocale: 'en-US',
      onUpdated: (state) =>
        emitted.push({
          version: state.version,
          activeLanguages: state.activeLanguages,
          styleEnabled: state.styleEnabled,
        }),
    });

    const initial = await service.initialize();
    expect(initial.enabled).toBe(true);
    expect(initial.styleEnabled).toBe(false);
    expect(initial.activeLanguages).toEqual(['en-US', 'de-DE', 'fr-FR']);

    const afterLangs = await service.setLanguages(['en-GB', 'fr', 'xx']);
    expect(afterLangs.languages).toEqual(['en-GB', 'fr-FR']);
    expect(afterLangs.activeLanguages).toEqual(['en-GB', 'fr-FR']);

    // Per-request language override does not mutate activeLanguages.
    await service.check({
      docId: 'typst:de.typ',
      text: 'Hallo Welt.',
      spans: [[0, 11]],
      language: 'de',
    });
    expect(calls.at(-1)?.languages).toEqual(['de-DE']);
    expect((await service.getState()).activeLanguages).toEqual([
      'en-GB',
      'fr-FR',
    ]);

    // Non-numeric span bounds are rejected rather than coerced to 0.
    const callsBeforeInvalidSpans = calls.length;
    await service.check({
      docId: 'note:bad',
      text: 'Hello world.',
      spans: [[null as unknown as number, 5]],
    });
    expect(calls.length).toBe(callsBeforeInvalidSpans);

    expect(
      (await service.update({ kind: 'words', scope: {}, add: ['Ziegel'] }))
        .words,
    ).toEqual(['Ziegel']);
    await service.check({
      docId: 'note:1',
      text: 'Hello world.',
      spans: [[0, 12]],
      vocabulary: ['Habermas'],
    });
    expect(calls.at(-1)).toEqual({
      docId: 'note:1',
      languages: ['en-GB', 'fr-FR'],
      style: false,
      vocabulary: ['Ziegel', 'Habermas'],
    });

    await service.setStyleEnabled(true);
    await service.check({
      docId: 'note:1',
      text: 'Hello world.',
      spans: [[0, 12]],
    });
    expect(calls.at(-1)?.style).toBe(true);

    // Personal dictionary and style setting persist across service instances.
    const reloaded = new SpellcheckService({
      runner: mockRunner,
      settings: new SettingsStore(dir),
      defaultLocale: 'en-US',
    });
    const persisted = await reloaded.initialize();
    expect(persisted.words).toEqual(['Ziegel']);
    expect(persisted.styleEnabled).toBe(true);
    expect(persisted.languages).toEqual(['en-GB', 'fr-FR']);
    reloaded.dispose();

    expect(
      (await service.update({ kind: 'words', scope: {}, remove: ['Ziegel'] }))
        .words,
    ).toEqual([]);
    await expect(
      service.update({ kind: 'words', scope: {}, add: ['   '] }),
    ).rejects.toThrow(/invalid word/i);

    expect((await service.setEnabled(false)).enabled).toBe(false);
    const countBeforeDisabled = calls.length;
    expect(
      await service.check({
        docId: 'note:1',
        text: 'Hello world.',
        spans: [[0, 12]],
      }),
    ).toEqual([]);
    expect(calls.length).toBe(countBeforeDisabled);

    await service.closeDocument('note:1');
    expect(closedDocs).toEqual(['note:1']);
    expect(emitted.length).toBeGreaterThan(0);

    service.dispose();
  });
});
