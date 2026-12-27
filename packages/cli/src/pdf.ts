import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type {
  NoscoDocument,
  NoscoSection,
  SourceAttachment,
  SourceItem,
} from '@ziegel/shared/cli';
import { paragraphs, rootSections } from '@ziegel/shared/cli';
import type { PdfPageBox } from './pdf-anchor';
import { CliError } from './types';
import type { ProjectWorkspace } from './workspace';

export function selectPdf(source: SourceItem, selector?: string) {
  const pdfs = source.attachments.filter((a) => a.kind === 'pdf');
  const matches =
    selector === undefined
      ? pdfs.slice(0, 1)
      : pdfs.filter(
          (a) =>
            a.name === selector ||
            a.path === selector ||
            (selector.length >= 6 && a.sha256.startsWith(selector)),
        );
  if (matches.length !== 1)
    throw new CliError(
      matches.length
        ? 'Ambiguous PDF. Specify its SHA-256.'
        : `No matching PDF on @${source.citekey}. See ziegel sources show ${source.citekey}.`,
      1,
      'NO_PDF_ATTACHMENT',
    );
  return matches[0];
}

export interface PdfText {
  document: NoscoDocument;
  engine: 'nosco' | 'inspect' | 'pdfjs';
  boxes?: Map<number, PdfPageBox>;
}

async function openPdf(workspace: ProjectWorkspace, pdf: SourceAttachment) {
  const path = await workspace.attachmentAbsolutePath(pdf.path);
  const data = new Uint8Array(await readFile(path));
  if (createHash('sha256').update(data).digest('hex') !== pdf.sha256)
    throw new CliError(
      'PDF contents have changed. Reattach the file in Ziegel.',
      1,
      'PDF_CHANGED',
    );
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return getDocument({
    data,
    verbosity: 0,
    useSystemFonts: false,
    enableXfa: false,
  });
}

export async function readPdfLabels(
  workspace: ProjectWorkspace,
  pdf: SourceAttachment,
) {
  if (pdf.pageLabels) return pdf.pageLabels;
  const cached = await workspace.readCachedPdfIndex(pdf.sha256);
  if (cached) return cached.pageLabels ?? cached.document.page_labels;
  const task = await openPdf(workspace, pdf);
  try {
    return await (await task.promise).getPageLabels();
  } finally {
    await task.destroy();
  }
}

// Keep fallback text in memory. Desktop owns the structured Nosco cache.
export async function readPdfText(
  workspace: ProjectWorkspace,
  pdf: SourceAttachment,
  raw = false,
): Promise<PdfText> {
  const cached = raw ? null : await workspace.readCachedPdfIndex(pdf.sha256);
  if (
    cached &&
    cached.engine !== 'unavailable' &&
    cached.extractionStatus !== 'failed'
  ) {
    for (const { paragraph } of paragraphs(rootSections(cached.document))) {
      if (paragraph.text?.trim())
        return { engine: cached.engine, document: cached.document };
    }
  }
  const task = await openPdf(workspace, pdf);
  try {
    const doc = await task.promise;
    const body: NoscoSection[] = [];
    const boxes = new Map<number, PdfPageBox>();
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const [x0, y0, x1, y1] = page.view;
      boxes.set(n, { view: [0, 0, x1 - x0, y1 - y0], rotate: page.rotate });
      const { items } = await page.getTextContent();
      const elements: NonNullable<NoscoSection['elements']> = [];
      let line = '';
      let rects: {
        page: number;
        x: number;
        y: number;
        width: number;
        height: number;
      }[] = [];
      const flush = () => {
        if (line.trim())
          elements.push({ Paragraph: { text: line.trim(), bboxes: rects } });
        line = '';
        rects = [];
      };
      for (const item of items) {
        if (!('str' in item)) continue;
        line += item.str;
        const [, , , , x, y] = item.transform;
        if (item.str.trim() && item.width > 0 && item.height > 0)
          rects.push({
            page: n,
            x: x - x0,
            y: y1 - y - item.height * 0.8,
            width: item.width,
            height: item.height,
          });
        if (item.hasEOL) flush();
      }
      flush();
      body.push({ elements });
      page.cleanup();
    }
    if (!body.some((s) => s.elements?.length))
      throw new CliError(
        'No readable PDF text. Scanned pages may require OCR.',
        1,
        'PDF_NO_TEXT',
      );
    return {
      engine: 'pdfjs',
      boxes,
      document: {
        schema_version: 2,
        extraction_status: 'complete',
        physical_page_count: doc.numPages,
        sampled_pages: doc.numPages,
        failed_pages: [],
        page_labels: await doc.getPageLabels(),
        header: { schema_version: 2 },
        xmp_diagnostics: [],
        body,
      },
    };
  } finally {
    await task.destroy();
  }
}

export async function pdfGeometry(
  workspace: ProjectWorkspace,
  pdf: SourceAttachment,
  pages: Set<number>,
) {
  const task = await openPdf(workspace, pdf);
  try {
    const doc = await task.promise;
    const boxes = new Map<number, PdfPageBox>();
    for (const n of pages) {
      if (n < 1 || n > doc.numPages)
        throw new CliError(`Page ${n} outside PDF (1–${doc.numPages}).`, 2);
      const page = await doc.getPage(n);
      const [x0, y0, x1, y1] = page.view;
      boxes.set(n, { view: [x0, y0, x1, y1], rotate: page.rotate });
    }
    return boxes;
  } finally {
    await task.destroy();
  }
}
