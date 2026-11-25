import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  consolidateMetadata,
  firstAuthorMatches,
  titleSimilarity,
} from '@ziegel/shared';
import { NoscoService } from '../src/main/nosco-service';
import { ProjectManager } from '../src/main/project-manager';

const [directory, manifestPath] = process.argv.slice(2);
if (!directory) {
  throw new Error('Pass a directory for corpus PDFs and an optional manifest.');
}

const manifest = JSON.parse(
  await readFile(
    manifestPath ??
      new URL('../test/fixtures/pdf-metadata-corpus.json', import.meta.url),
    'utf8',
  ),
);
const nosco = new NoscoService();
const manager = new ProjectManager({
  registryDir: directory,
  nosco: process.env.ZIEGEL_CORPUS_PDFJS_ONLY ? undefined : nosco,
});
if (!process.env.ZIEGEL_CORPUS_PDFJS_ONLY) {
  const availability = await nosco.checkAvailability();
  if (!availability.available) throw new Error(availability.error);
}
await mkdir(directory, { recursive: true });

function score(actual, expected) {
  return {
    title: titleSimilarity(actual.title, expected.title) >= 0.9,
    firstAuthor: firstAuthorMatches(actual.authors, expected.authors),
    year: actual.year === expected.year,
    type: actual.type === expected.type,
    ...(expected.doi !== undefined && {
      doi:
        (actual.doi?.toLowerCase() ?? null) ===
        (expected.doi?.toLowerCase() ?? null),
    }),
  };
}

const rows = [];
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
    if (error.code !== 'ENOENT') throw error;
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

  const { fields, options } = await manager.readPdfMetadata(
    path,
    entry.filename.slice(0, -4),
  );
  const row = {
    id: entry.id,
    expected: entry.expected,
    local: fields,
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
