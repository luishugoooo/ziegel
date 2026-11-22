export type TemplatePresetId =
  | 'essay'
  | 'term-paper'
  | 'research-paper'
  | 'apa';

export type TitleLayout = 'inline' | 'page';

export type PageNumbering =
  | 'none'
  | 'bottom-center'
  | 'bottom-right'
  | 'top-right'
  | 'x-of-y';

export type HeadingNumbering = 'none' | '1.1' | '1.' | 'I.A.';

export type PaperSize = 'a4' | 'us-letter';

export type MarginPreset = '2.5cm' | '1in' | '2cm' | '3cm';

export type FontFamily = 'default' | 'new-computer-modern';

export type FontSize = '10pt' | '11pt' | '12pt';

export type LineSpacing = 'single' | '1.5' | 'double';

export type DateMode = 'auto' | 'custom' | 'none';

export type StarterSections = 'none' | 'minimal' | 'essay' | 'research';

export type TypstLanguage =
  | 'en'
  | 'de'
  | 'fr'
  | 'es'
  | 'it'
  | 'nl'
  | 'pt'
  | 'sv'
  | 'da'
  | 'nb'
  | 'pl';

export type CitationStyle =
  | 'apa'
  | 'chicago-author-date'
  | 'chicago-notes'
  | 'harvard-cite-them-right'
  | 'ieee'
  | 'mla'
  | 'nlm-citation-sequence'
  | 'nature'
  | 'american-chemical-society'
  | 'american-medical-association'
  | 'american-sociological-association'
  | 'association-for-computing-machinery'
  | 'springer-basic-author-date';

export interface TypstTemplateOptions {
  title: string;
  subtitle: string;
  author: string;
  studentId: string;
  email: string;
  institution: string;
  course: string;
  lecturer: string;
  dateMode: DateMode;
  customDate: string;

  titleLayout: TitleLayout;
  abstract: boolean;
  toc: boolean;
  bibliography: boolean;
  bibliographyPath?: string;
  runningHeader: boolean;
  starterSections: StarterSections;

  language: TypstLanguage;
  citationStyle: CitationStyle;
  paperSize: PaperSize;
  margin: MarginPreset;
  font: FontFamily;
  fontSize: FontSize;
  lineSpacing: LineSpacing;
  justify: boolean;
  firstLineIndent: boolean;
  pageNumbering: PageNumbering;
  headingNumbering: HeadingNumbering;
}

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
}

export const LANGUAGE_OPTIONS: SelectOption<TypstLanguage>[] = [
  { value: 'en', label: 'English' },
  { value: 'de', label: 'German (Deutsch)' },
  { value: 'fr', label: 'French (Français)' },
  { value: 'es', label: 'Spanish (Español)' },
  { value: 'it', label: 'Italian (Italiano)' },
  { value: 'nl', label: 'Dutch (Nederlands)' },
  { value: 'pt', label: 'Portuguese (Português)' },
  { value: 'sv', label: 'Swedish (Svenska)' },
  { value: 'da', label: 'Danish (Dansk)' },
  { value: 'nb', label: 'Norwegian (Norsk)' },
  { value: 'pl', label: 'Polish (Polski)' },
];

export const CITATION_STYLE_OPTIONS: SelectOption<CitationStyle>[] = [
  { value: 'apa', label: 'APA (7th ed.)' },
  { value: 'chicago-author-date', label: 'Chicago (Author-Date)' },
  { value: 'chicago-notes', label: 'Chicago (Notes)' },
  { value: 'harvard-cite-them-right', label: 'Harvard' },
  { value: 'ieee', label: 'IEEE' },
  { value: 'mla', label: 'MLA' },
  { value: 'nlm-citation-sequence', label: 'Vancouver (NLM)' },
  { value: 'nature', label: 'Nature' },
  { value: 'american-chemical-society', label: 'ACS' },
  { value: 'american-medical-association', label: 'AMA' },
  { value: 'american-sociological-association', label: 'ASA' },
  { value: 'association-for-computing-machinery', label: 'ACM' },
  { value: 'springer-basic-author-date', label: 'Springer (Author-Date)' },
];

export const PAGE_NUMBERING_OPTIONS: SelectOption<PageNumbering>[] = [
  { value: 'bottom-center', label: 'Bottom center (1)' },
  { value: 'bottom-right', label: 'Bottom right (1)' },
  { value: 'top-right', label: 'Top right (1)' },
  { value: 'x-of-y', label: 'Page of total (1 / N)' },
  { value: 'none', label: 'None' },
];

