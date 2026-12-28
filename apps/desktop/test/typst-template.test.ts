import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { escapeTypstString } from '@ziegel/editor/typst';
import { TypstService } from '../src/main/typst-service';
import {
  applyTemplatePreset,
  bibliographyPathForTypstFile,
  CITATION_STYLE_OPTIONS,
  createDefaultTemplateOptions,
  escapeTypstContent,
  generateTypstTemplate,
  generateTypstTemplateFiles,
  normalizeTypstFilePath,
  suggestTypstFileName,
  TEMPLATE_PRESETS,
  type TypstTemplateOptions,
} from '../src/renderer/src/components/typst/typst-template';

const bundled = resolve(
  import.meta.dirname,
  '../resources/tinymist',
  process.platform === 'win32' ? 'tinymist.exe' : 'tinymist',
);

describe('typst-template generator', () => {
  test('defaults to APA citation style and produces clean, minimal Typst code', () => {
    const options = createDefaultTemplateOptions();
    expect(options.citationStyle).toBe('apa');
    expect(options.bibliography).toBe(true);
    expect(options.language).toBe('en');
    expect(options.font).toBe('new-computer-modern');

    const code = generateTypstTemplate(options);
    expect(code).toContain(
      '#set page(paper: "a4", margin: 2.5cm, numbering: "1")',
    );
    expect(code).toContain(
      '#set text(font: "New Computer Modern", lang: "en", size: 11pt)',
    );
    expect(code).toContain(
      '#set par(justify: true, leading: 1em, spacing: 1.5em)',
    );
    expect(code).toContain(
      '#show heading: set block(above: 1.65em, below: 0.9em)',
    );
    expect(code).toContain('#bibliography("/references.bib", style: "apa")');
    // Minimal: omit unused rules when defaults/disabled
    expect(code).not.toContain('#set document(');
    expect(code).not.toContain('#set heading(');
    expect(code).not.toContain('#set cite(');
    expect(code).not.toContain('#outline(');

    const libertinus = generateTypstTemplate(
      createDefaultTemplateOptions({ font: 'libertinus-serif' }),
    );
    expect(libertinus).toContain('#set text(lang: "en", size: 11pt)');
    expect(libertinus).not.toContain('font:');
  });

  test('splits layout and title formatting out of the main file by default', () => {
    const options = createDefaultTemplateOptions({
      title: 'My Essay',
      author: 'Ada',
    });
    const path = 'typst/drafts/essay.typ';
    const { content, components } = generateTypstTemplateFiles(path, options);
    expect(components.map((file) => file.path)).toEqual([
      'typst/drafts/components/essay-layout.typ',
      'typst/drafts/components/essay-title.typ',
    ]);
    expect(content).toBe(`#import "components/essay-layout.typ": paper

#show: paper.with(
  title: "My Essay",
  author: "Ada",
  date: auto,
  lang: "en",
  citation-style: "apa",
  show-bibliography: true,
)

= Introduction

= Main Body

= Conclusion

`);
    const [layout, title] = components;
    expect(layout.content).toContain('#import "essay-title.typ": title-block');
    expect(layout.content).toContain(
      'title: if title not in (none, "", []) { title },',
    );
    expect(layout.content).toContain(
      '#set text(font: "New Computer Modern", lang: lang, size: 11pt)',
    );
    expect(layout.content).toContain('show-bibliography: false,');
    expect(layout.content).toContain(
      '#show bibliography: it => if show-bibliography {',
    );
    expect(layout.content).toContain(
      '#bibliography("/references.bib", style: citation-style)',
    );
    expect(title.content).toContain('#let title-block(');
    const legacy = generateTypstTemplateFiles(path, {
      ...options,
      bibliographyPath: '../../references.bib',
    });
    expect(legacy.components[0].content).toContain(
      '#bibliography("../../../references.bib", style: citation-style)',
    );
    expect(
      generateTypstTemplateFiles(path, { ...options, splitComponents: false }),
    ).toEqual({
      content: generateTypstTemplate({
        ...options,
        bibliographyPath: '/references.bib',
      }),
      components: [],
    });
  });

  test('renders a separate title page with personal info, abstract, ToC, and reset page counter', () => {
    const code = generateTypstTemplate(
      createDefaultTemplateOptions({
        title: 'AI Ethics in Education',
        subtitle: 'A Critical Review',
        author: 'Ada Lovelace',
        studentId: '987654',
        email: 'ada@uni.edu',
        institution: 'University of Zurich',
        course: 'CS-401',
        lecturer: 'Prof. Turing',
        dateMode: 'custom',
        customDate: 'Fall 2026',
        titleLayout: 'page',
        abstract: true,
        toc: true,
        pageNumbering: 'bottom-right',
        pageNumberingStart: 'after-title',
        headingNumbering: '1.1',
        runningHeader: true,
        language: 'de',
        citationStyle: 'chicago-author-date',
      }),
    );

    expect(code).toContain(
      '#set document(title: "AI Ethics in Education", author: "Ada Lovelace")',
    );
    expect(code).toContain('number-align: bottom + right');
    expect(code).toContain(
      '#set text(font: "New Computer Modern", lang: "de", size: 11pt)',
    );
    expect(code).toContain('#set heading(numbering: "1.1")');
    expect(code).toContain('#page(numbering: none, header: none)[');
    expect(code).toContain('University of Zurich');
    expect(code).toContain('[*Kurs*], [CS-401],');
    expect(code).toContain('[*Dozent/in*], [Prof. Turing],');
    expect(code).toContain('#text(size: 1.15em)[Ada Lovelace]');
    expect(code).toContain('[*Matrikelnummer*], [987654],');
    expect(code).toContain('[*E-Mail*], [ada\\@uni.edu],');
    expect(code).toContain('[*Datum*], [Fall 2026],');
    expect(code).toContain('#counter(page).update(1)');
    expect(code).toContain(
      '#outline(indent: auto)\n#pagebreak(weak: true)\n\n#heading(outlined: false, numbering: none)[Zusammenfassung]\n// Kurze Zusammenfassung der Arbeit.\n#pagebreak(weak: true)\n\n= Einleitung',
    );
    expect(code).toContain(
      '#bibliography("/references.bib", style: "chicago-author-date")',
    );
  });

  test('emits #set cite only when bibliography is disabled', () => {
    const withBib = generateTypstTemplate(
      createDefaultTemplateOptions({
        bibliography: true,
        citationStyle: 'ieee',
      }),
    );
    expect(withBib).toContain(
      '#bibliography("/references.bib", style: "ieee")',
    );
    expect(withBib).not.toContain('#set cite(');

    const withoutBib = generateTypstTemplate(
      createDefaultTemplateOptions({
        bibliography: false,
        citationStyle: 'ieee',
      }),
    );
    expect(withoutBib).not.toContain('#bibliography(');
    expect(withoutBib).not.toContain('#pagebreak(');
    expect(withoutBib).toContain('#set cite(style: "ieee")');

    const splitWithoutBib = generateTypstTemplateFiles(
      'typst/main.typ',
      createDefaultTemplateOptions({
        bibliography: false,
        citationStyle: 'ieee',
      }),
    );
    expect(splitWithoutBib.content).not.toContain('show-bibliography');
    expect(splitWithoutBib.components[0].content).not.toContain(
      'show-bibliography',
    );
    expect(splitWithoutBib.components[0].content).toContain(
      '#set cite(style: citation-style)',
    );
  });

  test('keeps critical variables and controls editable in the draft while hiding layout machinery', () => {
    const term = applyTemplatePreset(
      createDefaultTemplateOptions({ language: 'de' }),
      'term-paper',
    );
    const { content, components } = generateTypstTemplateFiles(
      'typst/main.typ',
      {
        ...term,
        abstract: true,
        starterSections: 'none',
        romanFrontMatter: true,
        bibliographyPath: '/custom.bib',
      },
    );
    expect(content).toBe(`#import "components/main-layout.typ": paper

#show: paper.with(
  title: "Titel der Arbeit",
  date: auto,
  lang: "de",
  toc: true,
  citation-style: "apa",
  show-bibliography: true,
  abstract: [], // Kurze Zusammenfassung der Arbeit.
)

`);
    const layout = components[0].content;
    expect(layout).toContain('#if toc [');
    expect(layout).toContain('#outline(indent: auto)');
    expect(layout).toContain('#if abstract not in (none, "", []) [');
    expect(layout).toContain('#abstract');
    expect(layout).toContain('#counter(page).update(1)');
    expect(layout).toContain(
      '#bibliography("/custom.bib", style: citation-style)',
    );
  });

  test('separates flush paragraphs and keeps indented paragraphs on the line grid', () => {
    for (const [lineSpacing, leading, spacing] of [
      ['single', '0.65em', '1.15em'],
      ['1.5', '1em', '1.5em'],
      ['double', '1.5em', '2em'],
    ] as const) {
      const options = createDefaultTemplateOptions({
        lineSpacing,
        justify: false,
      });
      expect(generateTypstTemplate(options)).toContain(
        `#set par(leading: ${leading}, spacing: ${spacing})`,
      );
      expect(
        generateTypstTemplate({ ...options, firstLineIndent: true }),
      ).toContain(`#set par(leading: ${leading}, spacing: ${leading})`);
    }
  });

  test('presets preserve user document and personal metadata', () => {
    const base = createDefaultTemplateOptions({
      title: 'My Essay',
      author: 'Jane Doe',
      studentId: '12345',
      course: 'HIST-101',
      lecturer: 'Dr. Smith',
      language: 'fr',
    });
    const apa = applyTemplatePreset(base, 'apa');
    expect(apa.title).toBe('My Essay');
    expect(apa.author).toBe('Jane Doe');
    expect(apa.studentId).toBe('12345');
    expect(apa.course).toBe('HIST-101');
    expect(apa.lecturer).toBe('Dr. Smith');
    expect(apa.language).toBe('fr');
    expect(apa.wordCount).toBe(false);
    expect(
      applyTemplatePreset({ ...base, wordCount: true }, 'apa').wordCount,
    ).toBe(true);
    expect(apa.titleLayout).toBe('page');
    expect(apa.paperSize).toBe('us-letter');
    expect(apa.margin).toBe('1in');
    expect(apa.pageNumbering).toBe('top-right');
    expect(apa.lineSpacing).toBe('double');
    expect(apa.firstLineIndent).toBe(true);
    expect(apa.justify).toBe(false);
    expect(apa.citationStyle).toBe('apa');
  });

  test('normalizes Typst file paths, suggests non-colliding names, and emits root-relative bibliography paths', () => {
    expect(normalizeTypstFilePath('essay')).toBe('typst/essay.typ');
    expect(normalizeTypstFilePath('essay.typ')).toBe('typst/essay.typ');
    expect(normalizeTypstFilePath('typst/chapters/ch1.TYP')).toBe(
      'typst/chapters/ch1.typ',
    );
    expect(normalizeTypstFilePath('/typst/paper')).toBe('typst/paper.typ');
    expect(normalizeTypstFilePath('//paper')).toBe('typst/paper.typ');

    expect(suggestTypstFileName([])).toBe('paper');
    expect(suggestTypstFileName(['typst/main.typ'])).toBe('paper');
    expect(suggestTypstFileName(['typst/paper.typ'])).toBe('paper-2');
    expect(suggestTypstFileName(['typst/paper.typ', 'typst/paper-2.typ'])).toBe(
      'paper-3',
    );
    expect(
      suggestTypstFileName(['TYPST\\Paper.TYP', 'typst/PAPER-2.typ'], 'typst'),
    ).toBe('paper-3');
    expect(
      suggestTypstFileName(['typst/Essays/SECTION.TYP'], '/typst/essays/'),
    ).toBe('essays/section-2');
    expect(suggestTypstFileName([], 'typst-notes')).toBe('typst-notes/paper');
    // Empty subfolder suggests paper (even when the folder entry or assets exist)
    expect(suggestTypstFileName([], 'typst/neurips-2026')).toBe(
      'neurips-2026/paper',
    );
    expect(
      suggestTypstFileName(
        ['typst/neurips-2026', 'typst/neurips-2026/fig.png'],
        'typst/neurips-2026',
      ),
    ).toBe('neurips-2026/paper');
    expect(
      suggestTypstFileName(['typst/2026/neurips/paper.typ'], 'typst/2026'),
    ).toBe('2026/paper');
    // Subfolder already containing .typ files falls back to section / section-2
    expect(
      suggestTypstFileName(
        ['typst/neurips-2026/paper.typ'],
        'typst/neurips-2026',
      ),
    ).toBe('neurips-2026/section');
    expect(
      suggestTypstFileName(
        ['typst/neurips-2026/paper.typ', 'typst/neurips-2026/section.typ'],
        'typst/neurips-2026',
      ),
    ).toBe('neurips-2026/section-2');
    expect(
      suggestTypstFileName(['typst/essays/section.typ'], 'typst/essays'),
    ).toBe('essays/section-2');

    expect(bibliographyPathForTypstFile('typst/paper.typ')).toBe(
      '/references.bib',
    );
    expect(bibliographyPathForTypstFile('typst/2026/neurips/paper.typ')).toBe(
      '/references.bib',
    );
    expect(
      bibliographyPathForTypstFile('typst/paper/components/paper-layout.typ'),
    ).toBe('/references.bib');
  });

  test('disambiguates colliding component filenames automatically and case-insensitively', () => {
    const options = createDefaultTemplateOptions({ title: 'Second Paper' });
    const generated = generateTypstTemplateFiles('typst/main.typ', options, [
      'typst/components/MAIN-layout.typ',
      'typst/components/main-2-title.typ',
    ]);
    expect(generated.components.map((file) => file.path)).toEqual([
      'typst/components/main-3-layout.typ',
      'typst/components/main-3-title.typ',
    ]);
    expect(generated.content).toContain(
      '#import "components/main-3-layout.typ": paper',
    );
    expect(generated.components[0].content).toContain(
      '#import "main-3-title.typ": title-block',
    );

    const blockedFolder = generateTypstTemplateFiles(
      'typst/main.typ',
      options,
      ['typst/components'],
      [],
    );
    expect(blockedFolder.components.map((file) => file.path)).toEqual([
      'typst/components-2/main-layout.typ',
      'typst/components-2/main-title.typ',
    ]);
    expect(blockedFolder.content).toContain(
      '#import "components-2/main-layout.typ": paper',
    );
  });

  test('escapes special Typst characters in strings and content safely', () => {
    expect(escapeTypstString('A "quoted" \\ title\nline2')).toBe(
      'A \\"quoted\\" \\\\ title\\nline2',
    );
    expect(
      escapeTypstContent('user@uni.edu & CS#101 *bold* _it_ $5 // note'),
    ).toBe('user\\@uni.edu & CS\\#101 \\*bold\\* \\_it\\_ \\$5 \\// note');
    expect(escapeTypstContent('= Heading')).toBe('\\= Heading');
    // Normal slashes like academic year stay readable and unescaped
    expect(escapeTypstContent('2026/27')).toBe('2026/27');
  });

  test('generates an optional manual word count field initialized to 0', () => {
    const inlineDefault = generateTypstTemplate(
      createDefaultTemplateOptions({ title: 'Essay' }),
    );
    expect(inlineDefault).not.toContain('Word count');

    const inlineWithCount = generateTypstTemplate(
      createDefaultTemplateOptions({ title: 'Essay', wordCount: true }),
    );
    expect(inlineWithCount).toContain('Word count: 0');

    const pageWithCount = generateTypstTemplate(
      createDefaultTemplateOptions({
        title: 'Hausarbeit',
        titleLayout: 'page',
        language: 'de',
        dateMode: 'custom',
        customDate: '28.12.2026',
        wordCount: true,
      }),
    );
    expect(pageWithCount).toContain('[*Datum*], [28.12.2026],');
    expect(pageWithCount).toContain('[*Wortzahl*], [0],');

    const split = generateTypstTemplateFiles(
      'typst/main.typ',
      createDefaultTemplateOptions({ title: 'Essay', wordCount: true }),
    );
    expect(split.content).toContain('  word-count: 0,\n');
    expect(split.components[0].content).toContain('  word-count: none,');
    expect(split.components[0].content).toContain('  word-count: word-count,');
    expect(split.components[1].content).toContain('  word-count: none,');
  });
});

