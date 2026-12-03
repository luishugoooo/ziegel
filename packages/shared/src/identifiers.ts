import type { BibliographicFields } from './types.js';

export function httpUrl(
  value: string | undefined,
  base?: string,
): URL | undefined {
  if (!value) return;
  try {
    const url = new URL(value, base);
    if (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password
    )
      return url;
  } catch {
    return;
  }
}

export function extractAllDois(input: string): string[] {
  const url = httpUrl(input.trim());
  const text = (url?.pathname ?? input).replace(
    /%(?:2f|28|29|3a|3b|2b)/gi,
    decodeURIComponent,
  );
  const dois = new Set<string>();
  for (const match of text.matchAll(
    /\b10\.\d{4,9}(?:\.\d+)*\/[^\s"'<>?#⟩›»”’）】」]+/gi,
  )) {
    let doi = match[0].replace(/[.,;:]+$/, '');
    const pairs = { ')': '(', ']': '[', '}': '{' } as const;
    while (doi) {
      const tail = doi.at(-1) as keyof typeof pairs;
      const opening = pairs[tail];
      if (!opening || doi.split(tail).length <= doi.split(opening).length)
        break;
      doi = doi.slice(0, -1).replace(/[.,;:]+$/, '');
    }
    doi = doi.replace(
      /(?:\/(?:html|full|abs|pdf|epdf|pdfdirect|abstract|references|meta|download|suppl|metrics|citations))+\/?$/i,
      '',
    );
    if (/^10\.1101\//i.test(doi)) doi = doi.replace(/v\d+$/i, '');
    if (doi.length - doi.indexOf('/') - 1 >= 3) dois.add(doi);
  }
  return [...dois];
}

export function extractDoi(input: string): string | null {
  return extractAllDois(input)[0] ?? null;
}

const arxivIdentifier =
  /^(?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v[1-9]\d*)?$/i;

export function extractArxivId(input: string): string | null {
  const text = input.trim();
  if (arxivIdentifier.test(text)) return text;
  return (
    text.match(
      /(?:\b10\.48550\/arxiv\.|\barxiv(?::\s*|\s+)|\bcorr[,\s]+abs\/|(?<![\w.-])(?:https?:\/\/)?(?:(?:www|export)\.)?arxiv\.org\/(?:abs|pdf|html|format)\/|(?<![\w.-])(?:https?:\/\/)?huggingface\.co\/papers\/)((?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v[1-9]\d*)?)(?!\w)/i,
    )?.[1] ?? null
  );
}

export function extractAllIsbns(input: string): string[] {
  const candidates = input.matchAll(
    /(?<!\d)(?:97[89](?:[ \t–—−-]*\d){10}|(?:\d[ \t–—−-]*){9}[\dX])(?!\w)/gi,
  );
  const isbns = new Set<string>();
  for (const match of candidates) {
    if (/\bLCCN\s*:?\s*$/i.test(input.slice(0, match.index))) continue;
    const isbn = match[0].replace(/[\s–—−-]/g, '').toUpperCase();
    const sum = [...isbn].reduce((total, digit, index) => {
      const weight = isbn.length === 10 ? 10 - index : 1 + 2 * (index % 2);
      return total + (digit === 'X' ? 10 : Number(digit)) * weight;
    }, 0);
    if (sum % (isbn.length === 10 ? 11 : 10) !== 0) continue;
    if (isbn.length === 13) {
      isbns.add(isbn);
      continue;
    }
    const prefix = `978${isbn.slice(0, 9)}`;
    const weighted = [...prefix].reduce(
      (total, digit, index) => total + Number(digit) * (1 + 2 * (index % 2)),
      0,
    );
    isbns.add(`${prefix}${(10 - (weighted % 10)) % 10}`);
  }
  return [...isbns];
}

export function extractIsbn(input: string): string | null {
  return extractAllIsbns(input)[0] ?? null;
}

export function extractPmid(input: string): string | null {
  return (
    input.trim().match(/^(\d{1,9})$/)?.[1] ??
    input.match(
      /(?:\bPMID\s*:?\s*|\bpubmed\.ncbi\.nlm\.nih\.gov\/)(\d{1,9})(?!\w)/i,
    )?.[1] ??
    null
  );
}

export function extractPmcid(input: string): string | null {
  return input.match(/\bPMC\d+\b/i)?.[0].toUpperCase() ?? null;
}

export function sourceOpenUrl(
  source: Partial<BibliographicFields>,
): string | undefined {
  const doi = extractDoi(source.doi ?? '');
  if (doi) return `https://doi.org/${encodeURI(doi)}`;
  const arxivId = extractArxivId(source.arxivId ?? '');
  if (arxivId) return `https://arxiv.org/abs/${encodeURIComponent(arxivId)}`;
  const pmcid = extractPmcid(source.pmcid ?? '');
  if (pmcid) return `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`;
  const pmid = extractPmid(source.pmid ?? '');
  if (pmid) return `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
  return httpUrl(source.url)?.href;
}

export function sourceIdentifiers(source: Partial<BibliographicFields>) {
  return {
    DOI: extractDoi(source.doi ?? '')?.toLowerCase(),
    arXiv: extractArxivId(source.arxivId ?? '')
      ?.toLowerCase()
      .replace(/v\d+$/, ''),
    PMID: extractPmid(source.pmid ?? '') ?? undefined,
    PMCID: extractPmcid(source.pmcid ?? '') ?? undefined,
    ISBN: extractIsbn(source.isbn ?? '') ?? undefined,
  };
}

export function normalizeOpenAlexId(value?: string | null): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const match =
    /^(?:https?:\/\/(?:api\.)?openalex\.org\/(?:works\/)?)?(W\d+)$/i.exec(
      trimmed,
    );
  return match ? match[1].toUpperCase() : undefined;
}

export function arxivDoi(input: string): string | undefined {
  const id = extractArxivId(input)?.toLowerCase().replace(/v\d+$/, '');
  return id ? `10.48550/arxiv.${id}` : undefined;
}

export function isArxivDoi(doi: string): boolean {
  return /^10\.48550\/arxiv\./i.test(doi);
}

export const pdfHeaderBytes = 1024;

export function hasPdfMagic(bytes: Uint8Array): boolean {
  const magic = [0x25, 0x50, 0x44, 0x46, 0x2d];
  const end = Math.min(bytes.length, pdfHeaderBytes) - magic.length;
  for (let offset = 0; offset <= end; offset++) {
    if (magic.every((byte, index) => bytes[offset + index] === byte))
      return true;
  }
  return false;
}