export const HEADING_NUMBERING_OPTIONS: SelectOption<HeadingNumbering>[] = [
  { value: 'none', label: 'None' },
  { value: '1.1', label: 'Numeric (1.1)' },
  { value: '1.', label: 'Simple (1.)' },
  { value: 'I.A.', label: 'Roman (I.A.)' },
];

export const PAPER_SIZE_OPTIONS: SelectOption<PaperSize>[] = [
  { value: 'a4', label: 'A4' },
  { value: 'us-letter', label: 'US Letter' },
];

export const MARGIN_OPTIONS: SelectOption<MarginPreset>[] = [
  { value: '2.5cm', label: 'Standard (2.5 cm)' },
  { value: '1in', label: '1 inch (2.54 cm)' },
  { value: '2cm', label: 'Narrow (2 cm)' },
  { value: '3cm', label: 'Wide (3 cm)' },
];

export const FONT_OPTIONS: SelectOption<FontFamily>[] = [
  { value: 'default', label: 'Libertinus Serif (Default)' },
  { value: 'new-computer-modern', label: 'New Computer Modern' },
];

export const FONT_SIZE_OPTIONS: SelectOption<FontSize>[] = [
  { value: '10pt', label: '10 pt' },
  { value: '11pt', label: '11 pt' },
  { value: '12pt', label: '12 pt' },
];

export const LINE_SPACING_OPTIONS: SelectOption<LineSpacing>[] = [
  { value: 'single', label: 'Single' },
  { value: '1.5', label: '1.5×' },
  { value: 'double', label: 'Double' },
];

export const DATE_MODE_OPTIONS: SelectOption<DateMode>[] = [
  { value: 'auto', label: 'Today (auto)' },
  { value: 'custom', label: 'Custom' },
  { value: 'none', label: 'None' },
];

export const STARTER_SECTION_OPTIONS: SelectOption<StarterSections>[] = [
  { value: 'minimal', label: 'Introduction only' },
  { value: 'essay', label: 'Essay (Intro, Body, Conclusion)' },
  { value: 'research', label: 'Research (IMRaD)' },
  { value: 'none', label: 'None' },
];

type PresetSettings = Pick<
  TypstTemplateOptions,
  | 'titleLayout'
  | 'abstract'
  | 'toc'
  | 'bibliography'
  | 'runningHeader'
  | 'starterSections'
  | 'citationStyle'
  | 'paperSize'
  | 'margin'
  | 'font'
  | 'fontSize'
  | 'lineSpacing'
  | 'justify'
  | 'firstLineIndent'
  | 'pageNumbering'
  | 'headingNumbering'
>;

export interface TemplatePreset {
  id: TemplatePresetId;
  label: string;
  settings: PresetSettings;
}

export const TEMPLATE_PRESETS: TemplatePreset[] = [
  {
    id: 'essay',
    label: 'Essay',
    settings: {
      titleLayout: 'inline',
      abstract: false,
      toc: false,
      bibliography: true,
      runningHeader: false,
      starterSections: 'essay',
      citationStyle: 'apa',
      paperSize: 'a4',
      margin: '2.5cm',
      font: 'default',
      fontSize: '11pt',
      lineSpacing: '1.5',
      justify: true,
      firstLineIndent: false,
      pageNumbering: 'bottom-center',
      headingNumbering: 'none',
    },
  },
  {
    id: 'term-paper',
    label: 'Term paper',
    settings: {
      titleLayout: 'page',
      abstract: false,
      toc: true,
      bibliography: true,
      runningHeader: true,
      starterSections: 'essay',
      citationStyle: 'apa',
      paperSize: 'a4',
      margin: '2.5cm',
      font: 'default',
      fontSize: '11pt',
      lineSpacing: '1.5',
      justify: true,
      firstLineIndent: false,
      pageNumbering: 'bottom-right',
      headingNumbering: '1.1',
    },
  },
  {
    id: 'research-paper',
    label: 'Research paper',
    settings: {
      titleLayout: 'inline',
      abstract: true,
      toc: false,
      bibliography: true,
      runningHeader: false,
      starterSections: 'research',
      citationStyle: 'apa',
      paperSize: 'a4',
      margin: '2.5cm',
      font: 'default',
      fontSize: '11pt',
      lineSpacing: 'single',
      justify: true,
      firstLineIndent: false,
      pageNumbering: 'bottom-center',
      headingNumbering: '1.1',
    },
  },
  {
    id: 'apa',
    label: 'APA 7',
    settings: {
      titleLayout: 'page',
      abstract: true,
      toc: false,
      bibliography: true,
      runningHeader: true,
      starterSections: 'minimal',
      citationStyle: 'apa',
      paperSize: 'us-letter',
      margin: '1in',
      font: 'default',
      fontSize: '12pt',
      lineSpacing: 'double',
      justify: false,
      firstLineIndent: true,
      pageNumbering: 'top-right',
      headingNumbering: 'none',
    },
  },
];