describe('typst-template compilation with bundled Tinymist', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function compileTemplate(
    code: string,
    bib = '',
    path = 'typst/main.typ',
    components: { path: string; content: string }[] = [],
  ) {
    return (await exportTemplate(code, bib, path, components)).result;
  }

  async function exportTemplate(
    code: string,
    bib: string,
    path: string,
    components: { path: string; content: string }[],
  ) {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'ziegel-template-compile-')),
    );
    dirs.push(root);
    await writeFile(join(root, 'references.bib'), bib);
    for (const file of [...components, { path, content: code }]) {
      const absolute = join(root, file.path);
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, file.content);
    }
    const service = new TypstService();
    const pdfPath = join(root, 'out.pdf');
    try {
      const result = await service.exportPdf(root, path, pdfPath);
      return { result, pdfPath };
    } finally {
      service.dispose();
    }
  }

  async function templatePageText(
    options: TypstTemplateOptions,
    edit: (code: string) => string = (code) => code,
    bib = '',
  ) {
    const path = 'typst/main.typ';
    const { content, components } = generateTypstTemplateFiles(path, options);
    const { result, pdfPath } = await exportTemplate(
      edit(content),
      bib,
      path,
      components,
    );
    expect(result).toEqual({ success: true, diagnostics: [] });

    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = getDocument({
      data: new Uint8Array(await Bun.file(pdfPath).arrayBuffer()),
    });
    try {
      const pdf = await task.promise;
      return await Promise.all(
        Array.from({ length: pdf.numPages }, async (_, index) => {
          const page = await pdf.getPage(index + 1);
          const content = await page.getTextContent();
          return content.items.flatMap((item) =>
            'str' in item && item.str.trim() ? [item.str.trim()] : [],
          );
        }),
      );
    } finally {
      await task.destroy();
    }
  }

  test.skipIf(!existsSync(bundled))(
    'prints references only after a citation and accepts local Typst overrides',
    async () => {
      const bib =
        '@book{lee2026, author={Alex Lee}, title={Night trains}, year={2026}}';
      const options = createDefaultTemplateOptions({
        title: 'The journey',
        starterSections: 'minimal',
      });
      const uncited = await templatePageText(options, undefined, bib);
      expect(uncited).toHaveLength(1);
      expect(uncited[0]).not.toContain('Bibliography');

      // Default template embeds New Computer Modern faces with zero warnings.
      const styled = generateTypstTemplate(
        createDefaultTemplateOptions({
          title: 'New Computer Modern Check',
          bibliography: false,
          starterSections: 'minimal',
        }),
      ).replace(
        '= Introduction',
        '= Introduction\n\nRegular *Bold* _Italic_ *_Bold Italic_*',
      );
      const exported = await exportTemplate(styled, '', 'typst/main.typ', []);
      expect(exported.result).toEqual({ success: true, diagnostics: [] });
      const pdfBytes = Buffer.from(await Bun.file(exported.pdfPath).bytes());
      expect(pdfBytes.includes('NewCM10-Regular')).toBe(true);
      expect(pdfBytes.includes('NewCM10-Bold')).toBe(true);
      expect(pdfBytes.includes('NewCM10-Italic')).toBe(true);
      expect(pdfBytes.includes('NewCM10-BoldItalic')).toBe(true);

      const cited = await templatePageText(
        options,
        (code) =>
          code.replace(
            '= Introduction',
            '#set heading(numbering: "I.")\n= Introduction\n\nSee @lee2026.',
          ),
        bib,
      );
      expect(cited).toHaveLength(2);
      expect(cited[0].join(' ')).toContain('I. Introduction');
      expect(cited[1]).toContain('Bibliography');
      expect(cited[1].join(' ')).toContain('Night trains');

      // Deeply nested split-component template resolves /references.bib seamlessly,
      // and legacy relative ../references.bib files continue to compile cleanly.
      const nestedPath = 'typst/2026/neurips/paper.typ';
      const nested = generateTypstTemplateFiles(
        nestedPath,
        createDefaultTemplateOptions({
          title: 'Nested NeurIPS Paper',
          starterSections: 'minimal',
        }),
      );
      expect(nested.components[0].content).toContain(
        '#bibliography("/references.bib", style: citation-style)',
      );
      expect(
        await compileTemplate(
          nested.content.replace(
            '= Introduction',
            '= Introduction\n\nSee @lee2026.',
          ),
          bib,
          nestedPath,
          nested.components,
        ),
      ).toEqual({ success: true, diagnostics: [] });

      const legacyRelative = generateTypstTemplate(
        createDefaultTemplateOptions({
          title: 'Legacy Relative Bib',
          starterSections: 'minimal',
          bibliographyPath: '../references.bib',
        }),
      ).replace('= Introduction', '= Introduction\n\nSee @lee2026.');
      expect(
        await compileTemplate(legacyRelative, bib, 'typst/legacy.typ', []),
      ).toEqual({ success: true, diagnostics: [] });
    },
  );

  test.skipIf(!existsSync(bundled))(
    'toggles bibliography rendering off without breaking citations or leaving a bibliography page',
    async () => {
      const bib = [
        '@book{lee2026, author={Alex Lee}, title={Night trains}, year={2026}}',
        '@article{smith2024, author={Ada Smith}, title={Solar rail}, journal={Transit}, year={2024}}',
      ].join('\n');

      for (const [citationStyle, expectedCitation] of [
        ['apa', 'Lee, 2026'],
        ['ieee', '[1]'],
        ['chicago-notes', 'Alex Lee, Night Trains'],
      ] as const) {
        const options = createDefaultTemplateOptions({
          title: 'Citation check',
          starterSections: 'minimal',
          toc: true,
          citationStyle,
        });
        const hidden = await templatePageText(
          options,
          (code) =>
            code
              .replace(
                '  show-bibliography: true,',
                '  show-bibliography: false,',
              )
              .replace(
                '= Introduction',
                '#set bibliography(full: true)\n= Introduction\n\nSee @lee2026 and @smith2024[p. 12].',
              ),
          bib,
        );
        expect(hidden).toHaveLength(1);
        const text = hidden[0].join(' ');
        expect(text).toContain(expectedCitation);
        expect(text).not.toContain('Bibliography');
        if (citationStyle !== 'chicago-notes') {
          expect(text).not.toContain('Night trains');
        }
      }

      // Deleting `show-bibliography: true` from paper.with(...) also hides only the bibliography.
      const omitted = await templatePageText(
        createDefaultTemplateOptions({
          title: 'Omitted toggle',
          starterSections: 'minimal',
          citationStyle: 'ieee',
        }),
        (code) =>
          code
            .replace('  show-bibliography: true,\n', '')
            .replace('= Introduction', '= Introduction\n\nSee @lee2026.'),
        bib,
      );
      expect(omitted).toHaveLength(1);
      expect(omitted[0].join(' ')).toContain('[1]');
      expect(omitted[0].join(' ')).not.toContain('Bibliography');
      expect(omitted[0].join(' ')).not.toContain('Night trains');
    },
  );

  test.skipIf(!existsSync(bundled))(
    'keeps the introduction at page 1 when the table of contents spans multiple pages',
    async () => {
      const termPaper = applyTemplatePreset(
        createDefaultTemplateOptions({ title: 'Numbering example' }),
        'term-paper',
      );
      const options: TypstTemplateOptions = {
        ...termPaper,
        abstract: true,
        bibliography: false,
        pageNumbering: 'top-right',
        headingNumbering: 'none',
        romanFrontMatter: true,
      };
      const pages = await templatePageText(options, (code) =>
        code
          .replace('abstract: [],', 'abstract: [Summary of this paper.],')
          .replace(
            '= Introduction',
            '= Introduction\n\nINTRODUCTION BODY\n\n' +
              Array.from(
                { length: 75 },
                (_, index) => `== Topic ${index + 1}`,
              ).join('\n\n'),
          ),
      );
      const mainPage = pages.findIndex((page) =>
        page.includes('INTRODUCTION BODY'),
      );
      expect(mainPage).toBeGreaterThan(2);
      expect(pages[0]).toContain('Numbering example');
      expect(pages[0]).not.toContain('1');
      expect(pages[1]).toContain('i');
      expect(pages[2]).toContain('ii');
      expect(pages[mainPage - 1]).toContain('Abstract');
      const introduction = pages[1].indexOf('Introduction');
      expect(introduction).toBeGreaterThan(-1);
      expect(pages[1][introduction + 2]).toBe('1');
      expect(pages[mainPage].slice(0, 2)).toEqual(['Numbering example', '1']);
    },
  );

  test.skipIf(!existsSync(bundled))(
    'prints the chosen first number, including physical page counts after Roman front matter',
    async () => {
      const base = createDefaultTemplateOptions({
        title: 'Numbering example',
        titleLayout: 'page',
        toc: true,
        starterSections: 'minimal',
        bibliography: false,
        splitComponents: false,
      });
      const apa = applyTemplatePreset(base, 'apa');
      const apaPages = await templatePageText({ ...apa, bibliography: false });
      expect(apaPages[0][0]).toBe('1');

      const customPages = await templatePageText({
        ...base,
        pageNumberingStart: 'after-title',
        firstPageNumber: 'custom',
        customPageNumber: '7',
      });
      expect(customPages.map((page) => page.at(-1)).slice(1)).toEqual([
        '7',
        '8',
      ]);

      const countedPages = await templatePageText({
        ...base,
        pageNumbering: 'x-of-y',
        pageNumberingStart: 'main-text',
        romanFrontMatter: true,
        firstPageNumber: 'count-earlier',
      });
      expect(countedPages.map((page) => page.at(-1)).slice(1)).toEqual([
        'i',
        '3 / 3',
      ]);
    },
  );

  test.skipIf(!existsSync(bundled))(
    'updates title, author, date, ToC, abstract, and citation style directly from the main file',
    async () => {
      const bib =
        '@book{lee2026, author={Alex Lee}, title={Night trains}, year={2026}}';
      const term = applyTemplatePreset(
        createDefaultTemplateOptions({
          title: 'Initial Title',
          starterSections: 'minimal',
          abstract: true,
        }),
        'term-paper',
      );

      // Edit title, add previously-unset subtitle & author, freeze date, hide ToC & abstract, switch style.
      const pages = await templatePageText(
        term,
        (code) =>
          code
            .replace(
              '  title: "Initial Title",',
              '  title: "Revised Title",\n  subtitle: "Added Later",\n  author: "Ada Lovelace",',
            )
            .replace('  date: auto,', '  date: "May 2026",')
            .replace('  toc: true,', '  toc: false,')
            .replace('  citation-style: "apa",', '  citation-style: "ieee",')
            .replace(
              '  abstract: [], // Write your abstract here.',
              '  abstract: none,',
            )
            .replace('= Introduction', '= Introduction\n\nSee @lee2026.'),
        bib,
      );

      // Title page + main text + bibliography (no ToC or Abstract pages).
      expect(pages).toHaveLength(3);
      expect(pages[0].join(' ')).toContain('Revised Title');
      expect(pages[0].join(' ')).toContain('Added Later');
      expect(pages[0].join(' ')).toContain('Ada Lovelace');
      expect(pages[0].join(' ')).toContain('May 2026');
      expect(pages[1].join(' ')).toContain('Revised Title');
      expect(pages[1].join(' ')).toContain('[1]');
      expect(pages[1].join(' ')).not.toContain('Contents');
      expect(pages[1].join(' ')).not.toContain('Abstract');
      expect(pages[2].join(' ')).toContain('Night trains');

      // Special characters in split mode compile cleanly without manual escaping.
      const trickySplit = generateTypstTemplateFiles(
        'typst/main.typ',
        createDefaultTemplateOptions({
          title: 'Quotes "A" & #Tags *Stars* _Under_ $10 [Ref] // 2026/27',
          subtitle: '= Not a heading /* comment */',
          author: 'O"Connor \\ Jr.',
          studentId: 'ID#42',
          email: 'user+tag@uni.edu',
          institution: 'Dept. of <Science>',
          course: 'CS_101 * Intro',
          lecturer: 'Prof. @home',
          dateMode: 'custom',
          customDate: '2026/27',
          titleLayout: 'page',
          runningHeader: true,
        }),
      );
      expect(
        await compileTemplate(
          trickySplit.content,
          bib,
          'typst/main.typ',
          trickySplit.components,
        ),
      ).toEqual({ success: true, diagnostics: [] });

      // Multi-author arrays, content values, datetime dates, empty abstracts, and blank running headers.
      for (const titleLayout of ['inline', 'page'] as const) {
        const multiAuthor = await templatePageText(
          createDefaultTemplateOptions({
            title: 'Multi Author',
            author: 'Ada',
            studentId: '42',
            titleLayout,
            abstract: true,
            runningHeader: true,
            pageNumbering: 'top-right',
            bibliography: false,
            starterSections: 'minimal',
          }),
          (code) =>
            code
              .replace(
                '  author: "Ada",',
                '  author: ("Ada Lovelace", "Grace Hopper"),',
              )
              .replace(
                '  date: auto,',
                '  date: datetime(year: 2026, month: 5, day: 1),',
              )
              .replace(
                '  abstract: [], // Write your abstract here.',
                '  abstract: [],',
              ),
        );
        const firstPage = multiAuthor[0].join(' ');
        expect(firstPage).toContain('Ada Lovelace, Grace Hopper');
        expect(firstPage).toContain('May 01, 2026');
        expect(multiAuthor.flat().join(' ')).not.toContain('Abstract');
        expect(multiAuthor.flat().join(' ')).not.toContain('datetime(');

        const contentAuthor = await templatePageText(
          createDefaultTemplateOptions({
            title: 'Content Check',
            author: 'Ada',
            titleLayout,
            runningHeader: true,
            pageNumbering: 'top-right',
            bibliography: false,
            starterSections: 'minimal',
          }),
          (code) =>
            code
              .replace('  title: "Content Check",', '  title: none,')
              .replace('  author: "Ada",', '  author: [Ada *Lovelace*],'),
        );
        expect(contentAuthor[0].join(' ')).toContain('Ada Lovelace');
      }

      // Deleting `toc: true` or `date: auto` turns them off cleanly even with Roman front matter.
      const withoutToc = await templatePageText(
        {
          ...term,
          abstract: false,
          romanFrontMatter: true,
          bibliography: false,
        },
        (code) =>
          code.replace('  toc: true,\n', '').replace('  date: auto,\n', ''),
      );
      expect(withoutToc).toHaveLength(2);
      expect(withoutToc[1].join(' ')).toContain('Introduction');
      expect(withoutToc[1].at(-1)).toBe('1');
    },
  );

  test.skipIf(!existsSync(bundled))(
    'omits empty Abstract heading on freshly created split templates until content is added',
    async () => {
      for (const presetId of ['research-paper', 'apa'] as const) {
        const options = applyTemplatePreset(
          createDefaultTemplateOptions({
            title: 'Starter Paper',
            bibliography: false,
          }),
          presetId,
        );
        const untouched = await templatePageText(options);
        expect(untouched.flat().join(' ')).not.toContain('Abstract');

        // Adding real abstract prose renders the heading and body cleanly.
        const populated = await templatePageText(options, (code) =>
          code.replace(
            'abstract: [],',
            'abstract: [This paper investigates Typst templates.],',
          ),
        );
        const populatedText = populated.flat().join(' ');
        expect(populatedText).toContain('Abstract');
        expect(populatedText).toContain(
          'This paper investigates Typst templates.',
        );
      }
    },
  );

  test.skipIf(!existsSync(bundled))(
    'renders, updates, and hides the manual word count field in inline and title page layouts',
    async () => {
      for (const titleLayout of ['inline', 'page'] as const) {
        const options = createDefaultTemplateOptions({
          title: 'Word Count Paper',
          titleLayout,
          wordCount: true,
          bibliography: false,
          starterSections: 'minimal',
        });

        const initial = await templatePageText(options);
        const initialText = initial[0].join(' ');
        expect(initialText).toContain('Word count');
        expect(initialText).toContain('0');

        const updatedInt = await templatePageText(options, (code) =>
          code.replace('  word-count: 0,', '  word-count: 2450,'),
        );
        expect(updatedInt[0].join(' ')).toContain('2450');

        const updatedStr = await templatePageText(options, (code) =>
          code.replace('  word-count: 0,', '  word-count: "2,450",'),
        );
        expect(updatedStr[0].join(' ')).toContain('2,450');

        const updatedContent = await templatePageText(options, (code) =>
          code.replace('  word-count: 0,', '  word-count: [2,500 *words*],'),
        );
        expect(updatedContent[0].join(' ')).toContain('2,500 words');

        for (const replacement of [
          '  word-count: none,',
          '  word-count: false,',
          '',
        ]) {
          const hidden = await templatePageText(options, (code) =>
            code.replace('  word-count: 0,', replacement),
          );
          expect(hidden[0].join(' ')).not.toContain('Word count');
        }

        const singleFile = generateTypstTemplate({
          ...options,
          splitComponents: false,
        });
        expect(await compileTemplate(singleFile)).toEqual({
          success: true,
          diagnostics: [],
        });
      }

      const german = await templatePageText(
        createDefaultTemplateOptions({
          title: 'Hausarbeit',
          titleLayout: 'page',
          language: 'de',
          wordCount: true,
          bibliography: false,
          starterSections: 'minimal',
        }),
      );
      expect(german[0].join(' ')).toContain('Wortzahl');
      expect(german[0].join(' ')).toContain('0');
    },
  );

  test.skipIf(!existsSync(bundled))(
    'compiles every preset cleanly with zero diagnostics',
    async () => {
      for (const preset of TEMPLATE_PRESETS) {
        const options = applyTemplatePreset(
          createDefaultTemplateOptions({
            title: `Sample ${preset.label}`,
            subtitle: 'Subtitle here',
            author: 'Ada Lovelace',
            studentId: '123456',
            email: 'ada@uni.edu',
            institution: 'Ziegel University',
            course: 'CS-101',
            lecturer: 'Prof. Turing',
          }),
          preset.id,
        );
        const result = await compileTemplate(generateTypstTemplate(options));
        expect(result).toEqual({ success: true, diagnostics: [] });
        const path = 'typst/drafts/my paper.typ';
        const { content, components } = generateTypstTemplateFiles(
          path,
          options,
        );
        expect(await compileTemplate(content, '', path, components)).toEqual({
          success: true,
          diagnostics: [],
        });
      }
    },
  );

  test.skipIf(!existsSync(bundled))(
    'compiles special characters, inline top-right header, font choice, and all citation styles',
    async () => {
      const sampleBib = `@article{smith2024,\n  author = {Ada Smith},\n  title = {The Ziegel Study},\n  year = {2024},\n  journal = {Journal of Studies},\n}\n`;

      const tricky = generateTypstTemplate(
        createDefaultTemplateOptions({
          title: 'Quotes "A" & #Tags *Stars* _Under_ $10 [Ref] // 2026/27',
          subtitle: '= Not a heading /* comment */',
          author: 'O"Connor \\ Jr.',
          studentId: 'ID#42',
          email: 'user+tag@uni.edu',
          institution: 'Dept. of <Science>',
          course: 'CS_101 * Intro',
          lecturer: 'Prof. @home',
          dateMode: 'custom',
          customDate: '2026/27',
          titleLayout: 'inline',
          pageNumbering: 'top-right',
          runningHeader: true,
          abstract: true,
          toc: true,
          font: 'new-computer-modern',
          headingNumbering: 'I.A.',
        }),
      );
      expect(await compileTemplate(tricky, sampleBib)).toEqual({
        success: true,
        diagnostics: [],
      });

      const barebones = generateTypstTemplate(
        createDefaultTemplateOptions({
          titleLayout: 'page',
          dateMode: 'none',
          abstract: false,
          toc: false,
          bibliography: false,
          runningHeader: false,
          starterSections: 'none',
          pageNumbering: 'none',
          headingNumbering: 'none',
          justify: false,
          lineSpacing: 'single',
          firstLineIndent: false,
        }),
      );
      expect(await compileTemplate(barebones)).toEqual({
        success: true,
        diagnostics: [],
      });

      for (const { value: style } of CITATION_STYLE_OPTIONS) {
        const code = generateTypstTemplate(
          createDefaultTemplateOptions({
            citationStyle: style,
            starterSections: 'minimal',
          }),
        );
        const cited = code.replace(
          '= Introduction',
          '= Introduction\n\nSee @smith2024.',
        );
        const result = await compileTemplate(cited, sampleBib);
        expect(result).toEqual({ success: true, diagnostics: [] });
      }
    },
    15_000,
  );
});

