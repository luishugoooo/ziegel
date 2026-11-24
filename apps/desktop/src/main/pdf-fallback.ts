import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import {
  extractAllDois,
  extractAllIsbns,
  extractArxivId,
  extractDoi,
  extractIsbn,
  isCorruptedOrPlaceholderTitle,
  type NoscoDocument,
  type NoscoHeader,
  type NoscoParagraph,
  normalizeTitle,
  parseSourceAuthor,
} from '@maple/shared';

export function usablePdfTitle(value: string | undefined, fileStem: string) {
  const title = value?.trim();
  return title &&
    title.length <= 240 &&
    !isCorruptedOrPlaceholderTitle(title) &&
    !/^(?:microsoft word\b|untitled\b|document(?:\s*\d+)?$|(?:doi|pii|arxiv):|latex\b|powerpoint\b|slide(?:\s*\d+)?$|layout$|cover(?: sheet| page)?$|full[- ]text$|https?:\/\/|www\.|[\d\s.,/-]+$|(?:springer(?: nature)?|elsevier|wiley|taylor & francis|routledge|sage publications|cambridge university press|oxford university press)$)/i.test(
      title,
    ) &&
    !/\.(?:pdf|docx?|dvi|tex)$/i.test(title) &&
    title.toLowerCase() !== fileStem.toLowerCase()
    ? title
    : undefined;
}

function pdfAuthor(name: string) {
  const author = parseSourceAuthor(name);
  if (!author) return;
  return author.literal
    ? { raw_name: author.literal }
    : { first_name: author.first, last_name: author.last };
}

function metadataText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (Array.isArray(value))
    return value.map(metadataText).filter(Boolean).join('; ') || undefined;
}

// A short half-title followed by an ISBN/copyright page identifies book front
// matter. Keep the evidence local so series lists and cited books cannot win.
export function bookFrontMatter(pages: string[]):
  | {
      title: string;
      isbn: string;
      year?: number;
      doi?: string;
      authors?: NoscoHeader['authors'];
    }
  | undefined {
  const first = pages.findIndex((page) => page.trim().length > 0);
  if (first < 0) return;
  const lines = pages[first]
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > 8) return;
  const contributor =
    /^(?:(?:edited|written) by|by|herausgegeben von|herausgeber(?:innen)?\s*:?)\s*(.*)$/i;
  const contributorLine = lines.findIndex((line) => contributor.test(line));
  const title = lines
    .slice(0, contributorLine < 0 ? undefined : contributorLine)
    .join(' ')
    .replace(/\s+/g, ' ');
  if (title.length < 8 || !usablePdfTitle(title, '')) return;
  let names =
    contributorLine < 0
      ? undefined
      : lines[contributorLine].match(contributor)?.[1] ||
        lines[contributorLine + 1];
  for (const page of pages.slice(first + 1)) {
    const normalized = normalizeTitle(page);
    if (!names && normalized.startsWith(normalizeTitle(title))) {
      const pageLines = page
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const index = pageLines.findIndex((line) => contributor.test(line));
      if (index >= 0)
        names =
          pageLines[index].match(contributor)?.[1] || pageLines[index + 1];
    }
    if (
      !/(?:©|copyright|all rights reserved|alle rechte vorbehalten|bibliografische information|deutsche nationalbibliothek|auflage|verlag|printed in|first published)/i.test(
        page,
      )
    )
      continue;
    const isbn = page
      .split('\n')
      .filter((line) => /\bISBN(?:-1[03])?\s*:?/i.test(line))
      .map(extractIsbn)
      .find(Boolean);
    if (!isbn) continue;
    const year = page.match(
      /(?:©|copyright|first published|auflage)[^\n]{0,80}?\b((?:19|20)\d{2})\b/i,
    )?.[1];
    const doi =
      extractDoi(page.split(/\n(?:references|bibliography)\b/i)[0]) ??
      undefined;
    const authors = names
      ?.split(/\s*(?:;|\band\b|\bund\b|&)\s*/i)
      .map(pdfAuthor)
      .filter((author) => author !== undefined);
    return {
      title,
      isbn,
      year: year ? Number(year) : undefined,
      ...(doi ? { doi } : {}),
      ...(authors?.length ? { authors } : {}),
    };
  }
}