interface LocaleStrings {
  untitled: string;
  abstract: string;
  abstractComment: string;
  author: string;
  studentId: string;
  email: string;
  course: string;
  lecturer: string;
  date: string;
  dateFormat: string;
  sections: {
    intro: string;
    body: string;
    conclusion: string;
    methods: string;
    results: string;
    discussion: string;
  };
}

const LOCALES: Record<TypstLanguage, LocaleStrings> = {
  en: {
    untitled: 'Paper Title',
    abstract: 'Abstract',
    abstractComment: 'Write your abstract here.',
    author: 'Author',
    studentId: 'Student ID',
    email: 'Email',
    course: 'Course',
    lecturer: 'Lecturer',
    date: 'Date',
    dateFormat: '[month repr:long] [day], [year]',
    sections: {
      intro: 'Introduction',
      body: 'Main Body',
      conclusion: 'Conclusion',
      methods: 'Methods',
      results: 'Results',
      discussion: 'Discussion',
    },
  },
  de: {
    untitled: 'Titel der Arbeit',
    abstract: 'Zusammenfassung',
    abstractComment: 'Kurze Zusammenfassung der Arbeit.',
    author: 'Verfasser/in',
    studentId: 'Matrikelnummer',
    email: 'E-Mail',
    course: 'Kurs',
    lecturer: 'Dozent/in',
    date: 'Datum',
    dateFormat: '[day].[month].[year]',
    sections: {
      intro: 'Einleitung',
      body: 'Hauptteil',
      conclusion: 'Fazit',
      methods: 'Methodik',
      results: 'Ergebnisse',
      discussion: 'Diskussion',
    },
  },
  fr: {
    untitled: 'Titre du document',
    abstract: 'Résumé',
    abstractComment: 'Rédigez votre résumé ici.',
    author: 'Auteur',
    studentId: 'Numéro étudiant',
    email: 'E-mail',
    course: 'Cours',
    lecturer: 'Enseignant',
    date: 'Date',
    dateFormat: '[day]/[month]/[year]',
    sections: {
      intro: 'Introduction',
      body: 'Développement',
      conclusion: 'Conclusion',
      methods: 'Méthodologie',
      results: 'Résultats',
      discussion: 'Discussion',
    },
  },
  es: {
    untitled: 'Título del trabajo',
    abstract: 'Resumen',
    abstractComment: 'Escriba su resumen aquí.',
    author: 'Autor',
    studentId: 'Matrícula',
    email: 'Correo',
    course: 'Curso',
    lecturer: 'Docente',
    date: 'Fecha',
    dateFormat: '[day]/[month]/[year]',
    sections: {
      intro: 'Introducción',
      body: 'Desarrollo',
      conclusion: 'Conclusión',
      methods: 'Metodología',
      results: 'Resultados',
      discussion: 'Discusión',
    },
  },
  it: {
    untitled: 'Titolo',
    abstract: 'Sommario',
    abstractComment: 'Scrivi qui il sommario.',
    author: 'Autore',
    studentId: 'Matricola',
    email: 'Email',
    course: 'Corso',
    lecturer: 'Docente',
    date: 'Data',
    dateFormat: '[day]/[month]/[year]',
    sections: {
      intro: 'Introduzione',
      body: 'Svolgimento',
      conclusion: 'Conclusione',
      methods: 'Metodologia',
      results: 'Risultati',
      discussion: 'Discussione',
    },
  },
  nl: {
    untitled: 'Titel',
    abstract: 'Samenvatting',
    abstractComment: 'Schrijf hier uw samenvatting.',
    author: 'Auteur',
    studentId: 'Studentnummer',
    email: 'E-mail',
    course: 'Vak',
    lecturer: 'Docent',
    date: 'Datum',
    dateFormat: '[day]-[month]-[year]',
    sections: {
      intro: 'Inleiding',
      body: 'Kern',
      conclusion: 'Conclusie',
      methods: 'Methode',
      results: 'Resultaten',
      discussion: 'Discussie',
    },
  },
  pt: {
    untitled: 'Título',
    abstract: 'Resumo',
    abstractComment: 'Escreva seu resumo aqui.',
    author: 'Autor',
    studentId: 'Matrícula',
    email: 'E-mail',
    course: 'Curso',
    lecturer: 'Docente',
    date: 'Data',
    dateFormat: '[day]/[month]/[year]',
    sections: {
      intro: 'Introdução',
      body: 'Desenvolvimento',
      conclusion: 'Conclusão',
      methods: 'Metodologia',
      results: 'Resultados',
      discussion: 'Discussão',
    },
  },
  sv: {
    untitled: 'Titel',
    abstract: 'Sammanfattning',
    abstractComment: 'Skriv din sammanfattning här.',
    author: 'Författare',
    studentId: 'Student-ID',
    email: 'E-post',
    course: 'Kurs',
    lecturer: 'Handledare',
    date: 'Datum',
    dateFormat: '[year]-[month]-[day]',
    sections: {
      intro: 'Inledning',
      body: 'Huvuddel',
      conclusion: 'Slutsats',
      methods: 'Metod',
      results: 'Resultat',
      discussion: 'Diskussion',
    },
  },
  da: {
    untitled: 'Titel',
    abstract: 'Resumé',
    abstractComment: 'Skriv dit resumé her.',
    author: 'Forfatter',
    studentId: 'Studienummer',
    email: 'E-mail',
    course: 'Kursus',
    lecturer: 'Underviser',
    date: 'Dato',
    dateFormat: '[day].[month].[year]',
    sections: {
      intro: 'Indledning',
      body: 'Hovedafsnit',
      conclusion: 'Konklusion',
      methods: 'Metode',
      results: 'Resultater',
      discussion: 'Diskussion',
    },
  },
  nb: {
    untitled: 'Tittel',
    abstract: 'Sammendrag',
    abstractComment: 'Skriv sammendraget her.',
    author: 'Forfatter',
    studentId: 'Studentnummer',
    email: 'E-post',
    course: 'Emne',
    lecturer: 'Foreleser',
    date: 'Dato',
    dateFormat: '[day].[month].[year]',
    sections: {
      intro: 'Innledning',
      body: 'Hoveddel',
      conclusion: 'Konklusjon',
      methods: 'Metode',
      results: 'Resultater',
      discussion: 'Diskusjon',
    },
  },
  pl: {
    untitled: 'Tytuł pracy',
    abstract: 'Streszczenie',
    abstractComment: 'Napisz streszczenie tutaj.',
    author: 'Autor',
    studentId: 'Nr indeksu',
    email: 'E-mail',
    course: 'Przedmiot',
    lecturer: 'Prowadzący',
    date: 'Data',
    dateFormat: '[day].[month].[year]',
    sections: {
      intro: 'Wstęp',
      body: 'Rozwinięcie',
      conclusion: 'Podsumowanie',
      methods: 'Metodologia',
      results: 'Wyniki',
      discussion: 'Dyskusja',
    },
  },
};

