import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  type BibliographicFields,
  consolidateMetadata,
  firstAuthorMatches,
  type MetadataConsolidationResult,
  type NoscoExtractionStatus,
  type NoscoPageFailure,
  noscoInspectToSourceFields,
  titleSimilarity,
} from '@ziegel/shared';
import { NoscoService } from '../src/main/nosco-service';

const [directory, manifestPath] = process.argv.slice(2);
if (!directory) {
  throw new Error('Pass a directory for corpus PDFs and an optional manifest.');
}

type CorpusExpectation = Pick<
  BibliographicFields,
  'title' | 'type' | 'year'
> & {
  authors?: { first?: string; last: string }[];
  doi?: string | null;
};

interface CorpusEntry {
  id: string;
  filename: string;
  sourceUrl: string;
  sha256?: string;
  expected: CorpusExpectation;
}

interface CorpusRow {
  id: string;
  expected: CorpusExpectation;
  local: BibliographicFields;
  extractionStatus: NoscoExtractionStatus;
  failedPages: NoscoPageFailure[];
  localScores: ReturnType<typeof score>;
  consolidated?: BibliographicFields;
  provider?: MetadataConsolidationResult['provider'];
  consolidatedScores?: ReturnType<typeof score>;
}

const manifest: CorpusEntry[] = JSON.parse(
  await readFile(
    manifestPath ??
      new URL('../test/fixtures/pdf-metadata-corpus.json', import.meta.url),
    'utf8',
  ),
);
const nosco = new NoscoService();
await mkdir(directory, { recursive: true });

function score(actual: BibliographicFields, expected: CorpusExpectation) {
  return {
    title: titleSimilarity(actual.title, expected.title) >= 0.9,
    firstAuthor: firstAuthorMatches(
      actual.authors,
      expected.authors?.map((author) => ({ kind: 'person', ...author })),
    ),
    year: actual.year === expected.year,
    type: actual.type === expected.type,
    ...(expected.doi !== undefined && {
      doi:
        (actual.doi?.toLowerCase() ?? null) ===
        (expected.doi?.toLowerCase() ?? null),
    }),
  };
}

const rows: CorpusRow[] = [];
for (const entry of manifest) {
  if (
    !entry.filename ||
    /[/\\]/.test(entry.filename) ||
    !entry.filename.endsWith('.pdf')
  ) {
    throw new Error(`Invalid PDF filename for ${entry.id}`);
  }
  const path = resolve(directory, entry.filename);
  let bytes = await readFile(path).catch((error) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
  });
  const downloaded = !bytes;
  if (!bytes) {
    const response = await fetch(entry.sourceUrl, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
      throw new Error(`HTTP ${response.status} for ${entry.id}`);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  if (
    !bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
    (entry.sha256 &&
      createHash('sha256').update(bytes).digest('hex') !== entry.sha256)
  ) {
    throw new Error(`PDF contents did not match the corpus for ${entry.id}`);
  }
  if (downloaded) await writeFile(path, bytes);

  const inspection = await nosco.inspectPdf(path);
  const stem = entry.filename.slice(0, -4);
  const fields = noscoInspectToSourceFields(inspection, stem);
  const candidates = [...inspection.identifier_candidates].sort(
    (a, b) => b.rank - a.rank,
  );
  const options = {
    candidateDois: candidates
      .filter(({ kind }) => kind === 'doi')
      .map(({ value }) => value),
    candidateIsbns: candidates
      .filter(({ kind }) => kind === 'isbn')
      .map(({ value }) => value),
    titleIsFallback: fields.title === stem,
  };
  const row: CorpusRow = {
    id: entry.id,
    expected: entry.expected,
    local: fields,
    extractionStatus: inspection.extraction_status,
    failedPages: inspection.failed_pages,
    localScores: score(fields, entry.expected),
  };
  if (process.env.ZIEGEL_CORPUS_ONLINE) {
    const { source, provider } = await consolidateMetadata(
      fields,
      fetch,
      options,
    );
    row.consolidated = source;
    row.provider = provider;
    row.consolidatedScores = score(source, entry.expected);
  }
  rows.push(row);
}
console.log(JSON.stringify(rows, null, 2));
