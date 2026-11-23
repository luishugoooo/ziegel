import {
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractPmcid,
  extractPmid,
  parseSourceAuthor,
} from './metadata.js';
import {
  firstAuthorKey,
  firstAuthorMatches,
  stripAuthorAffiliations,
  titleSimilarity,
} from './title-matching.js';
import type {
  DuplicateMatch,
  HighlightRect,
  SemanticZone,
  SourceAuthor,
  SourceItem,
} from './types.js';

export {
  firstAuthorKey,
  firstAuthorMatches,
  normalizeTitle,
  titleSimilarity,
} from './title-matching.js';

/** One-based page and top-left PDF point coordinates. */
export interface NoscoBBox {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NoscoDate {
  year?: number;
  month?: number;
  day?: number;
  raw?: string;
}

export interface NoscoPerson {
  title?: string;
  first_name?: string;
  middle_name?: string;
  last_name?: string;
  suffix?: string;
  raw_name?: string;
  affiliation_markers?: string[];
  affiliation_keys?: string[];
  email?: string;
  orcid?: string;
  corresp?: boolean;
}

export interface NoscoAddress {
  addr_line?: string;
  post_code?: string;
  post_box?: string;
  settlement?: string;
  region?: string;
  country?: string;
  country_code?: string;
}

export interface NoscoAffiliation {
  key?: string;
  marker?: string;
  institutions?: string[];
  departments?: string[];
  laboratories?: string[];
  address?: NoscoAddress;
  raw_affiliation?: string;
}

export interface NoscoHeader {
  title?: string;
  authors?: NoscoPerson[];
  editors?: NoscoPerson[];
  affiliations?: NoscoAffiliation[];
  abstract_text?: string;
  keywords?: string[];
  dates?: NoscoDate[];
  publication_date?: NoscoDate;
  doi?: string;
  arxiv_id?: string;
  isbn?: string;
  pmid?: string;
  pmcid?: string;
  issn?: string;
  eissn?: string;
  journal?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  publisher?: string;
  location?: string;
  meeting?: string;
  copyright?: string;
  funding_note?: string;
  note?: string;
  language?: string;
  submission_note?: string;
  urls?: string[];
}

export interface NoscoBibItem {
  id?: string;
  label?: string;
  title?: string;
  authors?: NoscoPerson[];
  editors?: NoscoPerson[];
  journal?: string;
  book_title?: string;
  series?: string;
  volume?: string;
  issue?: string;
  first_page?: string;
  last_page?: string;
  page_range?: string;
  date?: NoscoDate;
  publisher?: string;
  location?: string;
  institution?: string;
  doi?: string;
  arxiv_id?: string;
  pmid?: string;
  pmcid?: string;
  issn?: string;
  isbn?: string;
  url?: string;
  note?: string;
  raw_citation?: string;
  bboxes?: NoscoBBox[];
}

export type NoscoCalloutKind =
  | 'Bibr'
  | 'Figure'
  | 'Table'
  | 'Formula'
  | 'Footnote';

export interface NoscoCallout {
  kind: NoscoCalloutKind;
  text?: string;
  /** End-exclusive span in UTF-8 bytes. */
  char_start: number;
  char_end: number;
  target_id?: string;
}

export interface NoscoParagraph {
  text?: string;
  callouts?: NoscoCallout[];
  bboxes?: NoscoBBox[];
}

export interface NoscoFormula {
  id?: string;
  label?: string;
  text?: string;
  bboxes?: NoscoBBox[];
}

export interface NoscoListItem {
  label?: string;
  text?: string;
}

export type NoscoBodyElement =
  | { Paragraph: NoscoParagraph }
  | { Formula: NoscoFormula }
  | { List: NoscoListItem[] }
  | { Note: string };

export interface NoscoSection {
  number?: string;
  title?: string;
  elements?: NoscoBodyElement[];
  subsections?: NoscoSection[];
}

export interface NoscoFigure {
  id?: string;
  header?: string;
  label?: string;
  caption?: string;
  content?: string;
  bboxes?: NoscoBBox[];
}

export interface NoscoTableCell {
  text?: string;
  cols: number;
  rows: number;
  is_header?: boolean;
}

export interface NoscoTableRow {
  cells?: NoscoTableCell[];
}

export interface NoscoTable {
  id?: string;
  header?: string;
  label?: string;
  caption?: string;
  content?: string;
  rows?: NoscoTableRow[];
  note?: string;
  bboxes?: NoscoBBox[];
}

export interface NoscoFootnote {
  id?: string;
  label?: string;
  text?: string;
  page?: number;
}

export interface NoscoDocument {
  header: NoscoHeader;
  body?: NoscoSection[];
  figures?: NoscoFigure[];
  tables?: NoscoTable[];
  references?: NoscoBibItem[];
  footnotes?: NoscoFootnote[];
  acknowledgements?: string;
  annexes?: NoscoSection[];
  page_count: number;
}

export interface SemanticPdfIndex {
  version: 1;
  sha256: string;
  extractedAt: string;
  engine: 'nosco' | 'fallback';
  noscoVersion?: string;
  isScanned?: boolean;
  document: NoscoDocument;
}

export function noscoPersonToSourceAuthor(
  person: NoscoPerson,
): SourceAuthor | undefined {
  const first = [
    stripAuthorAffiliations(person.first_name ?? ''),
    stripAuthorAffiliations(person.middle_name ?? ''),
  ]
    .filter(Boolean)
    .join(' ');
  const last = stripAuthorAffiliations(person.last_name ?? '');
  if (last) return first ? { first, last } : { last };
  const author = parseSourceAuthor(person.raw_name);
  if (author) return author;
  if (first) return { last: first };
}

function authorsFrom(people?: NoscoPerson[]): SourceAuthor[] | undefined {
  const authors = (people ?? [])
    .map(noscoPersonToSourceAuthor)
    .filter((author) => author !== undefined);
  return authors.length ? authors : undefined;
}

function dateYear(date?: NoscoDate): string | undefined {
  return date?.year !== undefined
    ? String(date.year)
    : date?.raw?.match(/\b\d{4}\b/)?.[0];
}

function sanitizeHeaderText(value?: string): string | undefined {
  return (
    value
      ?.replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .replace(/\p{Cc}/gu, '')
      .trim() || undefined
  );
}

export function sanitizeNoscoTitle(value?: string): string | undefined {
  return sanitizeHeaderText(value)
    ?.replace(/^(?:NBER WORKING PAPER SERIES|DISCUSSION PAPER SERIES)\s+/i, '')
    .replace(/\u019F/g, 'ti')
    .replace(/\b(?!wifi\b|hifi\b)(\p{L}+(?:fi|fl)) (\p{Ll}{2,})/gu, '$1$2');
}

function publicationVenue(value?: string): string | undefined {
  const venue = sanitizeHeaderText(value);
  return venue &&
    !/(?<!\p{L})(?:Portal Books|Scholars Portal|Téléchargé|Downloaded from|LIBRARIES|Stable URL)(?!\p{L})/iu.test(
      venue,
    )
    ? venue
    : undefined;
}

export function noscoHeaderToSourceFields(
  header: NoscoHeader,
  fallbackTitle = 'Untitled',
): Partial<SourceItem> & { title: string } {
  const doi = extractDoi(header.doi ?? '') ?? undefined;
  const arxivId = extractArxivId(header.arxiv_id ?? doi ?? '') ?? undefined;
  const isbn = extractIsbn(header.isbn ?? '') ?? undefined;
  const journal = publicationVenue(header.journal);
  const meeting = publicationVenue(header.meeting);
  return {
    title: sanitizeNoscoTitle(header.title) || fallbackTitle,
    authors: authorsFrom(header.authors) ?? authorsFrom(header.editors),
    year:
      dateYear(header.publication_date) ??
      header.dates?.map(dateYear).find(Boolean) ??
      meeting?.match(/\b(19\d\d|20[0-2]\d)\b/)?.[1],
    venue: journal ?? meeting,
    doi,
    arxivId,
    pmid: extractPmid(header.pmid ?? '') ?? undefined,
    pmcid: extractPmcid(header.pmcid ?? '') ?? undefined,
    isbn,
    volume: header.volume,
    issue: header.issue,
    pages: header.pages,
    publisher: sanitizeHeaderText(header.publisher),
    abstract: sanitizeHeaderText(header.abstract_text),
    tags: header.keywords,
    url: header.urls?.[0],
    type:
      doi?.toLowerCase().startsWith('10.48550/arxiv.') ||
      (arxivId && !journal && !meeting)
        ? 'preprint'
        : doi && /^(?:10\.1007\/978-[^/]+_|10\.1093\/acrefore\/)/i.test(doi)
          ? 'incollection'
          : meeting
            ? 'inproceedings'
            : isbn && !journal
              ? 'book'
              : journal || doi
                ? 'article'
                : 'misc',
  };
}

export function noscoBibItemToSourceFields(
  bib: NoscoBibItem,
  fallbackTitle = 'Untitled',
): Partial<SourceItem> & { title: string } {
  const fallbackText = [bib.url, bib.note, bib.raw_citation]
    .filter(Boolean)
    .join(' ');
  const doi =
    extractDoi(bib.doi ?? '') ?? extractDoi(fallbackText) ?? undefined;
  const arxivId =
    extractArxivId(bib.arxiv_id ?? '') ??
    extractArxivId(fallbackText) ??
    undefined;
  const isbn = extractIsbn(bib.isbn ?? '') ?? undefined;
  const rawTitle = sanitizeNoscoTitle(bib.title) ?? bib.title?.trim();
  const leadingYearMatch = rawTitle?.match(/^(19\d\d|20\d\d)[a-z]?\.\s+(.+)$/i);
  const leakedAuthorYearMatch = !leadingYearMatch
    ? rawTitle?.match(
        /^([^.]{3,80}(?:,|&|\band\b)[^.]{1,50})\.\s+(19\d\d|20\d\d)[a-z]?\.\s+(.{12,})$/i,
      )
    : null;
  const title = leadingYearMatch
    ? leadingYearMatch[2].trim()
    : leakedAuthorYearMatch
      ? leakedAuthorYearMatch[3].trim()
      : rawTitle || fallbackTitle;
  const year =
    dateYear(bib.date) ?? leadingYearMatch?.[1] ?? leakedAuthorYearMatch?.[2];
  return {
    title,
    authors: authorsFrom(bib.authors),
    year,
    venue: bib.journal ?? bib.book_title ?? bib.series,
    doi,
    arxivId,
    isbn,
    volume: bib.volume,
    issue: bib.issue,
    pages:
      bib.page_range ||
      [bib.first_page, bib.last_page].filter(Boolean).join('--') ||
      undefined,
    publisher: bib.publisher,
    url: bib.url,
    type: bib.journal
      ? 'article'
      : bib.book_title
        ? /\b(proceedings|conference|symposium|workshop)\b/i.test(
            bib.book_title,
          )
          ? 'inproceedings'
          : 'incollection'
        : arxivId
          ? 'preprint'
          : isbn
            ? 'book'
            : bib.institution
              ? 'techreport'
              : doi
                ? 'article'
                : 'misc',
  };
}

export interface SemanticOutlineItem {
  title: string;
  number?: string;
  depth: number;
  page?: number;
  y?: number;
  children: SemanticOutlineItem[];
}

export function rootSections(doc: NoscoDocument): NoscoSection[] {
  return [...(doc.body ?? []), ...(doc.annexes ?? [])];
}

export function buildSemanticOutline(
  doc: NoscoDocument,
): SemanticOutlineItem[] {
  function outline(section: NoscoSection, depth: number): SemanticOutlineItem {
    const children = (section.subsections ?? []).map((child) =>
      outline(child, depth + 1),
    );
    const boxes = (section.elements ?? []).flatMap((element) => {
      if ('Paragraph' in element) return element.Paragraph.bboxes ?? [];
      if ('Formula' in element) return element.Formula.bboxes ?? [];
      return [];
    });
    const start =
      boxes[0] ?? children.find((child) => child.page !== undefined);
    return {
      title: section.title ?? '',
      number: section.number,
      depth,
      page: start?.page,
      y: start?.y,
      children,
    };
  }
  return rootSections(doc).map((section) => outline(section, 0));
}

function sectionHeading(section: {
  title?: string;
  number?: string;
}): string | undefined {
  return section.title?.trim() || section.number?.trim() || undefined;
}

export function* paragraphs(
  sections: NoscoSection[],
  parentHeading?: string,
  depth = 0,
): Generator<{ paragraph: NoscoParagraph; section?: string; depth: number }> {
  for (const section of sections) {
    const heading = sectionHeading(section) ?? parentHeading;
    for (const element of section.elements ?? []) {
      if ('Paragraph' in element)
        yield { paragraph: element.Paragraph, section: heading, depth };
    }
    yield* paragraphs(section.subsections ?? [], heading, depth + 1);
  }
}

function overlap(box: HighlightRect, rect: HighlightRect): number {
  return (
    Math.max(
      0,
      Math.min(box.x + box.width, rect.x + rect.width) -
        Math.max(box.x, rect.x),
    ) *
    Math.max(
      0,
      Math.min(box.y + box.height, rect.y + rect.height) -
        Math.max(box.y, rect.y),
    )
  );
}

function pageParagraphs(
  doc: NoscoDocument,
  page: number,
  rects?: HighlightRect[],
  pageSize?: { width: number; height: number },
) {
  const selection = pageSize
    ? (rects ?? []).map(({ x, y, width, height }) => ({
        x: x * pageSize.width,
        y: y * pageSize.height,
        width: width * pageSize.width,
        height: height * pageSize.height,
      }))
    : [];
  return [...paragraphs(rootSections(doc))]
    .flatMap((entry) => {
      const boxes = entry.paragraph.bboxes?.filter((box) => box.page === page);
      if (!boxes?.length) return [];
      const area = boxes.reduce(
        (sum, box) =>
          sum +
          selection.reduce((total, rect) => total + overlap(box, rect), 0),
        0,
      );
      return [{ ...entry, area }];
    })
    .sort((a, b) => b.area - a.area || b.depth - a.depth);
}

function precedingSection(
  doc: NoscoDocument,
  page: number,
): string | undefined {
  let bestPage = 0;
  let heading: string | undefined;
  function visit(items: SemanticOutlineItem[]) {
    for (const item of items) {
      const name = sectionHeading(item);
      if (
        name &&
        item.page !== undefined &&
        item.page <= page &&
        item.page >= bestPage
      ) {
        bestPage = item.page;
        heading = name;
      }
      visit(item.children);
    }
  }
  visit(buildSemanticOutline(doc));
  return heading;
}

export function findEnclosingSection(
  doc: NoscoDocument,
  page: number,
  rects?: HighlightRect[],
  pageSize?: { width: number; height: number },
): string | undefined {
  const hit =
    rects?.length && pageSize
      ? pageParagraphs(doc, page, rects, pageSize).find(
          (item) => item.area > 0 && item.section,
        )
      : undefined;
  return hit?.section ?? precedingSection(doc, page);
}

export function dehyphenateText(text: string): string {
  return text
    .replace(/\u00ad\s*/g, '')
    .replace(
      /(\p{L}+)-[^\S\r\n]*(?:\r?\n|\r)?[^\S\r\n]*(?<=\s)(?=\p{Ll})/gu,
      (match, word: string) =>
        /^(?:\p{Lu}{2,}|[Ss]elf|[Ww]ell)$/u.test(word)
          ? match.replace(/\s+/g, '')
          : word,
    )
    .replace(/\s+/g, ' ')
    .trim();
}

// Record the original UTF-16 boundaries of each normalized character.
function selectionKey(text: string) {
  const offsets: Array<{ start: number; end: number }> = [];
  let key = '';
  let wordBreak: number | undefined;
  for (const { 0: char, index } of text.matchAll(/./gsu)) {
    if (/\s/u.test(char)) {
      wordBreak ??= index;
      continue;
    }
    const normalized = char
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[\p{M}\s\u00ad]/gu, '')
      .replace(/[‘’]/g, "'")
      .replace(/[“”]/g, '"')
      .replace(/[\p{Pd}−]/gu, '-');
    if (normalized) {
      if (
        wordBreak !== undefined &&
        /[\p{L}\p{N}]$/u.test(key) &&
        /^[\p{L}\p{N}]/u.test(normalized)
      ) {
        key += ' ';
        offsets.push({ start: wordBreak, end: index });
      }
      wordBreak = undefined;
      key += normalized;
    }
    for (let i = 0; i < normalized.length; i++)
      offsets.push({ start: index, end: index + char.length });
    if (!normalized && /\p{M}/u.test(char) && offsets.length)
      offsets[offsets.length - 1].end = index + char.length;
  }
  return { key, offsets };
}