export function createDefaultTemplateOptions(
  overrides: Partial<TypstTemplateOptions> = {},
): TypstTemplateOptions {
  return {
    title: '',
    subtitle: '',
    author: '',
    studentId: '',
    email: '',
    institution: '',
    course: '',
    lecturer: '',
    dateMode: 'auto',
    customDate: '',
    language: 'en',
    ...TEMPLATE_PRESETS[0].settings,
    ...overrides,
  };
}

export function applyTemplatePreset(
  current: TypstTemplateOptions,
  presetId: TemplatePresetId,
): TypstTemplateOptions {
  const preset = TEMPLATE_PRESETS.find(({ id }) => id === presetId);
  if (!preset) return current;
  return {
    ...current,
    ...preset.settings,
  };
}

export function normalizeTypstFilePath(name: string): string {
  const cleaned = name
    .trim()
    .replace(/\\/g, '/')
    .replace(/^typst\//i, '')
    .replace(/^\//, '')
    .replace(/\.typ$/i, '');
  return `typst/${cleaned}.typ`;
}

export function suggestTypstFileName(existingPaths: readonly string[]): string {
  const used = new Set(existingPaths.map((path) => path.toLowerCase()));
  if (!used.has('typst/main.typ')) return 'main';
  if (!used.has('typst/paper.typ')) return 'paper';
  for (let index = 2; ; index++) {
    if (!used.has(`typst/paper-${index}.typ`)) return `paper-${index}`;
  }
}

export function bibliographyPathForTypstFile(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalized.split('/').filter(Boolean);
  const depth = Math.max(1, segments.length - 1);
  return `${'../'.repeat(depth)}references.bib`;
}

export function escapeTypstString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r\n?|\n/g, '\\n');
}

