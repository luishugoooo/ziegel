import { formatAuthorName, parseSourceAuthor } from './authors.js';
import { isValidCitekey } from './citekey.js';
import {
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractPmcid,
  extractPmid,
} from './identifiers.js';
import {
  masterThesisPattern,
  normalizeImportedReference,
} from './import-normalize.js';
import { normalizeImportFilePath } from './paths.js';
import type {
  ImportedReferenceEntry,
  SourceAuthor,
  SourceItem,
  SourceType,
} from './types.js';

const risTypes = new Map<string, SourceType>([
  ['JOUR', 'article'],
  ['EJOUR', 'article'],
  ['JFULL', 'article'],
  ['MGZN', 'magazine'],
  ['NEWS', 'newspaper'],
  ['DATA', 'dataset'],
  ['COMP', 'software'],
  ['PAT', 'patent'],
  ['CONF', 'inproceedings'],
  ['CPAPER', 'inproceedings'],
  ['CONFPAPER', 'inproceedings'],
  ['BOOK', 'book'],
  ['EBOOK', 'book'],
  ['EDBOOK', 'book'],
  ['SER', 'book'],
  ['CHAP', 'incollection'],
  ['ECHAP', 'incollection'],
  ['SECT', 'incollection'],
  ['ENCYC', 'incollection'],
  ['DICT', 'incollection'],
  ['THES', 'phdthesis'],
  ['RPRT', 'techreport'],
  ['STD', 'standard'],
  ['STAT', 'techreport'],
  ['GOVDOC', 'techreport'],
  ['UNPB', 'preprint'],
  ['MANSCPT', 'preprint'],
  ['PAMP', 'preprint'],
  ['ELEC', 'webpage'],
  ['BLOG', 'webpage'],
  ['ICOMM', 'webpage'],
  ['WEB', 'webpage'],
]);

function firstValue(
  tags: Map<string, string[]>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = tags
      .get(key)
      ?.find((entry) => entry.trim().length > 0)
      ?.trim();
    if (value) return value;
  }
}

function allValues(tags: Map<string, string[]>, ...keys: string[]): string[] {
  const result: string[] = [];
  for (const key of keys) {
    for (const value of tags.get(key) ?? []) {
      const trimmed = value.trim();
      if (trimmed) result.push(trimmed);
    }
  }
  return result;
}

function extractRisPmid(value: string): string | undefined {
  const pmPrefix = /^PM:\s*(\d{1,9})\b/i.exec(value.trim());
  if (pmPrefix) return pmPrefix[1];
  const pmid = extractPmid(value);
  return pmid ?? undefined;
}