function containedCallouts(
  paragraph: NoscoParagraph,
  text: string,
  start: number,
  end: number,
): NoscoCallout[] {
  if (!paragraph.callouts?.length) return [];
  const encoder = new TextEncoder();
  const byteStart = encoder.encode(text.slice(0, start)).length;
  const byteEnd = byteStart + encoder.encode(text.slice(start, end)).length;
  const bytes = encoder.encode(text);
  const decoder = new TextDecoder();
  const chars = [...text];
  const charStart = [...text.slice(0, start)].length;
  const charEnd = charStart + [...text.slice(start, end)].length;
  return paragraph.callouts.filter(
    ({ char_start: from, char_end: to, text: label }) => {
      if (from < 0 || to <= from) return false;
      const byteSlice = decoder.decode(bytes.subarray(from, to));
      if (!label || label === byteSlice)
        return from >= byteStart && to <= byteEnd;
      return (
        from >= charStart &&
        to <= charEnd &&
        chars.slice(from, to).join('') === label
      );
    },
  );
}

export function reconcileSelectionText(
  rawSelection: string,
  doc: NoscoDocument | null | undefined,
  page: number,
  rects?: HighlightRect[],
  pageSize?: { width: number; height: number },
): { text: string; section?: string; callouts: NoscoCallout[] } {
  const cleaned = dehyphenateText(rawSelection);
  if (!doc) return { text: cleaned, callouts: [] };
  const keys = new Set([
    selectionKey(rawSelection).key,
    selectionKey(cleaned).key,
  ]);
  keys.delete('');
  for (const { paragraph, section } of keys.size
    ? pageParagraphs(doc, page, rects, pageSize)
    : []) {
    const text = paragraph.text ?? '';
    const { key, offsets } = selectionKey(text);
    for (const needle of keys) {
      const index = key.indexOf(needle);
      if (index < 0) continue;
      const start = offsets[index].start;
      const end = offsets[index + needle.length - 1].end;
      return {
        text: text.slice(start, end),
        section: section ?? precedingSection(doc, page),
        callouts: containedCallouts(paragraph, text, start, end),
      };
    }
  }
  return {
    text: cleaned,
    section: findEnclosingSection(doc, page, rects, pageSize),
    callouts: [],
  };
}