export function escapeTypstContent(value: string): string {
  return value
    .replace(/\r\n?|\n/g, ' ')
    .replace(/[\\#$*_`@<>[\]~]/g, (char) => `\\${char}`)
    .replace(/\/(?=[/*])/g, '\\/')
    .replace(/^([=+-])(?=\s|$)/, '\\$1');
}

function clean(value: string): string {
  return value.trim();
}

function dateExpression(
  options: TypstTemplateOptions,
  locale: LocaleStrings,
): string | null {
  if (options.dateMode === 'none') return null;
  if (options.dateMode === 'custom') {
    const value = clean(options.customDate);
    return value ? escapeTypstContent(value) : null;
  }
  return `#datetime.today().display("${locale.dateFormat}")`;
}

function formatPageRule(
  options: TypstTemplateOptions,
  displayTitle: string,
): string {
  const args: string[] = [
    `paper: "${options.paperSize}"`,
    `margin: ${options.margin}`,
  ];

  if (options.pageNumbering === 'bottom-center') {
    args.push('numbering: "1"');
  } else if (options.pageNumbering === 'bottom-right') {
    args.push('numbering: "1"', 'number-align: bottom + right');
  } else if (options.pageNumbering === 'top-right') {
    args.push('numbering: "1"', 'number-align: top + right');
  } else if (options.pageNumbering === 'x-of-y') {
    args.push('numbering: "1 / 1"');
  }

  if (options.runningHeader) {
    const headerTitle = `text(size: 9pt, fill: luma(120))[${escapeTypstContent(displayTitle)}]`;
    if (options.pageNumbering === 'top-right') {
      if (options.titleLayout === 'page') {
        args.push(
          `header: context grid(\n    columns: (1fr, auto),\n    ${headerTitle},\n    counter(page).display(),\n  )`,
        );
      } else {
        args.push(
          `header: context grid(\n    columns: (1fr, auto),\n    if counter(page).get().first() > 1 { ${headerTitle} },\n    counter(page).display(),\n  )`,
        );
      }
    } else if (options.titleLayout === 'page') {
      args.push(`header: align(right, ${headerTitle})`);
    } else {
      args.push(
        `header: context if counter(page).get().first() > 1 {\n    align(right, ${headerTitle})\n  }`,
      );
    }
  }

  if (args.length <= 3 && !options.runningHeader) {
    return `#set page(${args.join(', ')})`;
  }
  return `#set page(\n  ${args.join(',\n  ')},\n)`;
}

function formatTitlePage(
  options: TypstTemplateOptions,
  displayTitle: string,
  locale: LocaleStrings,
): string {
  const pageArgs: string[] = [];
  if (options.pageNumbering !== 'none') pageArgs.push('numbering: none');
  if (options.runningHeader) pageArgs.push('header: none');
  const pageHeader = pageArgs.length
    ? `#page(${pageArgs.join(', ')})[`
    : '#page[';

  const institution = clean(options.institution);
  const subtitle = clean(options.subtitle);
  const course = clean(options.course);
  const lecturer = clean(options.lecturer);
  const author = clean(options.author);
  const studentId = clean(options.studentId);
  const email = clean(options.email);
  const date = dateExpression(options, locale);

  const centerLines: string[] = [];
  if (institution) {
    centerLines.push(`    ${escapeTypstContent(institution)}`, '');
  }
  centerLines.push('    #v(1fr)');
  centerLines.push(
    `    #text(size: 22pt, weight: "bold")[${escapeTypstContent(displayTitle)}]`,
  );
  if (subtitle) {
    centerLines.push('    #v(0.4em)');
    centerLines.push(
      `    #text(size: 13pt, fill: luma(80))[${escapeTypstContent(subtitle)}]`,
    );
  }
  centerLines.push('    #v(1.5fr)');

  const metaRows: [string, string][] = [];
  if (course) metaRows.push([locale.course, escapeTypstContent(course)]);
  if (lecturer) metaRows.push([locale.lecturer, escapeTypstContent(lecturer)]);
  if (author) metaRows.push([locale.author, escapeTypstContent(author)]);
  if (studentId)
    metaRows.push([locale.studentId, escapeTypstContent(studentId)]);
  if (email) metaRows.push([locale.email, escapeTypstContent(email)]);
  if (date) metaRows.push([locale.date, date]);

  const inner: string[] = [`  #align(center)[\n${centerLines.join('\n')}\n  ]`];
  if (metaRows.length) {
    const gridRows = metaRows
      .map(([label, value]) => `    [*${label}*], [${value}],`)
      .join('\n');
    inner.push(
      `  #grid(\n    columns: (auto, 1fr),\n    row-gutter: 0.6em,\n    column-gutter: 1.5em,\n${gridRows}\n  )`,
    );
  }

  const lines = [`${pageHeader}\n${inner.join('\n\n')}\n]`];
  if (options.pageNumbering !== 'none') {
    lines.push('#counter(page).update(1)');
  }
  return lines.join('\n');
}

function formatInlineTitle(
  options: TypstTemplateOptions,
  displayTitle: string,
  locale: LocaleStrings,
): string {
  const subtitle = clean(options.subtitle);
  const author = clean(options.author);
  const studentId = clean(options.studentId);
  const email = clean(options.email);
  const institution = clean(options.institution);
  const course = clean(options.course);
  const lecturer = clean(options.lecturer);
  const date = dateExpression(options, locale);

  const authorPart = [
    author ? escapeTypstContent(author) : '',
    studentId ? `(${escapeTypstContent(studentId)})` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const studentLine = [authorPart, email ? escapeTypstContent(email) : '']
    .filter(Boolean)
    .join(' · ');

  const courseLine = [
    institution ? escapeTypstContent(institution) : '',
    course ? escapeTypstContent(course) : '',
    lecturer ? `${locale.lecturer}: ${escapeTypstContent(lecturer)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const metaLines = [studentLine, courseLine, date].filter(
    (entry): entry is string => Boolean(entry),
  );

  const lines = [
    '#align(center)[',
    `  #text(size: 18pt, weight: "bold")[${escapeTypstContent(displayTitle)}]`,
  ];
  if (subtitle) {
    lines.push('  #v(0.2em)');
    lines.push(
      `  #text(size: 12pt, fill: luma(80))[${escapeTypstContent(subtitle)}]`,
    );
  }
  if (metaLines.length) {
    lines.push('', '  #v(0.5em)');
    for (let index = 0; index < metaLines.length; index++) {
      const suffix = index < metaLines.length - 1 ? ' \\' : '';
      lines.push(`  ${metaLines[index]}${suffix}`);
    }
  }
  lines.push(']', '', '#v(1.5em)');
  return lines.join('\n');
}

export function generateTypstTemplate(options: TypstTemplateOptions): string {
  const locale = LOCALES[options.language] ?? LOCALES.en;
  const title = clean(options.title);
  const author = clean(options.author);
  const displayTitle = title || locale.untitled;

  const preamble: string[] = [];

  const docArgs: string[] = [];
  if (title) docArgs.push(`title: "${escapeTypstString(title)}"`);
  if (author) docArgs.push(`author: "${escapeTypstString(author)}"`);
  if (docArgs.length) preamble.push(`#set document(${docArgs.join(', ')})`);

  preamble.push(formatPageRule(options, displayTitle));

  const textArgs: string[] = [];
  if (options.font === 'new-computer-modern') {
    textArgs.push('font: "New Computer Modern"');
  }
  textArgs.push(`lang: "${options.language}"`, `size: ${options.fontSize}`);
  preamble.push(`#set text(${textArgs.join(', ')})`);

  const parArgs: string[] = [];
  if (options.justify) parArgs.push('justify: true');
  if (options.lineSpacing === '1.5') parArgs.push('leading: 1em');
  else if (options.lineSpacing === 'double') parArgs.push('leading: 1.5em');
  if (options.firstLineIndent) {
    parArgs.push(
      `first-line-indent: ${options.margin === '1in' ? '0.5in' : '1.2em'}`,
    );
  }
  if (parArgs.length) preamble.push(`#set par(${parArgs.join(', ')})`);

  if (options.headingNumbering !== 'none') {
    preamble.push(`#set heading(numbering: "${options.headingNumbering}")`);
  }

  if (!options.bibliography) {
    preamble.push(`#set cite(style: "${options.citationStyle}")`);
  }

  const blocks: string[] = [preamble.join('\n')];

  blocks.push(
    options.titleLayout === 'page'
      ? formatTitlePage(options, displayTitle, locale)
      : formatInlineTitle(options, displayTitle, locale),
  );

  if (options.abstract) {
    const headingArgs =
      options.headingNumbering !== 'none'
        ? 'outlined: false, numbering: none'
        : 'outlined: false';
    const abstractLines = [
      `#heading(${headingArgs})[${locale.abstract}]`,
      `// ${locale.abstractComment}`,
    ];
    if (options.titleLayout === 'page') {
      abstractLines.push('', '#pagebreak()');
    }
    blocks.push(abstractLines.join('\n'));
  }

  if (options.toc) {
    const tocLines = ['#outline(indent: auto)'];
    if (options.titleLayout === 'page') {
      tocLines.push('#pagebreak()');
    } else if (options.starterSections !== 'none' || options.bibliography) {
      tocLines.push('', '#v(1.5em)');
    }
    blocks.push(tocLines.join('\n'));
  }

  const sectionList: string[] = [];
  if (options.starterSections === 'minimal') {
    sectionList.push(locale.sections.intro);
  } else if (options.starterSections === 'essay') {
    sectionList.push(
      locale.sections.intro,
      locale.sections.body,
      locale.sections.conclusion,
    );
  } else if (options.starterSections === 'research') {
    sectionList.push(
      locale.sections.intro,
      locale.sections.methods,
      locale.sections.results,
      locale.sections.discussion,
    );
  }
  if (sectionList.length) {
    blocks.push(sectionList.map((heading) => `= ${heading}`).join('\n\n'));
  }

  if (options.bibliography) {
    const bibPath = options.bibliographyPath ?? '../references.bib';
    blocks.push(
      `#bibliography("${escapeTypstString(bibPath)}", style: "${options.citationStyle}")`,
    );
  }

  return `${blocks.join('\n\n')}\n`;
}

const STORAGE_KEY = 'maple.typstTemplateDefaults.v1';

interface SavedTemplateDefaults {
  author?: string;
  studentId?: string;
  email?: string;
  institution?: string;
  language?: TypstLanguage;
  citationStyle?: CitationStyle;
  paperSize?: PaperSize;
}

const validLanguages = new Set<string>(LANGUAGE_OPTIONS.map((o) => o.value));
const validCitationStyles = new Set<string>(
  CITATION_STYLE_OPTIONS.map((o) => o.value),
);
const validPaperSizes = new Set<string>(PAPER_SIZE_OPTIONS.map((o) => o.value));

export function loadSavedTemplateDefaults(): Partial<TypstTemplateOptions> {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as SavedTemplateDefaults;
    const result: Partial<TypstTemplateOptions> = {};
    if (typeof parsed.author === 'string') result.author = parsed.author;
    if (typeof parsed.studentId === 'string')
      result.studentId = parsed.studentId;
    if (typeof parsed.email === 'string') result.email = parsed.email;
    if (typeof parsed.institution === 'string')
      result.institution = parsed.institution;
    if (
      typeof parsed.language === 'string' &&
      validLanguages.has(parsed.language)
    ) {
      result.language = parsed.language as TypstLanguage;
    }
    if (
      typeof parsed.citationStyle === 'string' &&
      validCitationStyles.has(parsed.citationStyle)
    ) {
      result.citationStyle = parsed.citationStyle as CitationStyle;
    }
    if (
      typeof parsed.paperSize === 'string' &&
      validPaperSizes.has(parsed.paperSize)
    ) {
      result.paperSize = parsed.paperSize as PaperSize;
    }
    return result;
  } catch {
    return {};
  }
}

export function saveTemplateDefaults(options: TypstTemplateOptions): void {
  try {
    const payload: SavedTemplateDefaults = {
      author: options.author,
      studentId: options.studentId,
      email: options.email,
      institution: options.institution,
      language: options.language,
      citationStyle: options.citationStyle,
      paperSize: options.paperSize,
    };
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}
