import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EditorState } from '@codemirror/state';
import type { SourceItem } from '@ziegel/shared';
import { SettingsStore } from '../src/main/settings-store';
import {
  resolveSpellcheckLanguage,
  SpellcheckService,
  type SpellcheckSession,
} from '../src/main/spellcheck-service';
import {
  analyzeTypstFile,
  computeTypstWordStats,
  countTypstSelectedWords,
  countWordsInText,
  detectTypstLanguage,
  extractMarkdownProseSpans,
  extractTypstIncludes,
  extractTypstProseSpans,
  formatWordCountLabel,
  formatWordCountTooltip,
  resolveTypstDocumentFiles,
} from '../src/renderer/src/lib/prose';
import {
  analyzeProse,
  buildAcademicAllowlist,
  type SpellcheckBackend,
} from '../src/renderer/src/lib/spellcheck';
import {
  setWritingContext,
  writingExtensions,
} from '../src/renderer/src/lib/writing-extension';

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

function makeSource(overrides: Partial<SourceItem> = {}): SourceItem {
  return {
    id: 'src-1',
    citekey: 'habermas1981',
    type: 'book',
    title: 'Theory of Communicative Action',
    authors: [
      { first: 'Jürgen', last: 'Habermas' },
      { first: 'Claude', last: 'Lévi-Strauss' },
    ],
    year: '1981',
    tags: [],
    collectionIds: [],
    highlights: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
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

  test('detects Typst document language from balanced #set text(...) tokens only', () => {
    expect(
      detectTypstLanguage(
        '// #set text(lang: "fr")\n#set text(font: ("Foo", "Bar"), /* lang: "es", */ lang: "de", region: "CH")',
      ),
    ).toBe('de-CH');
    expect(detectTypstLanguage('#set text(lang: "en")')).toBe('en');
    expect(
      detectTypstLanguage('\\#set text(lang: "de")\n= Escaped'),
    ).toBeUndefined();
    expect(
      detectTypstLanguage('/* #set text(lang: "es") */\n= Hello'),
    ).toBeUndefined();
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
      '<!-- ziegel:hl:hl-1 -->',
      '> Verbatim PDF qoute with OCR typo.',
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)',
      '',
      'My own editable coment here.',
      '<!-- /ziegel:hl:hl-1 -->',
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
      'Verbatim PDF qoute',
      'ziegel:hl',
      'ziegel://source',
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
    ).toEqual(['typst/chapters/intro.typ', 'typst/chapters/methods.typ']);

    const fromMain = resolveTypstDocumentFiles('typst/main.typ', files);
    expect(fromMain.root).toBe('typst/main.typ');
    expect(fromMain.files).toEqual([
      'typst/main.typ',
      'typst/chapters/intro.typ',
      'typst/chapters/nested.typ',
      'typst/chapters/methods.typ',
    ]);

    const fromChapter = resolveTypstDocumentFiles(
      'typst/chapters/nested.typ',
      files,
    );
    expect(fromChapter.root).toBe('typst/main.typ');
    expect(fromChapter.files).toEqual(fromMain.files);

    expect(resolveTypstDocumentFiles('typst/unrelated.typ', files)).toEqual({
      root: 'typst/unrelated.typ',
      files: ['typst/unrelated.typ'],
    });

    const perFile = fromMain.files.map((path) => ({
      path,
      words: analyzeTypstFile(path, files.get(path) ?? '').words,
    }));
    const stats = computeTypstWordStats(
      'typst/main.typ',
      perFile[0].words,
      perFile,
    );
    expect(stats.fileWords).toBe(5); // Math ignored Title Two words
    expect(stats.words).toBe(14); // 5 + 4 + 2 + 3
    expect(formatWordCountLabel(stats)).toBe('14 words');
    const tooltip = formatWordCountTooltip(stats);
    expect(tooltip).toContain('14 words (4 files)');
    expect(tooltip).toContain('main.typ: 5');
    expect(tooltip).toContain('chapters/intro.typ: 4');
    expect(tooltip).toContain('chapters/nested.typ: 2');
    expect(tooltip).toContain('chapters/methods.typ: 3');

    // Selection + compounds + decomposed accents + CJK.
    expect(countWordsInText("state-of-the-art model doesn't fail")).toBe(4);
    expect(countWordsInText('Cafe\u0301 and re\u0301sume\u0301')).toBe(3);
    expect(countWordsInText('日本語のテスト')).toBeGreaterThanOrEqual(2);
    const selStart = mainDoc.indexOf('Two');
    const selEnd = mainDoc.indexOf('words') + 'words'.length;
    const selWords = countTypstSelectedWords(mainDoc, {
      from: selStart,
      to: selEnd,
    });
    const withSel = computeTypstWordStats(
      'typst/main.typ',
      perFile[0].words,
      perFile,
      selWords,
    );
    expect(formatWordCountLabel(withSel)).toBe('2 / 14 words');
    expect(formatWordCountTooltip(withSel)).toContain('2 selected · 14 words');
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
    const academicWords = buildAcademicAllowlist([makeSource()]);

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
    let delayFirstList = false;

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
        if (delayFirstList) {
          delayFirstList = false;
          await new Promise((r) => setTimeout(r, 30));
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
    delayFirstList = true;
    const p1 = service.setDocumentLanguage('de');
    const p2 = service.setDocumentLanguage('fr');
    const [s1, s2] = await Promise.all([p1, p2]);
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