function tableLayout(table: NoscoTable) {
  const occupied: number[] = [];
  const rows = (table.rows ?? []).map((row, y) => {
    const covered = occupied.map((end) => end > y);
    let x = 0;
    const cells = (row.cells ?? []).map((cell) => {
      const cols = Math.max(1, cell.cols);
      const rows = Math.max(1, cell.rows);
      while (occupied.slice(x, x + cols).some((end) => end > y)) x++;
      const start = x;
      for (let col = start; col < start + cols; col++) occupied[col] = y + rows;
      x += cols;
      return { ...cell, x: start, cols, rows };
    });
    return { cells, covered };
  });
  return { rows, columns: occupied.length };
}

export function formatTableAsMarkdown(table: NoscoTable): string {
  const { rows, columns } = tableLayout(table);
  if (!columns) return table.content ?? '';
  const lines = rows.map(({ cells: row }) => {
    const cells = Array<string>(columns).fill('');
    for (const cell of row) {
      cells[cell.x] = (cell.text ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[\\|]/g, '\\$&');
    }
    return `| ${cells.join(' | ')} |`;
  });
  if (!rows[0].cells.some((cell) => cell.is_header))
    lines.unshift(`| ${Array(columns).fill('').join(' | ')} |`);
  lines.splice(1, 0, `| ${Array(columns).fill('---').join(' | ')} |`);
  return lines.join('\n');
}

