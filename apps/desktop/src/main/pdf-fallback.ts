import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import {
  extractArxivId,
  extractDoi,
  extractIsbn,
  type NoscoDocument,
  type NoscoHeader,
  type NoscoParagraph,
} from '@maple/shared';

export function usablePdfTitle(value: string | undefined, fileStem: string) {
  const title = value?.trim();
  return title &&
    !/^(?:microsoft word\b|untitled\b|document\d*$)/i.test(title) &&
    !/\.(?:pdf|docx?)$/i.test(title) &&
    title.toLowerCase() !== fileStem.toLowerCase()
    ? title
    : undefined;
}

function metadataText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (Array.isArray(value))
    return value.map(metadataText).filter(Boolean).join('; ') || undefined;
}

// A short half-title followed by an ISBN/copyright page identifies book front
// matter. Keep the evidence local so series lists and cited books cannot win.
export function bookFrontMatter(
  pages: string[],
): { title: string; isbn: string; year?: number } | undefined {
  const first = pages.findIndex((page) => page.trim().length > 0);
  if (first < 0) return;
  const lines = pages[first]
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > 8) return;
  const title = lines.join(' ').replace(/\s+/g, ' ');
  if (title.length < 8 || title.length > 250) return;
  for (const page of pages.slice(first + 1)) {
    if (!/(?:©|copyright|all rights reserved)/i.test(page)) continue;
    const isbn = page
      .split('\n')
      .filter((line) => /\bISBN(?:-1[03])?\s*:?/i.test(line))
      .map(extractIsbn)
      .find(Boolean);
    if (!isbn) continue;
    const year = page.match(
      /(?:©|copyright)\s*(?:\(c\)\s*)?((?:19|20)\d{2})/i,
    )?.[1];
    return { title, isbn, year: year ? Number(year) : undefined };
  }
}

export async function extractPdfFallback(pdfPath: string): Promise<{
  header: NoscoHeader & { isbn?: string };
  embeddedTitle?: string;
  bookTitle?: string;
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
      const firstLines: Array<{ text: string; size: number }> = [];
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
        const lines: typeof firstLines = [];
        const flush = () => {
          if (line.trim()) lines.push({ text: line.trim(), size });
          line = '';
          size = 0;
        };
        for (const item of data?.items ?? []) {
          if (!('str' in item)) continue;
          line += `${item.str} `;
          size = Math.max(size, item.height);
          if (item.hasEOL) flush();
        }
        flush();
        const body = lines.map(({ text }) => text).join('\n');
        sampledPages.push(body);
        if (!firstLines.length) firstLines.push(...lines);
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
        ...firstLines.map(({ text }) => text),
      ].join('\n');
      const titleLines = firstLines.filter(
        ({ text }) => text.length <= 250 && /\p{L}/u.test(text),
      );
      const embeddedTitle =
        usablePdfTitle(metadataText(info?.Title), fileStem) ??
        usablePdfTitle(metadataText(xmp?.get('dc:title')), fileStem);
      header.title =
        embeddedTitle ??
        book?.title ??
        titleLines.sort((a, b) => b.size - a.size)[0]?.text ??
        fileStem;
      header.authors = author
        ?.split(/\s*(?:[;,]|\band\b|&)\s*/i)
        .filter(Boolean)
        .map((raw_name) => ({ raw_name }));
      header.abstract_text = subject;
      header.keywords = keywords?.split(/\s*[,;]\s*/).filter(Boolean);
      header.doi = extractDoi(identifiers) ?? undefined;
      header.arxiv_id =
        identifiers.split('\n').map(extractArxivId).find(Boolean) ??
        Array.from(
          identifiers.matchAll(
            /(?:arxiv:\s*|https?:\/\/(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf)\/)([a-z][a-z0-9.-]*\/\d{7}(?:v\d+)?|\d{4}\.\d{4,5}(?:v\d+)?)/gi,
          ),
          ([, id]) => extractArxivId(id),
        ).find(Boolean) ??
        undefined;
      header.isbn = book?.isbn ?? extractIsbn(identifiers) ?? undefined;
      if (book?.year) header.publication_date = { year: book.year };
      if (paragraphs.length)
        document.body = [
          { elements: paragraphs.map((Paragraph) => ({ Paragraph })) },
        ];
      return {
        header,
        embeddedTitle,
        bookTitle: book ? header.title : undefined,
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