function recordToEntry(
  tags: Map<string, string[]>,
): ImportedReferenceEntry | undefined {
  const title = firstValue(tags, 'TI', 'T1', 'CT', 'ST');
  if (!title) return undefined;

  const rawType = (firstValue(tags, 'TY') ?? 'GEN').toUpperCase();
  const thesisHint = firstValue(tags, 'M3', 'M1');
  let type: SourceType = risTypes.get(rawType) ?? 'misc';
  if (rawType === 'THES' && thesisHint && masterThesisPattern.test(thesisHint))
    type = 'mastersthesis';

  const rawAuthors = allValues(tags, 'AU', 'A1');
  const seenAuthors = new Set<string>();
  const authors: SourceAuthor[] = [];
  for (const name of rawAuthors) {
    const parsed = parseSourceAuthor(name);
    if (!parsed) continue;
    const key = `${formatAuthorName(parsed).toLowerCase()}`;
    if (seenAuthors.has(key)) continue;
    seenAuthors.add(key);
    authors.push(parsed);
  }

  const year = allValues(tags, 'PY', 'Y1', 'DA')
    .map((value) => value.match(/\b(\d{4})\b/)?.[1])
    .find((value): value is string => Boolean(value));

  const venue = firstValue(tags, 'JF', 'T2', 'BT', 'JO', 'JA', 'J2');
  const volume = firstValue(tags, 'VL');
  const issue = firstValue(tags, 'IS');
  const startPage = firstValue(tags, 'SP');
  const endPage = firstValue(tags, 'EP');
  const pages =
    startPage && endPage ? `${startPage}--${endPage}` : (startPage ?? endPage);
  const publisher = firstValue(tags, 'PB');

  const rawUrValues = allValues(tags, 'UR', 'L2');
  const urls = rawUrValues.filter((candidate) =>
    /^https?:\/\//i.test(candidate),
  );
  const url = urls[0];
  const notes = allValues(tags, 'N1', 'M3');

  const rawDois = allValues(tags, 'DO');
  const doi =
    rawDois.map(extractDoi).find(Boolean) ??
    urls.map(extractDoi).find(Boolean) ??
    notes.map(extractDoi).find(Boolean) ??
    undefined;

  const isbn =
    allValues(tags, 'SN').map(extractIsbn).find(Boolean) ?? undefined;

  const arxivId =
    [...rawDois, ...urls, ...notes, firstValue(tags, 'AN')]
      .filter((value): value is string => Boolean(value))
      .map(extractArxivId)
      .find(Boolean) ?? undefined;

  if (arxivId && (type === 'misc' || type === 'webpage')) type = 'preprint';

  const pmid =
    [...rawUrValues, ...notes]
      .map(extractRisPmid)
      .find((value): value is string => Boolean(value)) ?? undefined;
  const pmcid =
    [...rawUrValues, ...notes, firstValue(tags, 'AN')]
      .filter((value): value is string => Boolean(value))
      .map(extractPmcid)
      .find(Boolean) ?? undefined;

  const abstract = firstValue(tags, 'AB', 'N2');

  const seenTags = new Set<string>();
  const keywords: string[] = [];
  for (const keyword of allValues(tags, 'KW')) {
    if (!seenTags.has(keyword)) {
      seenTags.add(keyword);
      keywords.push(keyword);
    }
  }

  const rawId = firstValue(tags, 'ID');
  const citekey = rawId && isValidCitekey(rawId) ? rawId : undefined;

  const filePaths: string[] = [];
  const seenFiles = new Set<string>();
  for (const rawFile of allValues(tags, 'L1', 'L2', 'L4')) {
    const normalized = normalizeImportFilePath(rawFile);
    if (normalized && !seenFiles.has(normalized)) {
      seenFiles.add(normalized);
      filePaths.push(normalized);
    }
  }

  const source: Partial<SourceItem> = {
    ...(citekey ? { citekey } : {}),
    type,
    title,
    authors,
    editors: people(tags, 'ED', 'A2'),
    translators: people(tags, 'A4'),
    date: risDate(firstValue(tags, 'DA', 'Y1', 'PY'), false),
    accessed: risDate(firstValue(tags, 'Y2'), true),
    edition: firstValue(tags, 'ET'),
    place: firstValue(tags, 'CY', 'PP', 'C1'),
    series: firstValue(tags, 'T3'),
    language: firstValue(tags, 'LA'),
    issn: allValues(tags, 'SN').find((v) => /^\d{4}-?\d{3}[\dX]$/i.test(v)),
    number: firstValue(tags, 'M1'),
    version: notes
      .map((note) => /^Version:\s*(.+)$/i.exec(note)?.[1])
      .find(Boolean),
    ...(year ? { year } : {}),
    ...(venue ? { venue } : {}),
    ...(volume ? { volume } : {}),
    ...(issue ? { issue } : {}),
    ...(pages ? { pages } : {}),
    ...(publisher ? { publisher } : {}),
    ...(doi ? { doi } : {}),
    ...(arxivId ? { arxivId } : {}),
    ...(pmid ? { pmid } : {}),
    ...(pmcid ? { pmcid } : {}),
    ...(isbn ? { isbn } : {}),
    ...(url ? { url } : {}),
    ...(abstract ? { abstract } : {}),
    tags: keywords,
  };

  return {
    source: normalizeImportedReference(source),
    ...(filePaths.length ? { filePaths } : {}),
  };
}