export function formatTableAsTypst(table: NoscoTable): string {
  const { rows, columns } = tableLayout(table);
  if (!columns) return table.content ? typstContent(table.content) : '';
  let headerRows = 0;
  const cells = rows.map(({ cells, covered }, index) => {
    if (index === headerRows && cells.some((cell) => cell.is_header))
      headerRows++;
    const slots: string[] = Array.from({ length: columns }, (_, x) =>
      covered[x] ? '' : '[]',
    );
    for (const cell of cells) {
      const content = `[${typstContent(cell.text ?? '')}]`;
      const span = [
        cell.cols > 1 && `colspan: ${cell.cols}`,
        cell.rows > 1 && `rowspan: ${cell.rows}`,
      ].filter(Boolean);
      slots[cell.x] = span.length
        ? `table.cell(${span.join(', ')}, ${content})`
        : content;
      slots.fill('', cell.x + 1, cell.x + cell.cols);
    }
    return slots.filter(Boolean);
  });
  const header = headerRows
    ? [`table.header(${cells.slice(0, headerRows).flat().join(', ')})`]
    : [];
  return `#table(columns: ${columns},\n  ${[...header, ...cells.slice(headerRows).flat()].join(',\n  ')},\n)`;
}

function typstContent(text: string): string {
  // A string expression keeps all cell text out of Typst markup parsing.
  const escaped = [...text]
    .map((char) => {
      if (char === '"' || char === '\\') return `\\${char}`;
      const code = char.codePointAt(0) ?? 0;
      return code < 32 ? `\\u{${code.toString(16)}}` : char;
    })
    .join('');
  return `#text("${escaped}")`;
}