test('split templates omit blank placeholder titles from PDF metadata until edited', async () => {
  for (const author of ['', 'Ada']) {
    const { content, components } = generateTypstTemplateFiles(
      'typst/main.typ',
      createDefaultTemplateOptions({
        title: '  ',
        author,
        splitComponents: true,
      }),
    );
    expect(content).toContain('  title: "Paper Title",');
    expect(components[0].content).toContain(
      'title: if title not in (none, "", [], "Paper Title") { title },',
    );
  }
  if (!existsSync(bundled)) return;

  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'ziegel-template-meta-')),
  );
  try {
    const { content, components } = generateTypstTemplateFiles(
      'typst/main.typ',
      createDefaultTemplateOptions({
        title: '  ',
        author: 'Ada',
        bibliography: false,
        splitComponents: true,
      }),
    );
    const service = new TypstService();
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const readMetadata = async (mainSource: string, pdfName: string) => {
      for (const file of [
        ...components,
        { path: 'typst/main.typ', content: mainSource },
      ]) {
        const absolute = join(root, file.path);
        await mkdir(dirname(absolute), { recursive: true });
        await writeFile(absolute, file.content);
      }
      const pdfPath = join(root, pdfName);
      expect(await service.exportPdf(root, 'typst/main.typ', pdfPath)).toEqual({
        success: true,
        diagnostics: [],
      });
      const task = getDocument({
        data: new Uint8Array(await Bun.file(pdfPath).arrayBuffer()),
      });
      try {
        const pdf = await task.promise;
        return (await pdf.getMetadata()).info as {
          Title?: string;
          Author?: string;
        };
      } finally {
        await task.destroy();
      }
    };
    try {
      const untouched = await readMetadata(content, 'untouched.pdf');
      expect(untouched.Title).toBeUndefined();
      expect(untouched.Author).toBe('Ada');

      const edited = await readMetadata(
        content.replace('title: "Paper Title"', 'title: "My Real Paper"'),
        'edited.pdf',
      );
      expect(edited.Title).toBe('My Real Paper');
      expect(edited.Author).toBe('Ada');
    } finally {
      service.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
