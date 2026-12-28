import { escapeTypstString } from '@ziegel/editor/typst';
import {
  preferencesKey,
  readStorageRecord,
  savePreferences,
} from '../../lib/storage';
export type TemplatePresetId =
  'essay' | 'term-paper' | 'research-paper' | 'apa';

export type TitleLayout = 'inline' | 'page';

export type PageNumbering =
  'none' | 'bottom-center' | 'bottom-right' | 'top-right' | 'x-of-y';

export type PageNumberingStart = 'first-page' | 'after-title' | 'main-text';

export type FirstPageNumber = 'one' | 'count-earlier' | 'custom';

export type HeadingNumbering = 'none' | '1.1' | '1.' | 'I.A.';

export type PaperSize = 'a4' | 'us-letter';

export type MarginPreset = '2.5cm' | '1in' | '2cm' | '3cm';

export type FontFamily = 'new-computer-modern' | 'libertinus-serif';

export type FontSize = '10pt' | '11pt' | '12pt';

export type LineSpacing = 'single' | '1.5' | 'double';

export type DateMode = 'auto' | 'custom' | 'none';

export type StarterSections = 'none' | 'minimal' | 'essay' | 'research';

export type TypstLanguage =
  'en' | 'de' | 'fr' | 'es' | 'it' | 'nl' | 'pt' | 'sv' | 'da' | 'nb' | 'pl';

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

  splitComponents: boolean;
  titleLayout: TitleLayout;
  abstract: boolean;
  toc: boolean;
  bibliography: boolean;
  bibliographyPath?: string;
  runningHeader: boolean;
  wordCount: boolean;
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
  pageNumberingStart: PageNumberingStart;
  firstPageNumber: FirstPageNumber;
  customPageNumber: string;
  romanFrontMatter: boolean;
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
  { value: 'bottom-center', label: 'Bottom center' },
  { value: 'bottom-right', label: 'Bottom right' },
  { value: 'top-right', label: 'Top right' },
  { value: 'x-of-y', label: 'Bottom center (1 / N)' },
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
  { value: 'new-computer-modern', label: 'New Computer Modern (Default)' },
  { value: 'libertinus-serif', label: 'Libertinus Serif' },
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
  | 'pageNumberingStart'
  | 'firstPageNumber'
  | 'customPageNumber'
  | 'romanFrontMatter'
  | 'headingNumbering'
>;

export interface TemplatePreset {
  id: TemplatePresetId;
  label: string;
  settings: PresetSettings;
}

const BASE_PRESET: PresetSettings = {
  titleLayout: 'inline',
  abstract: false,
  toc: false,
  bibliography: true,
  runningHeader: false,
  starterSections: 'essay',
  citationStyle: 'apa',
  paperSize: 'a4',
  margin: '2.5cm',
  font: 'new-computer-modern',
  fontSize: '11pt',
  lineSpacing: '1.5',
  justify: true,
  firstLineIndent: false,
  pageNumbering: 'bottom-center',
  pageNumberingStart: 'first-page',
  firstPageNumber: 'one',
  customPageNumber: '1',
  romanFrontMatter: false,
  headingNumbering: 'none',
};

export const TEMPLATE_PRESETS: TemplatePreset[] = [
  { id: 'essay', label: 'Essay', settings: BASE_PRESET },
  {
    id: 'term-paper',
    label: 'Term paper',
    settings: {
      ...BASE_PRESET,
      titleLayout: 'page',
      toc: true,
      runningHeader: true,
      pageNumbering: 'bottom-right',
      pageNumberingStart: 'main-text',
      headingNumbering: '1.1',
    },
  },
  {
    id: 'research-paper',
    label: 'Research paper',
    settings: {
      ...BASE_PRESET,
      abstract: true,
      starterSections: 'research',
      lineSpacing: 'single',
      headingNumbering: '1.1',
    },
  },
  {
    id: 'apa',
    label: 'APA 7',
    settings: {
      ...BASE_PRESET,
      titleLayout: 'page',
      abstract: true,
      runningHeader: true,
      starterSections: 'minimal',
      paperSize: 'us-letter',
      margin: '1in',
      fontSize: '12pt',
      lineSpacing: 'double',
      justify: false,
      firstLineIndent: true,
      pageNumbering: 'top-right',
    },
  },
];