function identifiers(source: Partial<SourceItem>) {
  return {
    DOI: extractDoi(source.doi ?? '')?.toLowerCase(),
    arXiv: extractArxivId(source.arxivId ?? '')
      ?.toLowerCase()
      .replace(/v\d+$/, ''),
    PMID: extractPmid(source.pmid ?? '') ?? undefined,
    PMCID: extractPmcid(source.pmcid ?? '') ?? undefined,
    ISBN: extractIsbn(source.isbn ?? ''),
  };
}

function exactSourceMatches(
  candidate: Partial<SourceItem>,
  sources: SourceItem[],
) {
  const ids = identifiers(candidate);
  const indexed = sources.map((source) => ({
    source,
    ids: identifiers(source),
  }));
  for (const kind of ['DOI', 'arXiv', 'PMID', 'PMCID', 'ISBN'] as const) {
    const id = ids[kind];
    if (!id) continue;
    const matches = indexed
      .filter((item) => item.ids[kind] === id)
      .map((item) => item.source);
    if (matches.length) return { kind, matches };
  }
}

function exactSourceMatch(
  candidate: Partial<SourceItem>,
  sources: SourceItem[],
) {
  const found = exactSourceMatches(candidate, sources);
  return found ? { kind: found.kind, source: found.matches[0] } : undefined;
}

function hasPublishedDoi(source: Partial<SourceItem>): boolean {
  const doi = extractDoi(source.doi ?? '');
  return !!doi && !/^10\.48550\/arxiv\./i.test(doi);
}

function isPublished(source: Partial<SourceItem>): boolean {
  const venue = source.venue?.trim();
  return hasPublishedDoi(source) || (!!venue && !/\barxiv\b/i.test(venue));
}

