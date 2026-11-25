import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { TypstService } from '../src/main/typst-service';
import {
  applyTemplatePreset,
  bibliographyPathForTypstFile,
  CITATION_STYLE_OPTIONS,
  createDefaultTemplateOptions,
  escapeTypstContent,
  escapeTypstString,
  generateTypstTemplate,
  generateTypstTemplateFiles,
  normalizeTypstFilePath,
  suggestTypstFileName,
  TEMPLATE_PRESETS,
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

    const code = generateTypstTemplate(options);
    expect(code).toContain(
      '#set page(paper: "a4", margin: 2.5cm, numbering: "1")',
    );
    expect(code).toContain('#set text(lang: "en", size: 11pt)');
    expect(code).toContain('#set par(justify: true, leading: 1em)');
    expect(code).toContain(
      '= Conclusion\n\n#pagebreak(weak: true)\n#bibliography("../references.bib", style: "apa")',
    );
    // Minimal: omit unused rules when defaults/disabled
    expect(code).not.toContain('#set document(');
    expect(code).not.toContain('#set heading(');
    expect(code).not.toContain('#set cite(');
    expect(code).not.toContain('#outline(');
    expect(code).not.toContain('font:');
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
    expect(content).toContain('#import "components/essay-layout.typ": layout');
    expect(content).toContain('  title: "My Essay",\n  author: "Ada",');
    expect(content).toContain('= Introduction');
    expect(content).toContain('#bibliography("../../references.bib"');
    expect(content).not.toContain('#set page');
    expect(content).not.toContain('#align(center)');
    expect(
      generateTypstTemplateFiles(path, { ...options, splitComponents: false }),
    ).toEqual({
      content: generateTypstTemplate({
        ...options,
        bibliographyPath: '../../references.bib',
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
    expect(code).toContain('#set text(lang: "de", size: 11pt)');
    expect(code).toContain('#set heading(numbering: "1.1")');
    expect(code).toContain('#page(numbering: none, header: none)[');
    expect(code).toContain('University of Zurich');
    expect(code).toContain('[*Kurs*], [CS-401],');
    expect(code).toContain('[*Dozent/in*], [Prof. Turing],');
    expect(code).toContain('[*Verfasser/in*], [Ada Lovelace],');
    expect(code).toContain('[*Matrikelnummer*], [987654],');
    expect(code).toContain('[*E-Mail*], [ada\\@uni.edu],');
    expect(code).toContain('[*Datum*], [Fall 2026],');
    expect(code).toContain('#counter(page).update(1)');
    expect(code).toContain(
      '#outline(indent: auto)\n#pagebreak()\n\n#heading(outlined: false, numbering: none)[Zusammenfassung]\n// Kurze Zusammenfassung der Arbeit.\n\n= Einleitung',
    );
    expect(code).toContain(
      '#bibliography("../references.bib", style: "chicago-author-date")',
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
      '#bibliography("../references.bib", style: "ieee")',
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
  });

  test('omits #set par when all paragraph options match Typst defaults', () => {
    const code = generateTypstTemplate(
      createDefaultTemplateOptions({
        justify: false,
        lineSpacing: 'single',
        firstLineIndent: false,
      }),
    );
    expect(code).not.toContain('#set par(');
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
    expect(apa.titleLayout).toBe('page');
    expect(apa.paperSize).toBe('us-letter');
    expect(apa.margin).toBe('1in');
    expect(apa.pageNumbering).toBe('top-right');
    expect(apa.lineSpacing).toBe('double');
    expect(apa.firstLineIndent).toBe(true);
    expect(apa.justify).toBe(false);
    expect(apa.citationStyle).toBe('apa');
  });

  test('normalizes Typst file paths, suggests non-colliding names, and computes relative bibliography paths', () => {
    expect(normalizeTypstFilePath('essay')).toBe('typst/essay.typ');
    expect(normalizeTypstFilePath('essay.typ')).toBe('typst/essay.typ');
    expect(normalizeTypstFilePath('typst/chapters/ch1.TYP')).toBe(
      'typst/chapters/ch1.typ',
    );

    expect(suggestTypstFileName([])).toBe('main');
    expect(suggestTypstFileName(['typst/main.typ'])).toBe('paper');
    expect(suggestTypstFileName(['typst/main.typ', 'typst/paper.typ'])).toBe(
      'paper-2',
    );
    expect(
      suggestTypstFileName([
        'typst/main.typ',
        'typst/paper.typ',
        'typst/paper-2.typ',
      ]),
    ).toBe('paper-3');

    expect(bibliographyPathForTypstFile('typst/main.typ')).toBe(
      '../references.bib',
    );
    expect(bibliographyPathForTypstFile('typst/drafts/essay.typ')).toBe(
      '../../references.bib',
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
    try {
      return await service.exportPdf(root, path, join(root, 'out.pdf'));
    } finally {
      service.dispose();
    }
  }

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
  );
});
