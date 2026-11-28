import { isValidCitekey } from './citekey.js';
import {
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractPmcid,
  extractPmid,
  parseSourceAuthor,
} from './metadata.js';
import type {
  ImportedReferenceEntry,
  SourceAuthor,
  SourceItem,
  SourceType,
} from './types.js';
import { decodeFileUri } from './zotero.js';

const risTypes = new Map<string, SourceType>([
  ['JOUR', 'article'],
  ['EJOUR', 'article'],
  ['JFULL', 'article'],
  ['MGZN', 'article'],
  ['NEWS', 'article'],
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
  ['STD', 'techreport'],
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

const masterThesisPattern =
  /\b(?:master(?:'s)?|m\.?\s*(?:sc|s|a|phil|eng|ed|ba|fa)|diplom|magister)\b/i;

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

function parseRisAuthor(raw: string): SourceAuthor | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(',').map((part) => part.trim());
  if (parts.length === 3 && parts[0] && parts[1] && parts[2]) {
    // Standard RIS three-part personal name: `Surname, Given, Suffix`
    return { last: `${parts[0]}, ${parts[2]}`, first: parts[1] };
  }
  return parseSourceAuthor(trimmed);
}

function extractRisPmid(value: string): string | undefined {
  const pmPrefix = /^PM:\s*(\d{1,9})\b/i.exec(value.trim());
  if (pmPrefix) return pmPrefix[1];
  const pmid = extractPmid(value);
  return pmid ?? undefined;
}

function normalizeFilePath(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed)) return undefined;
  if (/^file:\/\//i.test(trimmed)) return decodeFileUri(trimmed);
  return trimmed;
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
  const fallbackAuthors = rawAuthors.length
    ? rawAuthors
    : allValues(tags, 'A2', 'ED');
  const seenAuthors = new Set<string>();
  const authors: SourceAuthor[] = [];
  for (const name of fallbackAuthors) {
    const parsed = parseRisAuthor(name);
    if (!parsed) continue;
    const key = `${(parsed.literal ?? parsed.last).toLowerCase()}|${(parsed.first ?? '').toLowerCase()}`;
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
    const normalized = normalizeFilePath(rawFile);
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
    source,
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