export function detectDuplicateOrPreprint(
  candidate: Partial<SourceItem>,
  existingSources: SourceItem[],
): DuplicateMatch | null {
  const exact = exactSourceMatches(candidate, existingSources);
  if (exact) {
    const existing = exact.matches[0];
    const upgrade =
      exact.kind === 'arXiv' &&
      (existing.type === 'preprint' || !hasPublishedDoi(existing)) &&
      isPublished(candidate);
    return {
      kind: upgrade ? 'preprint-upgrade' : 'duplicate',
      existingSourceId: existing.id,
      reason: `Matching ${exact.kind}`,
      confidence: exact.matches.length === 1 ? 'exact' : 'fuzzy',
      matchCount: exact.matches.length,
    };
  }
  let best: SourceItem | undefined;
  let bestSimilarity = 0;
  let matchCount = 0;
  let bestBothAuthors = false;
  for (const existing of existingSources) {
    const similarity = titleSimilarity(candidate.title ?? '', existing.title);
    const bothAuthors = Boolean(
      candidate.authors?.length && existing.authors?.length,
    );
    if (similarity < (bothAuthors ? 0.88 : 0.94)) continue;
    if (bothAuthors && !firstAuthorMatches(candidate.authors, existing.authors))
      continue;
    matchCount++;
    if (similarity <= bestSimilarity) continue;
    best = existing;
    bestSimilarity = similarity;
    bestBothAuthors = bothAuthors;
  }
  if (!best) return null;
  const yearCompatible =
    !candidate.year ||
    !best.year ||
    Math.abs(Number(candidate.year) - Number(best.year)) <= 1;
  const candidateIds = identifiers(candidate);
  const bestIds = identifiers(best);
  const conflictingIdentifier = (
    Object.keys(candidateIds) as Array<keyof typeof candidateIds>
  ).some(
    (kind) =>
      candidateIds[kind] &&
      bestIds[kind] &&
      candidateIds[kind] !== bestIds[kind],
  );
  const highConfidence =
    !conflictingIdentifier &&
    matchCount === 1 &&
    bestBothAuthors &&
    bestSimilarity >= 0.94 &&
    yearCompatible;
  const upgrade =
    (best.type === 'preprint' || !!best.arxivId) && isPublished(candidate);
  return {
    kind: upgrade ? 'preprint-upgrade' : 'duplicate',
    existingSourceId: best.id,
    reason: 'Similar title and compatible authors',
    confidence: highConfidence ? 'high' : 'fuzzy',
    matchCount,
  };
}

export function matchBibItemToSources(
  bib: NoscoBibItem,
  sources: SourceItem[],
): SourceItem | undefined {
  const candidate = noscoBibItemToSourceFields(bib, '');
  const exact = exactSourceMatch(candidate, sources);
  return exact?.source ?? matchBibCandidateByTitle(candidate, sources);
}

function matchBibCandidateByTitle(
  candidate: ReturnType<typeof noscoBibItemToSourceFields>,
  sources: SourceItem[],
): SourceItem | undefined {
  let best: SourceItem | undefined;
  let bestSimilarity = 0;
  for (const source of sources) {
    if (!firstAuthorMatches(candidate.authors, source.authors)) continue;
    if (
      candidate.year &&
      source.year &&
      !(Math.abs(Number(candidate.year) - Number(source.year)) <= 1)
    )
      continue;
    const similarity = titleSimilarity(candidate.title, source.title);
    if (similarity >= 0.86 && similarity > bestSimilarity) {
      best = source;
      bestSimilarity = similarity;
    }
  }
  return best;
}

function indexCitationSources(sources: SourceItem[]) {
  const byDoi = new Map<string, SourceItem>();
  const byArxiv = new Map<string, SourceItem>();
  const byIsbn = new Map<string, SourceItem>();
  const byFirstAuthor = new Map<string, SourceItem[]>();
  for (const source of sources) {
    const { DOI, arXiv, ISBN } = identifiers(source);
    if (DOI && !byDoi.has(DOI)) byDoi.set(DOI, source);
    if (arXiv && !byArxiv.has(arXiv)) byArxiv.set(arXiv, source);
    if (ISBN && !byIsbn.has(ISBN)) byIsbn.set(ISBN, source);
    const author = firstAuthorKey(source.authors);
    if (author) {
      const matches = byFirstAuthor.get(author);
      if (matches) matches.push(source);
      else byFirstAuthor.set(author, [source]);
    }
  }
  return { byDoi, byArxiv, byIsbn, byFirstAuthor };
}