export function parseRis(input: string): ImportedReferenceEntry[] {
  const cleaned = input.replace(/^\uFEFF/, '');
  const lines = cleaned.split(/\r\n|\n|\r/);
  const entries: ImportedReferenceEntry[] = [];
  let current: Map<string, string[]> | null = null;
  let lastTag: string | null = null;

  const flush = () => {
    if (!current) return;
    const entry = recordToEntry(current);
    if (entry) entries.push(entry);
    current = null;
    lastTag = null;
  };

  const tagLine = /^([A-Z0-9]{2})[ \t]{1,2}-[ \t]?(.*)$/;
  for (const line of lines) {
    const match = tagLine.exec(line);
    if (match) {
      const tag = match[1];
      const value = match[2].trimEnd();
      if (tag === 'TY') {
        flush();
        current = new Map([['TY', [value.trim()]]]);
        lastTag = 'TY';
      } else if (tag === 'ER') {
        flush();
      } else if (current) {
        const list = current.get(tag) ?? [];
        list.push(value.trim());
        current.set(tag, list);
        lastTag = tag;
      }
    } else if (current && lastTag && line.trim()) {
      const list = current.get(lastTag);
      if (list?.length) {
        const joiner =
          lastTag === 'AB' || lastTag === 'N2' || lastTag === 'N1' ? '\n' : ' ';
        list[list.length - 1] =
          `${list[list.length - 1]}${joiner}${line.trim()}`;
      }
    }
  }
  flush();
  return entries;
}

function people(tags: Map<string, string[]>, ...keys: string[]) {
  const list = allValues(tags, ...keys)
    .map(parseSourceAuthor)
    .filter((a) => a !== undefined);
  return list.length ? list : undefined;
}
function risDate(raw: string | undefined, includeYear: boolean) {
  const parts = raw?.match(/^(\d{4})(?:[/-](\d{1,2})(?:[/-](\d{1,2}))?)?/);
  if (!parts || (!includeYear && !parts[2])) return;
  return parts
    .slice(1)
    .filter(Boolean)
    .map((part) => part.padStart(2, '0'))
    .join('-');
}
const exportTypes: Record<SourceType, string> = {
  article: 'JOUR',
  magazine: 'MGZN',
  newspaper: 'NEWS',
  book: 'BOOK',
  incollection: 'CHAP',
  inproceedings: 'CPAPER',
  phdthesis: 'THES',
  mastersthesis: 'THES',
  techreport: 'RPRT',
  preprint: 'UNPB',
  webpage: 'ELEC',
  dataset: 'DATA',
  software: 'COMP',
  patent: 'PAT',
  standard: 'STD',
  misc: 'GEN',
};
export function generateRis(sources: readonly SourceItem[]) {
  return sources
    .map((s) => {
      const lines: string[] = [];
      function add(key: string, value?: string) {
        if (value?.trim())
          lines.push(`${key}  - ${value.trim().replace(/[\r\n]+/g, ' ')}`);
      }
      function names(key: string, people?: SourceAuthor[]) {
        for (const person of people ?? [])
          add(
            key,
            person.kind === 'org'
              ? person.name
              : [person.last, person.first].filter(Boolean).join(', '),
          );
      }
      add('TY', exportTypes[s.type]);
      add('ID', s.citekey);
      add('TI', s.title);
      names('AU', s.authors);
      names('ED', s.editors);
      names('A4', s.translators);
      if (s.type === 'mastersthesis') add('M3', "Master's thesis");
      add('PY', s.year);
      add('DA', s.date?.replaceAll('-', '/'));
      add('Y2', s.accessed?.replaceAll('-', '/'));
      add('T2', s.venue);
      add('T3', s.series);
      add('VL', s.volume);
      add('IS', s.issue);
      const pages = s.pages?.split(/\s*(?:--|–|(?<=\d)-(?=\d))\s*/);
      add('SP', pages?.length === 2 ? pages[0] : s.pages);
      if (pages?.length === 2) add('EP', pages[1]);
      add('PB', s.publisher);
      add('CY', s.place);
      add('ET', s.edition);
      add('M1', s.number);
      if (s.version) add('N1', `Version: ${s.version}`);
      add('LA', s.language);
      add('SN', s.isbn);
      add('SN', s.issn);
      add('DO', s.doi);
      add('UR', s.url);
      add('AB', s.abstract);
      if (s.arxivId) add('N1', `arXiv: ${s.arxivId}`);
      if (s.pmid) add('N1', `PM: ${s.pmid}`);
      if (s.pmcid) add('N1', s.pmcid);
      for (const tag of s.tags) add('KW', tag);
      return [...lines, 'ER  - ', ''].join('\r\n');
    })
    .join('\r\n');
}
