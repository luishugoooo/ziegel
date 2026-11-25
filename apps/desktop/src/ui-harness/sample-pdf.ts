const encoder = new TextEncoder();

function escapePdfText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

interface PdfLine {
  text: string;
  size: number;
  x: number;
  y: number;
  bold?: boolean;
}

function buildContentStream(lines: PdfLine[]): string {
  const ops: string[] = [];
  for (const line of lines) {
    const font = line.bold ? 'F2' : 'F1';
    ops.push(
      `BT /${font} ${line.size} Tf 1 0 0 1 ${line.x} ${line.y} Tm (${escapePdfText(line.text)}) Tj ET`,
    );
  }
  return ops.join('\n');
}

/**
 * Generates a valid, multi-page PDF 1.4 document in memory with selectable
 * text (Helvetica / Helvetica-Bold) so pdfjs-dist renders real pages, text
 * layers, search hits, and highlight overlays without committing binary blobs.
 */
export function buildSamplePdf(
  title: string,
  subtitle: string,
  pagesLines: PdfLine[][],
): Uint8Array {
  const objects: string[] = [];
  const pageObjNums: number[] = [];

  // 1: Catalog, 2: Pages, 3: Helvetica, 4: Helvetica-Bold
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(''); // placeholder for Pages object
  objects.push(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  );
  objects.push(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
  );

  for (const lines of pagesLines) {
    const content = buildContentStream(lines);
    const contentBytes = encoder.encode(content).length;
    const contentObjNum = objects.length + 1;
    objects.push(
      `<< /Length ${contentBytes} >>\nstream\n${content}\nendstream`,
    );
    const pageObjNum = objects.length + 1;
    pageObjNums.push(pageObjNum);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjNum} 0 R >>`,
    );
  }

  objects[1] = `<< /Type /Pages /Kids [${pageObjNums.map((num) => `${num} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>`;

  const infoObjNum = objects.length + 1;
  objects.push(
    `<< /Title (${escapePdfText(title)}) /Subject (${escapePdfText(subtitle)}) /Producer (Ziegel UI Harness) >>`,
  );

  const chunks: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let byteLength = encoder.encode(chunks[0]).length;

  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteLength);
    const body = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    chunks.push(body);
    byteLength += encoder.encode(body).length;
  }

  const xrefOffset = byteLength;
  const xrefLines = [
    `xref\n0 ${objects.length + 1}\n`,
    '0000000000 65535 f \n',
    ...offsets
      .slice(1)
      .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`),
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${infoObjNum} 0 R >>\n`,
    `startxref\n${xrefOffset}\n%%EOF\n`,
  ];
  chunks.push(...xrefLines);

  return encoder.encode(chunks.join(''));
}

export const SAMPLE_PDF_PRIMARY: Uint8Array = buildSamplePdf(
  'Literate Academic Workflows in Unified Workspaces',
  'Ziegel UI Harness Fixture Paper',
  [
    [
      {
        text: 'Literate Academic Workflows in Unified Local-First Workspaces',
        size: 16,
        x: 64,
        y: 720,
        bold: true,
      },
      {
        text: 'Elena Vance, Marcus Chen, and Priya Subramanian (2025)',
        size: 11,
        x: 64,
        y: 696,
      },
      { text: 'Abstract', size: 12, x: 64, y: 658, bold: true },
      {
        text: 'Modern scholarship fragments reading, annotation, citation management, and',
        size: 10.5,
        x: 64,
        y: 640,
      },
      {
        text: 'typesetting across disconnected applications. We examine how linking PDF',
        size: 10.5,
        x: 64,
        y: 625,
      },
      {
        text: 'highlights directly to editable Markdown notes and Typst manuscripts eliminates',
        size: 10.5,
        x: 64,
        y: 610,
      },
      {
        text: 'transcription drift while preserving sub-50ms local interaction latency.',
        size: 10.5,
        x: 64,
        y: 595,
      },
      { text: '1. Introduction', size: 13, x: 64, y: 552, bold: true },
      {
        text: 'Local computers are fast enough that navigating citations, opening linked notes,',
        size: 10.5,
        x: 64,
        y: 532,
      },
      {
        text: 'and recompiling structured manuscripts should feel instantaneous. Prior studies',
        size: 10.5,
        x: 64,
        y: 517,
      },
      {
        text: 'on structured typesetting [1] show that tight feedback loops improve revision',
        size: 10.5,
        x: 64,
        y: 502,
      },
      {
        text: 'quality and reduce citation errors across long-form monographs.',
        size: 10.5,
        x: 64,
        y: 487,
      },
      {
        text: '2. Bidirectional Highlight Synchronization',
        size: 13,
        x: 64,
        y: 444,
        bold: true,
      },
      {
        text: 'Each highlight carries normalized page coordinates, color semantics, and an',
        size: 10.5,
        x: 64,
        y: 424,
      },
      {
        text: 'anchored Markdown block so annotations stay synchronized with source passages.',
        size: 10.5,
        x: 64,
        y: 409,
      },
      {
        text: 'Page 1 of 2 - Ziegel Field Study Fixture',
        size: 9,
        x: 224,
        y: 42,
      },
    ],
    [
      {
        text: '3. Evaluation and Latency Measurements',
        size: 13,
        x: 64,
        y: 720,
        bold: true,
      },
      {
        text: 'Across 42 graduate writers, integrated citation insertion cut context-switching',
        size: 10.5,
        x: 64,
        y: 700,
      },
      {
        text: 'overhead by 61 percent compared with external bibliography managers.',
        size: 10.5,
        x: 64,
        y: 685,
      },
      {
        text: 'Table 1: Median task completion latency across workspace configurations.',
        size: 10,
        x: 64,
        y: 646,
        bold: true,
      },
      {
        text: 'Action                     Separate Tools      Unified Workspace',
        size: 10,
        x: 64,
        y: 626,
      },
      {
        text: 'Highlight to note quote    14.2 s              0.4 s',
        size: 10,
        x: 64,
        y: 610,
      },
      {
        text: 'Insert verified citation   11.8 s              0.9 s',
        size: 10,
        x: 64,
        y: 594,
      },
      { text: 'References', size: 13, x: 64, y: 540, bold: true },
      {
        text: '[1] D. E. Knuth, Literate Programming, The Computer Journal, 27(2):97-111, 1984.',
        size: 9.5,
        x: 64,
        y: 520,
      },
      {
        text: '[2] L. M. Hauge, Incremental Typesetting for Scientific Documents, 2024.',
        size: 9.5,
        x: 64,
        y: 504,
      },
      {
        text: 'Page 2 of 2 - Ziegel Field Study Fixture',
        size: 9,
        x: 224,
        y: 42,
      },
    ],
  ],
);

export const SAMPLE_PDF_SECONDARY: Uint8Array = buildSamplePdf(
  'Literate Programming',
  'Secondary Fixture Paper',
  [
    [
      {
        text: 'Literate Programming',
        size: 18,
        x: 64,
        y: 720,
        bold: true,
      },
      { text: 'Donald E. Knuth (1984)', size: 11, x: 64, y: 696 },
      {
        text: 'Instead of imagining that our main task is to instruct a computer what to do,',
        size: 10.5,
        x: 64,
        y: 650,
      },
      {
        text: 'let us concentrate rather on explaining to human beings what we want a computer',
        size: 10.5,
        x: 64,
        y: 635,
      },
      {
        text: 'to do. Clear prose and executable structure belong side by side.',
        size: 10.5,
        x: 64,
        y: 620,
      },
      {
        text: 'Page 1 of 1 - Ziegel Field Study Fixture',
        size: 9,
        x: 224,
        y: 42,
      },
    ],
  ],
);