function matchBibItemToIndexedSources(
  bib: NoscoBibItem,
  index: ReturnType<typeof indexCitationSources>,
): SourceItem | undefined {
  const candidate = noscoBibItemToSourceFields(bib, '');
  const { DOI, arXiv, ISBN } = identifiers(candidate);
  const exact =
    (DOI ? index.byDoi.get(DOI) : undefined) ??
    (arXiv ? index.byArxiv.get(arXiv) : undefined) ??
    (ISBN ? index.byIsbn.get(ISBN) : undefined);
  if (exact) return exact;
  const author = firstAuthorKey(candidate.authors);
  const matches = author ? index.byFirstAuthor.get(author) : undefined;
  return matches && matchBibCandidateByTitle(candidate, matches);
}

export interface CitationContext {
  section?: string;
  page?: number;
  paragraphText: string;
  calloutText: string;
}

export interface CitedByEntry {
  citingSourceId: string;
  bibItem: NoscoBibItem;
  contexts: CitationContext[];
}

export interface ReferenceMatch {
  bibItem: NoscoBibItem;
  matchedSourceId?: string;
}

export interface ProjectCitationGraph {
  referencesBySource: Record<string, ReferenceMatch[]>;
  citedBySource: Record<string, CitedByEntry[]>;
}

function citationLabel(label?: string): string | undefined {
  return (
    label
      ?.trim()
      .replace(/^[\s[(]+|[\s\]).]+$/g, '')
      .toLowerCase() || undefined
  );
}

export function buildCitationGraph(
  sources: SourceItem[],
  indicesBySourceId: Record<string, SemanticPdfIndex>,
): ProjectCitationGraph {
  const sourceIndex = indexCitationSources(sources);
  const references = new Map<string, ReferenceMatch[]>();
  const citedBy = new Map<string, CitedByEntry[]>();
  for (const source of sources) {
    const doc = indicesBySourceId[source.id]?.document;
    if (!doc) continue;
    const byId = new Map<string, CitationContext[]>();
    const byLabel = new Map<string, CitationContext[]>();
    const ordered = new Map<CitationContext, number>();
    for (const { paragraph, section } of paragraphs(rootSections(doc))) {
      for (const callout of paragraph.callouts ?? []) {
        if (callout.kind !== 'Bibr') continue;
        const key = callout.target_id || citationLabel(callout.text);
        if (!key) continue;
        const lookup = callout.target_id ? byId : byLabel;
        const contexts = lookup.get(key) ?? [];
        const context = {
          section,
          page: paragraph.bboxes?.[0]?.page,
          paragraphText: paragraph.text ?? '',
          calloutText: callout.text ?? '',
        };
        ordered.set(context, ordered.size);
        contexts.push(context);
        lookup.set(key, contexts);
      }
    }
    references.set(
      source.id,
      (doc.references ?? []).map((bibItem) => {
        const matched = matchBibItemToIndexedSources(bibItem, sourceIndex);
        if (!matched) return { bibItem };
        if (matched.id !== source.id) {
          const contexts = [
            ...(byId.get(bibItem.id ?? '') ?? []),
            ...(byLabel.get(citationLabel(bibItem.label) ?? '') ?? []),
          ];
          contexts.sort(
            (a, b) => (ordered.get(a) ?? 0) - (ordered.get(b) ?? 0),
          );
          const entries = citedBy.get(matched.id) ?? [];
          entries.push({ citingSourceId: source.id, bibItem, contexts });
          citedBy.set(matched.id, entries);
        }
        return { bibItem, matchedSourceId: matched.id };
      }),
    );
  }
  return {
    referencesBySource: Object.fromEntries(references),
    citedBySource: Object.fromEntries(citedBy),
  };
}

export interface SemanticSearchHit {
  id: string;
  sourceId?: string;
  notePath?: string;
  highlightId?: string;
  zone: SemanticZone | 'highlight' | 'note';
  title: string;
  section?: string;
  page?: number;
  snippet: string;
  score: number;
}

export const zoneWeights: Record<SemanticSearchHit['zone'], number> = {
  abstract: 1.4,
  body: 1.25,
  caption: 1.15,
  highlight: 1.2,
  note: 1.05,
  reference: 0.65,
};

export function searchTokens(text: string) {
  return [...text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu)].map(
    ({ 0: word, index }) => ({
      word: word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(),
      index,
      length: word.length,
    }),
  );
}