export async function extractPdfFallback(pdfPath: string): Promise<{
  header: NoscoHeader & { isbn?: string };
  embeddedTitle?: string;
  bookTitle?: string;
  bookDoi?: string;
  candidateDois?: string[];
  candidateIsbns?: string[];
  document: NoscoDocument;
  isScanned: boolean;
}> {
  const fileStem = basename(pdfPath, extname(pdfPath)) || 'Untitled';
  const header: NoscoHeader & { isbn?: string } = { title: fileStem };
  const document: NoscoDocument = { header, page_count: 0 };
  try {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const options = {
      data: new Uint8Array(await readFile(pdfPath)),
      isEvalSupported: false,
      useSystemFonts: false,
      verbosity: 0,
      enableXfa: false,
    };
    const task = getDocument(options);
    try {
      const pdf = await task.promise;
      document.page_count = pdf.numPages;
      const metadata = await pdf.getMetadata().catch(() => undefined);
      const info = metadata?.info as Record<string, unknown> | undefined;
      const xmp = metadata?.metadata;
      const field = (key: string, xmpKey: string) =>
        metadataText(info?.[key]) ?? metadataText(xmp?.get(xmpKey));
      const paragraphs: NoscoParagraph[] = [];
      const firstLines: Array<{ text: string; size: number; y?: number }> = [];
      const sampleCount = Math.min(pdf.numPages, 6);
      const sampledPages: string[] = [];
      let letters = 0;
      for (let page = 1; page <= sampleCount; page++) {
        const data = await pdf
          .getPage(page)
          .then((entry) => entry.getTextContent())
          .catch(() => undefined);
        let line = '';
        let size = 0;
        let baseline: number | undefined;
        let previous: { x: number; y: number; width: number } | undefined;
        const lines: typeof firstLines = [];
        const flush = () => {
          if (line.trim()) lines.push({ text: line.trim(), size, y: baseline });
          line = '';
          size = 0;
          previous = undefined;
          baseline = undefined;
        };
        for (const item of data?.items ?? []) {
          if (!('str' in item)) continue;
          const [, , , , x, y] = item.transform;
          if (previous && Math.abs(y - previous.y) > Math.max(2, size * 0.65))
            flush();
          if (
            previous &&
            x - previous.x - previous.width >
              Math.max(0.75, item.height * 0.12) &&
            !/\s$/.test(line) &&
            !/^\s/.test(item.str)
          )
            line += ' ';
          line += item.str;
          if (item.str.trim()) baseline ??= y;
          if (item.str) previous = { x, y, width: item.width };
          size = Math.max(size, item.height);
          if (item.hasEOL) flush();
        }
        flush();
        const body = lines.map(({ text }) => text).join('\n');
        // A withdrawal notice can link to the replacement's DOI.
        const withdrawalNotice =
          page <= 2 &&
          /^(?:withdrawal notice|warning notice|withdrawn [^\n]{0,80}publication)\s*$/im.test(
            body,
          ) &&
          /\b(?:the attached|this|the)\s+publication\s+has\s+been\s+withdrawn/i.test(
            body,
          ) &&
          /superseded\s+by/i.test(body);
        if (!withdrawalNotice) {
          sampledPages.push(body);
          if (!firstLines.length) firstLines.push(...lines);
        }
        if (body)
          paragraphs.push({
            text: body,
            bboxes: [{ page, x: 0, y: 0, width: 0, height: 0 }],
          });
        letters += body.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
      }
      const book = bookFrontMatter(sampledPages);
      const author = field('Author', 'dc:creator');
      const subject = field('Subject', 'dc:description');
      const keywords =
        field('Keywords', 'pdf:keywords') ??
        metadataText(xmp?.get('dc:subject'));
      const identifiers = [
        ...Object.values(info ?? {}).map(metadataText),
        ...Array.from((xmp ?? []) as Iterable<[string, unknown]>, ([, value]) =>
          metadataText(value),
        ),
        metadataText(xmp?.getRaw()),
        ...sampledPages,
      ].filter((value): value is string => !!value);
      const strongDois: string[] = [];
      const weakerDois: string[] = [];
      for (const block of identifiers) {
        let inReferences = false;
        for (const line of block.split('\n')) {
          if (
            /^(?:references|bibliography|literaturverzeichnis)\s*$/i.test(line)
          )
            inReferences = true;
          const cue = line.search(
            /\b(?:superseded by|see also|cited|references)\b/i,
          );
          if (inReferences) weakerDois.push(...extractAllDois(line));
          else if (cue >= 0) {
            strongDois.push(...extractAllDois(line.slice(0, cue)));
            weakerDois.push(...extractAllDois(line.slice(cue)));
          } else strongDois.push(...extractAllDois(line));
        }
      }
      const candidateDois = [
        ...new Set([
          ...(book?.doi ? [book.doi] : []),
          ...strongDois,
          ...weakerDois,
        ]),
      ];
      const candidateIsbns = [
        ...new Set([
          ...(book ? [book.isbn] : []),
          ...identifiers.flatMap(extractAllIsbns),
        ]),
      ];
      const usableTitleLine = (line: { text: string }) =>
        /\p{L}/u.test(line.text) && usablePdfTitle(line.text, fileStem);
      const topLines = firstLines.slice(0, 24);
      const largest = Math.max(
        ...topLines.filter(usableTitleLine).map(({ size }) => size),
      );
      const start = topLines.findIndex(
        (line) => line.size === largest && usableTitleLine(line),
      );
      const titleLines: string[] = [];
      if (start >= 0) {
        let y = topLines[start].y;
        for (const line of topLines.slice(start, start + 5)) {
          if (
            Math.abs(line.size - largest) > Math.max(0.5, largest * 0.05) ||
            !usableTitleLine(line) ||
            (y !== undefined &&
              line.y !== undefined &&
              Math.abs(y - line.y) > largest * 2)
          )
            break;
          titleLines.push(line.text);
          y = line.y;
        }
      }
      const embeddedTitle =
        usablePdfTitle(metadataText(info?.Title), fileStem) ??
        usablePdfTitle(metadataText(xmp?.get('dc:title')), fileStem);
      header.title =
        embeddedTitle ??
        book?.title ??
        usablePdfTitle(titleLines.join(' '), fileStem) ??
        titleLines[0] ??
        fileStem;
      header.authors =
        book?.authors ??
        author
          ?.split(/\s*(?:[;,]|\band\b|&)\s*/i)
          .map(pdfAuthor)
          .filter((author) => author !== undefined);
      header.abstract_text = subject;
      header.keywords = keywords?.split(/\s*[,;]\s*/).filter(Boolean);
      header.doi = book?.doi ?? strongDois[0];
      header.arxiv_id =
        extractArxivId(identifiers.join('\n')) ??
        identifiers.map(extractArxivId).find(Boolean) ??
        undefined;
      header.isbn = candidateIsbns[0];
      if (book?.year) header.publication_date = { year: book.year };
      if (paragraphs.length)
        document.body = [
          { elements: paragraphs.map((Paragraph) => ({ Paragraph })) },
        ];
      return {
        header,
        embeddedTitle,
        bookTitle: book?.title,
        bookDoi: book?.doi,
        candidateDois,
        candidateIsbns,
        document,
        isScanned: sampleCount > 0 && letters / sampleCount < 30,
      };
    } finally {
      await task.destroy().catch(() => undefined);
    }
  } catch {
    return { header, document, isScanned: false };
  }
}