interface LocaleStrings {
  untitled: string;
  abstract: string;
  abstractComment: string;
  studentId: string;
  email: string;
  course: string;
  lecturer: string;
  date: string;
  wordCount: string;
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
    studentId: 'Student ID',
    email: 'Email',
    course: 'Course',
    lecturer: 'Lecturer',
    date: 'Date',
    wordCount: 'Word count',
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
    studentId: 'Matrikelnummer',
    email: 'E-Mail',
    course: 'Kurs',
    lecturer: 'Dozent/in',
    date: 'Datum',
    wordCount: 'Wortzahl',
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
    studentId: 'Numéro étudiant',
    email: 'E-mail',
    course: 'Cours',
    lecturer: 'Enseignant',
    date: 'Date',
    wordCount: 'Nombre de mots',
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
    studentId: 'Matrícula',
    email: 'Correo',
    course: 'Curso',
    lecturer: 'Docente',
    date: 'Fecha',
    wordCount: 'Número de palabras',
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
    studentId: 'Matricola',
    email: 'Email',
    course: 'Corso',
    lecturer: 'Docente',
    date: 'Data',
    wordCount: 'Numero di parole',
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
    studentId: 'Studentnummer',
    email: 'E-mail',
    course: 'Vak',
    lecturer: 'Docent',
    date: 'Datum',
    wordCount: 'Aantal woorden',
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
    studentId: 'Matrícula',
    email: 'E-mail',
    course: 'Curso',
    lecturer: 'Docente',
    date: 'Data',
    wordCount: 'Número de palavras',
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
    studentId: 'Student-ID',
    email: 'E-post',
    course: 'Kurs',
    lecturer: 'Handledare',
    date: 'Datum',
    wordCount: 'Antal ord',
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
    studentId: 'Studienummer',
    email: 'E-mail',
    course: 'Kursus',
    lecturer: 'Underviser',
    date: 'Dato',
    wordCount: 'Antal ord',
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
    studentId: 'Studentnummer',
    email: 'E-post',
    course: 'Emne',
    lecturer: 'Foreleser',
    date: 'Dato',
    wordCount: 'Antall ord',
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
    studentId: 'Nr indeksu',
    email: 'E-mail',
    course: 'Przedmiot',
    lecturer: 'Prowadzący',
    date: 'Data',
    wordCount: 'Liczba słów',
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

function pageNumberingStartOptions(
  options: TypstTemplateOptions,
): SelectOption<PageNumberingStart>[] {
  const starts: SelectOption<PageNumberingStart>[] = [
    { value: 'first-page', label: 'First page' },
  ];
  if (options.titleLayout === 'page') {
    starts.push({ value: 'after-title', label: 'After title page' });
  }
  if (options.titleLayout === 'page' || options.abstract || options.toc) {
    const locale = LOCALES[options.language] ?? LOCALES.en;
    starts.push({
      value: 'main-text',
      label:
        options.starterSections === 'none'
          ? 'Main text'
          : locale.sections.intro,
    });
  }
  return starts;
}

function validCustomPageNumber(value: string): boolean {
  const number = Number(value);
  return /^[0-9]+$/.test(value) && Number.isSafeInteger(number) && number > 0;
}

export function resolvePageNumbering(options: TypstTemplateOptions) {
  const starts = pageNumberingStartOptions(options);
  const start =
    starts.find(({ value }) => value === options.pageNumberingStart) ??
    starts[0];
  const enabled = options.pageNumbering !== 'none';
  const romanAvailable =
    start.value === 'main-text' && (options.toc || options.abstract);
  const roman = romanAvailable && options.romanFrontMatter;
  const customValid = validCustomPageNumber(options.customPageNumber);
  const firstNumber =
    options.firstPageNumber === 'custom' && customValid
      ? Number(options.customPageNumber)
      : 1;
  const countEarlier =
    start.value !== 'first-page' && options.firstPageNumber === 'count-earlier';

  const summary = [
    start.value !== 'first-page' &&
      options.titleLayout === 'page' &&
      'Title page · hidden',
    start.value === 'main-text' &&
      (options.toc || options.abstract) &&
      `Front matter · ${roman ? 'i, ii, …' : 'hidden'}`,
    `${start.label} · ${countEarlier ? 'counts earlier pages' : firstNumber}`,
  ]
    .filter(Boolean)
    .join('  |  ');

  return {
    starts,
    start: start.value,
    romanAvailable,
    roman,
    firstNumber,
    countEarlier,
    summary,
    invalid: enabled && options.firstPageNumber === 'custom' && !customValid,
  };
}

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
    splitComponents: true,
    wordCount: false,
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
    .replace(/^\/+/, '')
    .replace(/^typst\//i, '')
    .replace(/^\/+/, '')
    .replace(/\.typ$/i, '');
  return `typst/${cleaned}.typ`;
}

export function suggestTypstFileName(
  existingPaths: readonly string[],
  folder = '',
): string {
  const used = new Set(existingPaths.map((path) => path.toLowerCase()));
  const prefix = folder
    .replace(/\\/g, '/')
    .replace(/^typst\/?/i, '')
    .replace(/^\/+|\/+$/g, '');
  const directory = prefix ? `typst/${prefix}/` : 'typst/';
  const candidates = prefix ? ['section'] : ['main', 'paper'];
  const base = prefix ? 'section' : 'paper';
  const format = (stem: string) => (prefix ? `${prefix}/${stem}` : stem);
  for (const stem of candidates) {
    if (!used.has(`${directory}${stem}.typ`.toLowerCase())) return format(stem);
  }
  for (let index = 2; ; index++) {
    const stem = `${base}-${index}`;
    if (!used.has(`${directory}${stem}.typ`.toLowerCase())) return format(stem);
  }
}

export function bibliographyPathForTypstFile(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalized.split('/').filter(Boolean);
  const depth = Math.max(1, segments.length - 1);
  return `${'../'.repeat(depth)}references.bib`;
}

export function escapeTypstContent(value: string): string {
  return value
    .replace(/\r\n?|\n/g, ' ')
    .replace(/[\\#$*_`@<>[\]~]/g, (char) => `\\${char}`)
    .replace(/\/(?=[/*])/g, '\\/')
    .replace(/^([=+-])(?=\s|$)/, '\\$1');
}

const PAGE_NUMBER_ALIGN: Partial<Record<PageNumbering, string>> = {
  'bottom-right': 'bottom + right',
  'top-right': 'top + right',
};

const STARTER_SECTION_KEYS: Record<
  StarterSections,
  (keyof LocaleStrings['sections'])[]
> = {
  none: [],
  minimal: ['intro'],
  essay: ['intro', 'body', 'conclusion'],
  research: ['intro', 'methods', 'results', 'discussion'],
};

type PageNumberStyle = 'hidden' | 'roman' | 'decimal';

function formatPageNumbering(
  options: TypstTemplateOptions,
  title: string,
  style: PageNumberStyle,
  anchor?: string,
): string[] {
  const args = [];
  const visible = style !== 'hidden' && options.pageNumbering !== 'none';
  const pattern =
    style === 'roman'
      ? 'i'
      : options.pageNumbering === 'x-of-y'
        ? '1 / 1'
        : '1';
  if (visible) {
    args.push(`numbering: "${pattern}"`);
    const align = PAGE_NUMBER_ALIGN[options.pageNumbering];
    if (align) args.push(`number-align: ${align}`);
  }

  const headerTitle = `text(size: 9pt, fill: luma(120))[${title}]`;
  if (
    visible &&
    options.pageNumbering === 'top-right' &&
    (anchor || options.runningHeader)
  ) {
    const number = anchor
      ? `if start != none and start.location().page() == here().page() {\n      numbering("${pattern}", counter(page).at(start.location()).first())\n    } else {\n      counter(page).display()\n    }`
      : 'counter(page).display()';
    const header = options.runningHeader
      ? `grid(\n      columns: (1fr, auto),\n      if here().page() > 1 { ${headerTitle} },\n      number,\n    )`
      : 'align(right, number)';
    args.push(
      `header: context {\n${anchor ? `    let start = query(<${anchor}>).first(default: none)\n` : ''}    let number = ${number}\n    ${header}\n  }`,
    );
  } else if (options.runningHeader) {
    args.push(
      `header: context if here().page() > 1 {\n    align(right, ${headerTitle})\n  }`,
    );
  }
  return args;
}

function formatPageReset(number: number | 'physical', anchor?: string): string {
  const reset =
    number === 'physical'
      ? '#context counter(page).update(here().page())'
      : `#counter(page).update(${number})`;
  // Headers are placed before the counter update. The anchor lets them read
  // the number at the start of the content on the reset page.
  return anchor ? `${reset}\n#metadata(none) <${anchor}>` : reset;
}

function formatPageRule(args: string[]): string {
  return args.length <= 3 && !args.some((arg) => arg.includes('\n'))
    ? `#set page(${args.join(', ')})`
    : `#set page(\n  ${args.join(',\n  ')},\n)`;
}

function templateMetadata(
  options: TypstTemplateOptions,
  locale: LocaleStrings,
) {
  return {
    title: options.title.trim() || locale.untitled,
    subtitle: options.subtitle.trim(),
    author: options.author.trim(),
    'student-id': options.studentId.trim(),
    email: options.email.trim(),
    institution: options.institution.trim(),
    course: options.course.trim(),
    lecturer: options.lecturer.trim(),
    date: options.dateMode === 'custom' ? options.customDate.trim() : '',
    'word-count': options.wordCount ? '0' : '',
  };
}

type TemplateMetadata = ReturnType<typeof templateMetadata>;

const TITLE_PARAGRAPH =
  '#set par(justify: false, leading: 0.55em, spacing: 0.6em, first-line-indent: 0pt)';

function formatTitlePage(
  options: TypstTemplateOptions,
  info: TemplateMetadata,
  locale: LocaleStrings,
  numbered: boolean,
): string {
  const pageArgs = [
    !numbered && options.pageNumbering !== 'none' && 'numbering: none',
    numbered && options.runningHeader && 'header: auto',
    !numbered &&
      (options.runningHeader || options.pageNumbering === 'top-right') &&
      'header: none',
  ].filter(Boolean);
  const pageHeader = pageArgs.length
    ? `#page(${pageArgs.join(', ')})[`
    : '#page[';

  const { institution, subtitle, date } = info;
  const hasDetails =
    info.course ||
    info.lecturer ||
    info['student-id'] ||
    info.email ||
    info['word-count'];
  const centerLines = [
    ...(institution ? [`    #text(size: 1.1em)[${institution}]`] : []),
    '    #v(1fr)',
    `    #text(size: 22pt, weight: "bold")[${info.title}]`,
    ...(subtitle
      ? [
          '    #v(1.1em, weak: true)',
          `    #text(size: 1.25em, fill: luma(70))[${subtitle}]`,
        ]
      : []),
    ...(info.author
      ? ['    #v(2em, weak: true)', `    #text(size: 1.15em)[${info.author}]`]
      : []),
    ...(!hasDetails && date
      ? ['    #v(1em, weak: true)', `    #text(fill: luma(70))[${date}]`]
      : []),
    '    #v(1.5fr)',
  ];

  const metaRows: [string, string][] = (
    [
      [locale.course, info.course],
      [locale.lecturer, info.lecturer],
      [locale.studentId, info['student-id']],
      [locale.email, info.email],
      [locale.date, hasDetails ? date : ''],
      [locale.wordCount, info['word-count']],
    ] as [string, string][]
  ).filter(([, value]) => Boolean(value));

  const inner = [
    `  ${TITLE_PARAGRAPH}`,
    `  #align(center)[\n${centerLines.join('\n')}\n  ]`,
  ];
  if (metaRows.length) {
    const gridRows = metaRows
      .map(([label, value]) => `    [*${label}*], [${value}],`)
      .join('\n');
    inner.push(
      `  #grid(\n    columns: (auto, 1fr),\n    row-gutter: 0.8em,\n    column-gutter: 1.5em,\n${gridRows}\n  )`,
    );
  }

  return `${pageHeader}\n${inner.join('\n\n')}\n]`;
}

function formatInlineTitle(
  info: TemplateMetadata,
  locale: LocaleStrings,
): string {
  const subtitle = info.subtitle;
  const author = info.author;
  const studentId = info['student-id'];
  const lecturer = info.lecturer;

  const authorPart = [author, studentId && `(${studentId})`]
    .filter(Boolean)
    .join(' ');
  const studentLine = [authorPart, info.email].filter(Boolean).join(' · ');
  const courseLine = [
    info.institution,
    info.course,
    lecturer && `${locale.lecturer}: ${lecturer}`,
  ]
    .filter(Boolean)
    .join(' · ');
  const wordCountLine =
    info['word-count'] && `${locale.wordCount}: ${info['word-count']}`;
  const metaLines = [studentLine, courseLine, info.date, wordCountLine].filter(
    (entry): entry is string => Boolean(entry),
  );

  const lines = [
    '#align(center)[',
    `  ${TITLE_PARAGRAPH}`,
    `  #text(size: 1.7em, weight: "bold")[${info.title}]`,
    ...(subtitle
      ? [
          '  #v(0.9em, weak: true)',
          `  #text(size: 1.15em, fill: luma(70))[${subtitle}]`,
        ]
      : []),
    ...(metaLines.length
      ? [
          '  #v(1.1em, weak: true)',
          '  #set text(size: 0.95em, fill: luma(55))',
          ...metaLines.map(
            (line, index) =>
              `  ${line}${index < metaLines.length - 1 ? ' \\' : ''}`,
          ),
        ]
      : []),
    ']',
    '',
    '#v(2em, weak: true)',
  ];
  return lines.join('\n');
}

function formatSplitTitlePage(
  options: TypstTemplateOptions,
  locale: LocaleStrings,
  numbered: boolean,
): string {
  const pageArgs = [
    !numbered && options.pageNumbering !== 'none' && 'numbering: none',
    numbered && options.runningHeader && 'header: auto',
    !numbered &&
      (options.runningHeader || options.pageNumbering === 'top-right') &&
      'header: none',
  ].filter(Boolean);
  const pageHeader = pageArgs.length
    ? `page(${pageArgs.join(', ')})[`
    : 'page[';

  return `#let title-block(
  title: none,
  subtitle: none,
  author: none,
  student-id: none,
  email: none,
  institution: none,
  course: none,
  lecturer: none,
  date: none,
  word-count: none,
) = {
  let author = if type(author) == array {
    author.filter(x => x not in (none, "", [])).join([, ])
  } else {
    author
  }
  let shown-date = if date == auto {
    datetime.today().display(${typstString(locale.dateFormat)})
  } else if type(date) == datetime {
    date.display(${typstString(locale.dateFormat)})
  } else {
    date
  }
  let shown-word-count = if type(word-count) in (int, float) {
    str(word-count)
  } else {
    word-count
  }
  let details = (
    (${typstString(locale.course)}, course),
    (${typstString(locale.lecturer)}, lecturer),
    (${typstString(locale.studentId)}, student-id),
    (${typstString(locale.email)}, email),
  ).filter(((_, value)) => value not in (none, "", []))
  let has-details = details.len() > 0 or shown-word-count not in (none, false, "", [])
  if has-details and shown-date not in (none, "", []) {
    details.push((${typstString(locale.date)}, shown-date))
  }
  if shown-word-count not in (none, false, "", []) {
    details.push((${typstString(locale.wordCount)}, shown-word-count))
  }

  ${pageHeader}
    ${TITLE_PARAGRAPH}
    #align(center)[
      #if institution not in (none, "", []) [
        #text(size: 1.1em)[#institution]
      ]
      #v(1fr)
      #if title not in (none, "", []) [
        #text(size: 22pt, weight: "bold")[#title]
      ]
      #if subtitle not in (none, "", []) [
        #v(1.1em, weak: true)
        #text(size: 1.25em, fill: luma(70))[#subtitle]
      ]
      #if author not in (none, "", []) [
        #v(2em, weak: true)
        #text(size: 1.15em)[#author]
      ]
      #if not has-details and shown-date not in (none, "", []) [
        #v(1em, weak: true)
        #text(fill: luma(70))[#shown-date]
      ]
      #v(1.5fr)
    ]

    #if details.len() > 0 [
      #grid(
        columns: (auto, 1fr),
        row-gutter: 0.8em,
        column-gutter: 1.5em,
        ..details.map(((label, value)) => ([*#label*], [#value])).flatten(),
      )
    ]
  ]
}
`;
}

function formatSplitInlineTitle(locale: LocaleStrings): string {
  const lecturerLabel = escapeTypstContent(locale.lecturer);
  const wordCountLabel = escapeTypstContent(locale.wordCount);
  return `#let title-block(
  title: none,
  subtitle: none,
  author: none,
  student-id: none,
  email: none,
  institution: none,
  course: none,
  lecturer: none,
  date: none,
  word-count: none,
) = {
  let author = if type(author) == array {
    author.filter(x => x not in (none, "", [])).join([, ])
  } else {
    author
  }
  let shown-date = if date == auto {
    datetime.today().display(${typstString(locale.dateFormat)})
  } else if type(date) == datetime {
    date.display(${typstString(locale.dateFormat)})
  } else {
    date
  }
  let shown-word-count = if type(word-count) in (int, float) {
    str(word-count)
  } else {
    word-count
  }
  let author-part = (
    author,
    if student-id not in (none, "", []) { [(#student-id)] },
  ).filter(x => x not in (none, "", [])).join([ ])
  let student-line = (
    author-part,
    email,
  ).filter(x => x not in (none, "", [])).join([ · ])
  let course-line = (
    institution,
    course,
    if lecturer not in (none, "", []) { [${lecturerLabel}: #lecturer] },
  ).filter(x => x not in (none, "", [])).join([ · ])
  let word-count-line = if shown-word-count not in (none, false, "", []) {
    [${wordCountLabel}: #shown-word-count]
  }
  let meta-lines = (
    student-line,
    course-line,
    shown-date,
    word-count-line,
  ).filter(x => x not in (none, "", []))

  align(center)[
    ${TITLE_PARAGRAPH}
    #if title not in (none, "", []) [
      #text(size: 1.7em, weight: "bold")[#title]
    ]
    #if subtitle not in (none, "", []) [
      #v(0.9em, weak: true)
      #text(size: 1.15em, fill: luma(70))[#subtitle]
    ]
    #if meta-lines.len() > 0 [
      #v(1.1em, weak: true)
      #set text(size: 0.95em, fill: luma(55))
      #meta-lines.join(linebreak())
    ]
  ]

  v(2em, weak: true)
}
`;
}

function documentRule(title: string, author: string): string {
  const args = [
    title && `title: ${title}`,
    author && `author: ${author}`,
  ].filter(Boolean);
  return args.length ? `#set document(${args.join(', ')})` : '';
}

function typstString(value: string): string {
  return `"${escapeTypstString(value)}"`;
}

// Typst measures leading and paragraph spacing from the preceding baseline
// to the next line's top edge. Indented paragraphs keep the line rhythm.
const SPACING = {
  single: {
    leading: '0.65em',
    paragraph: '1.15em',
    above: '1.45em',
    below: '0.7em',
  },
  '1.5': {
    leading: '1em',
    paragraph: '1.5em',
    above: '1.65em',
    below: '0.9em',
  },
  double: {
    leading: '1.5em',
    paragraph: '2em',
    above: '1.9em',
    below: '1.25em',
  },
};

function templateParts(
  options: TypstTemplateOptions,
  locale: LocaleStrings,
  info: TemplateMetadata,
) {
  const numbering = resolvePageNumbering(options);
  const numbered = options.pageNumbering !== 'none';
  const startsAfterTitle = numbered && numbering.start === 'after-title';
  const startsAtMain = numbered && numbering.start === 'main-text';
  const coverNumbered = numbered && numbering.start === 'first-page';
  const initialStyle = startsAtMain
    ? numbering.roman
      ? 'roman'
      : 'hidden'
    : 'decimal';
  const afterTitleNumber =
    startsAfterTitle && !numbering.countEarlier
      ? numbering.firstNumber
      : startsAtMain && numbering.roman && options.titleLayout === 'page'
        ? 1
        : undefined;
  const resetOnFirstPage = coverNumbered && numbering.firstNumber !== 1;
  const resetAtMain =
    startsAtMain && (!numbering.countEarlier || numbering.roman);
  const topRight = options.pageNumbering === 'top-right';
  const initialAnchor =
    topRight &&
    (afterTitleNumber !== undefined ||
      (resetOnFirstPage && options.titleLayout === 'inline'))
      ? 'ziegel-page-numbering-start'
      : undefined;
  const mainAnchor =
    topRight && resetAtMain ? 'ziegel-main-numbering-start' : undefined;
  const textArgs = [
    options.font === 'new-computer-modern' && 'font: "New Computer Modern"',
    `lang: ${options.splitComponents ? 'lang' : `"${options.language}"`}`,
    `size: ${options.fontSize}`,
  ].filter(Boolean);
  const { leading, paragraph, above, below } = SPACING[options.lineSpacing];
  const parArgs = [
    options.justify && 'justify: true',
    `leading: ${leading}`,
    `spacing: ${options.firstLineIndent ? leading : paragraph}`,
  ].filter(Boolean);
  const citeStyle = options.splitComponents
    ? 'citation-style'
    : `"${options.citationStyle}"`;

  const layout = [
    formatPageRule([
      `paper: "${options.paperSize}"`,
      `margin: ${options.margin}`,
      ...formatPageNumbering(options, info.title, initialStyle, initialAnchor),
    ]),
    `#set text(${textArgs.join(', ')})`,
    `#set par(${parArgs.join(', ')})`,
    `#show heading: set block(above: ${above}, below: ${below})`,
    '#show heading: set par(leading: 0.5em)',
    options.headingNumbering !== 'none'
      ? `#set heading(numbering: "${options.headingNumbering}")`
      : '',
    !options.bibliography ? `#set cite(style: ${citeStyle})` : '',
    resetOnFirstPage
      ? formatPageReset(numbering.firstNumber, initialAnchor)
      : '',
  ].filter(Boolean);

  const titleInfo =
    options.dateMode === 'auto'
      ? { ...info, date: `#datetime.today().display("${locale.dateFormat}")` }
      : info;
  const titleBlock = options.splitComponents
    ? options.titleLayout === 'page'
      ? formatSplitTitlePage(options, locale, coverNumbered)
      : formatSplitInlineTitle(locale)
    : options.titleLayout === 'page'
      ? formatTitlePage(options, titleInfo, locale, coverNumbered)
      : formatInlineTitle(titleInfo, locale);

  const frontMatter: string[] = [];
  if (afterTitleNumber !== undefined) {
    frontMatter.push(formatPageReset(afterTitleNumber, initialAnchor));
  }
  if (options.toc) {
    const outline = ['#outline(indent: auto)'];
    if (!startsAtMain || options.abstract) {
      outline.push(
        options.titleLayout === 'page'
          ? '#pagebreak(weak: true)'
          : '#v(2em, weak: true)',
      );
    }
    frontMatter.push(
      options.splitComponents
        ? `#if toc [\n${indentTypst(outline.join('\n'))}\n]`
        : outline.join('\n'),
    );
  }

  const abstractPrompt = `// ${locale.abstractComment}`;
  if (options.abstract) {
    const abstract = [
      `#heading(outlined: false, numbering: none)[${locale.abstract}]`,
      options.splitComponents ? '#abstract' : abstractPrompt,
    ];
    if (options.titleLayout === 'page' && !startsAtMain) {
      abstract.push('#pagebreak(weak: true)');
    }
    frontMatter.push(
      options.splitComponents
        ? `#if abstract not in (none, "", []) [\n${indentTypst(abstract.join('\n'))}\n]`
        : abstract.join('\n'),
    );
  }

  if (startsAtMain) {
    const mainNumbering = [
      formatPageRule(
        formatPageNumbering(options, info.title, 'decimal', mainAnchor),
      ),
    ];
    if (resetAtMain) {
      mainNumbering.push(
        formatPageReset(
          numbering.countEarlier ? 'physical' : numbering.firstNumber,
          mainAnchor,
        ),
      );
    }
    frontMatter.push(mainNumbering.join('\n'));
  }

  if (options.firstLineIndent) {
    const amount = options.margin === '1in' ? '0.5in' : '1.2em';
    frontMatter.push(
      `#set par(first-line-indent: (amount: ${amount}, all: true))`,
    );
  }

  const sections = STARTER_SECTION_KEYS[options.starterSections]
    .map((key) => `= ${locale.sections[key]}`)
    .join('\n\n');

  // Keep the bibliography available for resolving @keys even before the
  // first citation or when rendering is toggled off via show-bibliography.
  const bibliography = options.bibliography
    ? [
        ...(options.splitComponents
          ? [
              '#show bibliography: it => if show-bibliography {',
              '  context if it.full or query(cite).len() > 0 {',
              '    pagebreak(weak: true)',
              '    it',
              '  }',
              '}',
            ]
          : [
              '#show bibliography: it => context if it.full or query(cite).len() > 0 {',
              '  pagebreak(weak: true)',
              '  it',
              '}',
            ]),
        `#bibliography(${typstString(options.bibliographyPath ?? '../references.bib')}, style: ${citeStyle})`,
      ].join('\n')
    : '';

  return {
    layout,
    titleBlock,
    frontMatter,
    abstractPrompt,
    sections,
    bibliography,
  };
}

export function generateTypstTemplate(options: TypstTemplateOptions): string {
  const locale = LOCALES[options.language] ?? LOCALES.en;
  const metadata = templateMetadata(options, locale);
  const info = { ...metadata };
  for (const key of Object.keys(info) as (keyof TemplateMetadata)[]) {
    info[key] = escapeTypstContent(info[key]);
  }
  const { layout, titleBlock, frontMatter, sections, bibliography } =
    templateParts({ ...options, splitComponents: false }, locale, info);
  const document = documentRule(
    options.title.trim() && typstString(metadata.title),
    metadata.author && typstString(metadata.author),
  );
  const preamble = [document, ...layout].filter(Boolean).join('\n');
  const blocks = [preamble, titleBlock, ...frontMatter, sections];
  if (bibliography) blocks.push(bibliography);
  return `${blocks.join('\n\n')}\n`;
}

function resolveComponentLocation(
  directory: string,
  stem: string,
  targetPath: string,
  existingPaths: readonly string[],
  existingFolders?: readonly string[],
): { folder: string; stem: string } {
  const used = new Set(existingPaths.map((entry) => entry.toLowerCase()));
  used.add(targetPath.toLowerCase());
  const folderSet = existingFolders
    ? new Set(existingFolders.map((entry) => entry.toLowerCase()))
    : undefined;
  const isBlockedFile = (folderPath: string) => {
    const key = folderPath.toLowerCase();
    if (!used.has(key)) return false;
    if (folderSet) return !folderSet.has(key);
    // Without an explicit folder list, treat `folderPath` as a folder when any
    // child path exists under it, and as a blocking file otherwise.
    return !existingPaths.some((entry) =>
      entry.toLowerCase().startsWith(`${key}/`),
    );
  };
  let folder = 'components';
  for (let index = 2; isBlockedFile(`${directory}${folder}`); index++) {
    folder = `components-${index}`;
  }
  const available = (candidate: string) =>
    !used.has(`${directory}${folder}/${candidate}-layout.typ`.toLowerCase()) &&
    !used.has(`${directory}${folder}/${candidate}-title.typ`.toLowerCase());
  if (available(stem)) return { folder, stem };
  for (let index = 2; ; index++) {
    const candidate = `${stem}-${index}`;
    if (available(candidate)) return { folder, stem: candidate };
  }
}

export function generateTypstTemplateFiles(
  path: string,
  options: TypstTemplateOptions,
  existingPaths: readonly string[] = [],
  existingFolders?: readonly string[],
) {
  const bibliographyPath =
    options.bibliographyPath ?? bibliographyPathForTypstFile(path);
  if (!options.splitComponents) {
    return {
      content: generateTypstTemplate({ ...options, bibliographyPath }),
      components: [],
    };
  }

  const locale = LOCALES[options.language] ?? LOCALES.en;
  const metadata = templateMetadata(options, locale);
  const directory = path.slice(0, path.lastIndexOf('/') + 1);
  const stem = path.slice(directory.length, -4);
  const component = resolveComponentLocation(
    directory,
    stem,
    path,
    existingPaths,
    existingFolders,
  );
  const layoutPath = `${component.folder}/${component.stem}-layout.typ`;
  const titleFile = `${component.stem}-title.typ`;
  const info: TemplateMetadata = {
    title: '#title',
    subtitle: '#subtitle',
    author: '#author',
    'student-id': '#student-id',
    email: '#email',
    institution: '#institution',
    course: '#course',
    lecturer: '#lecturer',
    date: '#date',
    'word-count': '#word-count',
  };
  // Relative bibliography paths now resolve from the layout component.
  const {
    layout,
    titleBlock,
    frontMatter,
    abstractPrompt,
    sections,
    bibliography,
  } = templateParts(
    {
      ...options,
      bibliographyPath: bibliographyPath.startsWith('/')
        ? bibliographyPath
        : `../${bibliographyPath}`,
    },
    locale,
    info,
  );

  const placeholderCheck = options.title.trim()
    ? '(none, "", [])'
    : `(none, "", [], ${typstString(locale.untitled)})`;
  const document = [
    '#set document(',
    `  title: if title not in ${placeholderCheck} { title },`,
    '  author: if type(author) == str and author != "" { author } else if type(author) == array and author.len() > 0 and author.all(a => type(a) == str) { author } else { () },',
    ')',
  ].join('\n');

  const titleBlockCall = [
    '#title-block(',
    '  title: title,',
    '  subtitle: subtitle,',
    '  author: author,',
    '  student-id: student-id,',
    '  email: email,',
    '  institution: institution,',
    '  course: course,',
    '  lecturer: lecturer,',
    '  date: date,',
    '  word-count: word-count,',
    ')',
  ].join('\n');

  const body = [
    [document, ...layout].filter(Boolean).join('\n'),
    titleBlockCall,
    ...frontMatter,
    '#body',
    bibliography,
  ]
    .filter(Boolean)
    .join('\n\n');

  const paperParams = [
    `  title: ${typstString(locale.untitled)},`,
    '  subtitle: none,',
    '  author: none,',
    '  student-id: none,',
    '  email: none,',
    '  institution: none,',
    '  course: none,',
    '  lecturer: none,',
    '  date: none,',
    '  word-count: none,',
    `  lang: ${typstString(options.language)},`,
    ...(options.toc ? ['  toc: false,'] : []),
    `  citation-style: ${typstString(options.citationStyle)},`,
    ...(options.bibliography ? ['  show-bibliography: false,'] : []),
    ...(options.abstract ? ['  abstract: none,'] : []),
    '  body,',
  ];

  const mainArgs: string[] = [];
  for (const key of [
    'title',
    'subtitle',
    'author',
    'student-id',
    'email',
    'institution',
    'course',
    'lecturer',
  ] as const) {
    if (!metadata[key]) continue;
    mainArgs.push(`  ${key}: ${typstString(metadata[key])},`);
  }
  if (options.dateMode === 'auto') {
    mainArgs.push('  date: auto,');
  } else if (metadata.date) {
    mainArgs.push(`  date: ${typstString(metadata.date)},`);
  }
  if (options.wordCount) {
    mainArgs.push('  word-count: 0,');
  }
  mainArgs.push(`  lang: ${typstString(options.language)},`);
  if (options.toc) {
    mainArgs.push('  toc: true,');
  }
  mainArgs.push(`  citation-style: ${typstString(options.citationStyle)},`);
  if (options.bibliography) {
    mainArgs.push('  show-bibliography: true,');
  }
  if (options.abstract) {
    mainArgs.push(`  abstract: [], ${abstractPrompt}`);
  }
  const show = `#show: paper.with(\n${mainArgs.join('\n')}\n)`;

  return {
    content: `#import ${typstString(layoutPath)}: paper\n\n${show}\n\n${sections}${sections ? '\n\n' : ''}`,
    components: [
      {
        path: directory + layoutPath,
        content: `#import ${typstString(titleFile)}: title-block\n\n#let paper(\n${paperParams.join('\n')}\n) = [\n${indentTypst(body)}\n]\n`,
      },
      {
        path: `${directory}${component.folder}/${titleFile}`,
        content: titleBlock,
      },
    ],
  };
}

function indentTypst(code: string): string {
  return code.replace(/^(?=.)/gm, '  ');
}

const STORAGE_KEY = 'ziegel.typstTemplateDefaults.v1';
const SAVED_TEXT_KEYS = [
  'author',
  'studentId',
  'email',
  'institution',
] as const;
const SAVED_ENUM_VALIDATORS = {
  language: new Set<string>(LANGUAGE_OPTIONS.map((o) => o.value)),
  citationStyle: new Set<string>(CITATION_STYLE_OPTIONS.map((o) => o.value)),
  paperSize: new Set<string>(PAPER_SIZE_OPTIONS.map((o) => o.value)),
} as const;

export function loadSavedTemplateDefaults(): Partial<TypstTemplateOptions> {
  const preferred = readStorageRecord(preferencesKey).typstTemplate;
  const parsed =
    preferred && typeof preferred === 'object'
      ? (preferred as Record<string, unknown>)
      : readStorageRecord(STORAGE_KEY);
  const result: Partial<TypstTemplateOptions> = {};
  for (const key of SAVED_TEXT_KEYS) {
    if (typeof parsed[key] === 'string') result[key] = parsed[key];
  }
  for (const [key, valid] of Object.entries(SAVED_ENUM_VALIDATORS)) {
    const value = parsed[key];
    if (typeof value === 'string' && valid.has(value)) {
      (result as Record<string, string>)[key] = value;
    }
  }
  return result;
}

export function saveTemplateDefaults(options: TypstTemplateOptions): void {
  const {
    author,
    studentId,
    email,
    institution,
    language,
    citationStyle,
    paperSize,
  } = options;
  savePreferences({
    typstTemplate: {
      author,
      studentId,
      email,
      institution,
      language,
      citationStyle,
      paperSize,
    },
  });
}