export function centeredSnippet(
  text: string,
  index: number,
  length: number,
): string {
  const size = 160;
  if (text.length <= size) return text;
  const start = Math.max(
    0,
    Math.min(
      text.length - size,
      index - Math.floor((size - Math.min(length, size)) / 2),
    ),
  );
  const end = start + size;
  return `${start ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
}

export type SemanticSearchChunk = Omit<SemanticSearchHit, 'snippet' | 'score'>;

type VisitSearchChunk = (hit: SemanticSearchChunk, content?: string) => void;

export function scoreSemanticSearchChunk(
  hit: SemanticSearchChunk,
  text: string,
  words: string[],
  terms: ReadonlySet<string>,
): SemanticSearchHit | undefined {
  const tokens = searchTokens(text);
  const matched = tokens.filter(({ word }) => terms.has(word));
  if (!matched.length) return undefined;
  const phrase =
    words.length > 1
      ? tokens.findIndex(
          ({ word }, index) =>
            word === words[0] &&
            words.every(
              (part, offset) => tokens[index + offset]?.word === part,
            ),
        )
      : -1;
  const coverage = new Set(matched.map(({ word }) => word)).size / terms.size;
  const score = zoneWeights[hit.zone] * (coverage + (phrase >= 0 ? 0.75 : 0));
  const anchor = phrase >= 0 ? tokens[phrase] : matched[0];
  const end = phrase >= 0 ? tokens[phrase + words.length - 1] : anchor;
  return {
    ...hit,
    score,
    snippet: centeredSnippet(
      text,
      anchor.index,
      end.index + end.length - anchor.index,
    ),
  };
}

export function visitPdfSearchChunks(
  source: SourceItem,
  doc: NoscoDocument,
  search: VisitSearchChunk,
): void {
  const base = { sourceId: source.id, title: source.title };
  let index = 0;
  for (const { paragraph, section } of paragraphs(rootSections(doc))) {
    search(
      {
        ...base,
        id: `${source.id}:body:${index++}`,
        zone: 'body',
        section,
        page: paragraph.bboxes?.[0]?.page,
      },
      paragraph.text,
    );
  }
  [...(doc.figures ?? []), ...(doc.tables ?? [])].forEach((caption, index) => {
    search(
      {
        ...base,
        id: `${source.id}:caption:${index}`,
        zone: 'caption',
        page: caption.bboxes?.[0]?.page,
      },
      caption.caption,
    );
  });
  doc.references?.forEach((bib, index) => {
    search(
      {
        ...base,
        id: `${source.id}:reference:${index}`,
        zone: 'reference',
        section: 'References',
        page: bib.bboxes?.[0]?.page,
      },
      bib.raw_citation ||
        [
          bib.title,
          bib.journal,
          bib.book_title,
          ...(bib.authors ?? []).map(
            (author) =>
              author.raw_name ??
              [author.first_name, author.last_name].filter(Boolean).join(' '),
          ),
        ]
          .filter(Boolean)
          .join(' '),
    );
  });
}

export function visitHighlightSearchChunks(
  source: SourceItem,
  search: VisitSearchChunk,
): void {
  const base = { sourceId: source.id, title: source.title };
  for (const highlight of source.highlights) {
    search(
      {
        ...base,
        id: `${source.id}:highlight:${highlight.id}`,
        highlightId: highlight.id,
        zone: 'highlight',
        section: highlight.section,
        page: highlight.page,
      },
      [highlight.text, highlight.annotation].filter(Boolean).join(' '),
    );
  }
}

export function abstractSearchChunk(
  source: Pick<SourceItem, 'id' | 'title'>,
  page?: number,
): SemanticSearchChunk {
  return {
    sourceId: source.id,
    title: source.title,
    id: `${source.id}:abstract`,
    zone: 'abstract',
    page,
  };
}

export interface SemanticSearchNote {
  path: string;
  title: string;
  content: string;
}

export function noteSearchChunk(note: SemanticSearchNote): SemanticSearchChunk {
  return {
    id: `note:${note.path}`,
    notePath: note.path,
    title: note.title,
    zone: 'note',
  };
}

export function searchSemanticProject(
  query: string,
  sources: SourceItem[],
  indicesBySourceId: Record<string, SemanticPdfIndex>,
  options?: {
    zones?: SemanticSearchHit['zone'][];
    notes?: SemanticSearchNote[];
    limit?: number;
  },
): SemanticSearchHit[] {
  const words = searchTokens(query).map(({ word }) => word);
  if (!words.length) return [];
  const terms = new Set(words);
  const zones = new Set(options?.zones ?? Object.keys(zoneWeights));
  const hits: SemanticSearchHit[] = [];
  function search(chunk: SemanticSearchChunk, content?: string) {
    if (!content || !zones.has(chunk.zone)) return;
    const text = content.replace(/\s+/g, ' ').trim();
    const hit = scoreSemanticSearchChunk(chunk, text, words, terms);
    if (hit) hits.push(hit);
  }
  for (const source of sources) {
    const doc = indicesBySourceId[source.id]?.document;
    search(
      abstractSearchChunk(source, doc?.page_count ? 1 : undefined),
      doc?.header.abstract_text || source.abstract,
    );
    if (doc) visitPdfSearchChunks(source, doc, search);
    visitHighlightSearchChunks(source, search);
  }
  for (const note of options?.notes ?? []) {
    search(noteSearchChunk(note), note.content);
  }
  return hits
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(0, options?.limit ?? 30));
}
