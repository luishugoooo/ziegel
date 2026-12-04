import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  type AttachmentKind,
  attachmentExtensionForKind,
  authorSortKey,
  type Collection,
  createSourceNoteTemplate,
  detectDuplicateOrPreprint,
  firstAuthorKey,
  generateCitekey,
  type HighlightInsertionOrder,
  isBookCompatibleIsbnMatch,
  isValidCitekey,
  normalizeTitle,
  type ProjectData,
  type SourceHighlight,
  type SourceItem,
  shouldSyncHighlightToNote,
  sourceIdentifiers,
  upsertHighlightInMarkdown,
} from '@ziegel/shared';
import type { BulkImportDuplicatePolicy } from '../../shared/ipc';
import type { ProjectMutationPayload } from '../project-events';
import { canonicalJson, type FileChange, projectPath } from '../project-files';
import {
  AttachmentImportStage,
  type StagedAttachment,
} from './attachment-store';
import { listFiles } from './note-service';
import {
  availableCaseInsensitiveCopyPath,
  now,
  type OpenProject,
  ProjectDraft,
  readIfPresent,
  safeFilenameStem,
  slugifyProjectName,
  sortedUniqueIds,
} from './project-store';
import {
  mergeMissingMetadata,
  sourceFields,
  validateHighlight,
  validateSource,
} from './source-service';

function hasConflictingIdentifiers(
  left: Partial<SourceItem>,
  right: Partial<SourceItem>,
): boolean {
  const a = sourceIdentifiers(left);
  const b = sourceIdentifiers(right);
  if (a.DOI && b.DOI && a.DOI !== b.DOI) return true;
  if (a.arXiv && b.arXiv && a.arXiv !== b.arXiv) return true;
  if (a.PMID && b.PMID && a.PMID !== b.PMID) return true;
  if (a.PMCID && b.PMCID && a.PMCID !== b.PMCID) return true;
  if (
    a.ISBN &&
    b.ISBN &&
    a.ISBN !== b.ISBN &&
    isBookCompatibleIsbnMatch(left, right)
  ) {
    return true;
  }
  return false;
}

interface DuplicateLookupIndex {
  byDoi: Map<string, SourceItem[]>;
  byArxiv: Map<string, SourceItem[]>;
  byPmid: Map<string, SourceItem[]>;
  byPmcid: Map<string, SourceItem[]>;
  byIsbn: Map<string, SourceItem[]>;
  byTitle: Map<string, SourceItem[]>;
  byFirstAuthor: Map<string, SourceItem[]>;
  authorless: SourceItem[];
  bySha256: Map<string, SourceItem[]>;
}

function firstAuthorSurnameKeys(
  authors: SourceItem['authors'] | undefined,
): string[] {
  const first = authors?.[0];
  if (!first) return [];
  const primary = firstAuthorKey([first]);
  const tokens = authorSortKey(first)
    .normalize('NFKD')
    .replace(/[ßẞ]/g, 'ss')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu);
  const lastToken = tokens?.at(-1);
  return [
    ...new Set([primary, lastToken].filter((k): k is string => Boolean(k))),
  ];
}

function pushToIndex(
  map: Map<string, SourceItem[]>,
  key: string | undefined,
  source: SourceItem,
) {
  if (!key) return;
  const list = map.get(key);
  if (list) {
    if (!list.includes(source)) list.push(source);
  } else {
    map.set(key, [source]);
  }
}

function buildDuplicateLookupIndex(
  sources: SourceItem[],
): DuplicateLookupIndex {
  const index: DuplicateLookupIndex = {
    byDoi: new Map(),
    byArxiv: new Map(),
    byPmid: new Map(),
    byPmcid: new Map(),
    byIsbn: new Map(),
    byTitle: new Map(),
    byFirstAuthor: new Map(),
    authorless: [],
    bySha256: new Map(),
  };
  for (const source of sources) indexSourceForDuplicates(index, source);
  return index;
}

function indexSourceForDuplicates(
  index: DuplicateLookupIndex,
  source: SourceItem,
) {
  const ids = sourceIdentifiers(source);
  pushToIndex(index.byDoi, ids.DOI, source);
  pushToIndex(index.byArxiv, ids.arXiv, source);
  pushToIndex(index.byPmid, ids.PMID, source);
  pushToIndex(index.byPmcid, ids.PMCID, source);
  pushToIndex(index.byIsbn, ids.ISBN, source);
  const normTitle = normalizeTitle(source.title);
  if (normTitle) pushToIndex(index.byTitle, normTitle, source);
  const authorKeys = firstAuthorSurnameKeys(source.authors);
  if (authorKeys.length) {
    for (const key of authorKeys) pushToIndex(index.byFirstAuthor, key, source);
  } else if (!index.authorless.includes(source)) {
    index.authorless.push(source);
  }
  if (source.attachment?.sha256) {
    pushToIndex(index.bySha256, source.attachment.sha256, source);
  }
}

function findUnambiguousDuplicate(
  candidate: Partial<SourceItem> & { title: string },
  sha256: string | undefined,
  index: DuplicateLookupIndex,
): SourceItem | undefined {
  const ids = sourceIdentifiers(candidate);

  // 1. Exact strong identifiers (DOI, arXiv, PMID, PMCID)
  const strongBuckets = [
    ids.DOI ? index.byDoi.get(ids.DOI) : undefined,
    ids.arXiv ? index.byArxiv.get(ids.arXiv) : undefined,
    ids.PMID ? index.byPmid.get(ids.PMID) : undefined,
    ids.PMCID ? index.byPmcid.get(ids.PMCID) : undefined,
  ];
  for (const bucket of strongBuckets) {
    if (!bucket?.length) continue;
    const matches = bucket.filter(
      (source) => !hasConflictingIdentifiers(candidate, source),
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return undefined;
  }

  // 2. Book-compatible ISBN match (prevents distinct chapters sharing a volume ISBN from colliding)
  if (ids.ISBN) {
    const matches = (index.byIsbn.get(ids.ISBN) ?? []).filter(
      (source) =>
        isBookCompatibleIsbnMatch(candidate, source) &&
        !hasConflictingIdentifiers(candidate, source),
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return undefined;
  }

  // 3. High-confidence title + author match across all same-author & authorless candidates
  const authorKeys = firstAuthorSurnameKeys(candidate.authors);
  if (authorKeys.length) {
    const titlePool = new Set<SourceItem>();
    for (const key of authorKeys) {
      for (const source of index.byFirstAuthor.get(key) ?? []) {
        if (!hasConflictingIdentifiers(candidate, source))
          titlePool.add(source);
      }
    }
    const normTitle = normalizeTitle(candidate.title);
    for (const source of (normTitle
      ? index.byTitle.get(normTitle)
      : undefined) ?? []) {
      if (!hasConflictingIdentifiers(candidate, source)) titlePool.add(source);
    }
    if (titlePool.size > 0) {
      for (const source of index.authorless) {
        if (!hasConflictingIdentifiers(candidate, source))
          titlePool.add(source);
      }
      const match = detectDuplicateOrPreprint(
        { ...candidate, isbn: undefined },
        [...titlePool],
      );
      if (
        match &&
        match.confidence === 'high' &&
        (match.matchCount === undefined || match.matchCount === 1)
      ) {
        const target = [...titlePool].find(
          (source) => source.id === match.existingSourceId,
        );
        if (target && !hasConflictingIdentifiers(candidate, target)) {
          return target;
        }
      }
    }
  }

  // 4. Exact attachment SHA-256 match (only when non-conflicting and unambiguous)
  if (sha256) {
    const matches = (index.bySha256.get(sha256) ?? []).filter(
      (source) => !hasConflictingIdentifiers(candidate, source),
    );
    if (matches.length === 1) return matches[0];
  }

  return undefined;
}

function preferredAvailableCitekey(
  preferred: string | undefined,
  source: SourceItem,
  usedKeys: Set<string>,
): string {
  const candidate = preferred?.trim();
  if (candidate && isValidCitekey(candidate)) {
    if (!usedKeys.has(candidate)) {
      usedKeys.add(candidate);
      return candidate;
    }
    // Disambiguate colliding explicit citekeys cleanly while keeping the base recognizable.
    for (let suffix = 1; ; suffix++) {
      let letters = '';
      for (let n = suffix; n > 0; n = Math.floor((n - 1) / 26)) {
        letters = String.fromCharCode(97 + ((n - 1) % 26)) + letters;
      }
      const next = `${candidate}${letters}`;
      if (!usedKeys.has(next)) {
        usedKeys.add(next);
        return next;
      }
    }
  }
  const generated = generateCitekey(
    {
      ...source,
      title: source.title.slice(0, 80),
      authors: source.authors
        .slice(0, 1)
        .map((author) =>
          author.kind === 'org'
            ? { ...author, name: author.name.slice(0, 80) }
            : { ...author, last: author.last.slice(0, 80) },
        ),
    },
    usedKeys,
  );
  usedKeys.add(generated);
  return generated;
}

export type { BulkImportDuplicatePolicy };

export interface BulkImportCollectionInput {
  key: string;
  name: string;
  parentKey?: string | null;
}

export interface BulkImportSourceInput {
  originKey?: string;
  fields: Partial<SourceItem> & { title: string };
  citekey?: string;
  createdAt?: string;
  /** Keys referencing `BulkImportBatchInput.collections`. */
  collectionKeys?: string[];
  /** Existing Ziegel collection IDs to assign directly (e.g. from AddSourceDialog). */
  existingCollectionIds?: string[];
  attachment?: {
    kind: AttachmentKind;
    localFilePath: string;
    sourceUrl?: string;
  };
  /**
   * Optional async resolver invoked after the attachment is staged (so SHA-256 and
   * sanitized snapshot `canonicalText` are known) to produce validated `SourceHighlight`s
   * and any fallback quote blocks.
   */
  resolveHighlights?: (context: {
    sourceId: string;
    attachmentKind: AttachmentKind;
    stagedPath: string;
    attachmentSha256: string;
    snapshotCanonicalText?: string;
    fallbackTimestamp: string;
  }) => Promise<{
    highlights: SourceHighlight[];
    fallbackNoteQuotes: Array<{
      text?: string;
      comment?: string;
      page?: number;
    }>;
  }>;
  /** Additional markdown sections (e.g. converted Zotero child notes) to append to the linked note. */
  childNoteSections?: Array<{
    stableKey?: string;
    title?: string;
    markdown: string;
  }>;
  /** Quote/comment fallbacks preserved even if attachment staging fails or existing attachment bytes differ. */
  fallbackNoteQuotes?: Array<{
    text?: string;
    comment?: string;
    page?: number;
  }>;
  /** Primary annotation quotes/comments used as fallback only when attachment staging or highlight resolution does not produce results. */
  primaryAnnotationFallbacks?: Array<{
    text?: string;
    comment?: string;
    page?: number;
  }>;
}

export interface BulkImportStandaloneNoteInput {
  stableKey?: string;
  title: string;
  markdown: string;
}

export interface BulkImportBatchInput {
  collections?: BulkImportCollectionInput[];
  sources: BulkImportSourceInput[];
  standaloneNotes?: BulkImportStandaloneNoteInput[];
  duplicatePolicy?: BulkImportDuplicatePolicy;
}

export interface BulkImportResult {
  projectId: string;
  projectName: string;
  projectPath: string;
  collectionsCreated: number;
  importedSources: number;
  mergedSources: number;
  skippedDuplicates: number;
  attachmentsImported: number;
  failedAttachments: number;
  highlightsImported: number;
  notesImported: number;
}

function highlightOverlapKey(highlight: SourceHighlight): string {
  const anchor = highlight.anchor;
  if (anchor.kind === 'pdf') {
    if (anchor.strokes?.length) {
      const firstStroke = anchor.strokes[0];
      const firstPt = firstStroke.points[0];
      const lastStroke = anchor.strokes[anchor.strokes.length - 1];
      const lastPt = lastStroke.points[lastStroke.points.length - 1];
      const strokeSig = `${anchor.strokes.length}:${Math.round(firstPt.x * 1000)},${Math.round(firstPt.y * 1000)}-${Math.round(lastPt.x * 1000)},${Math.round(lastPt.y * 1000)}`;
      return `pdf-ink:${anchor.page}:${strokeSig}`;
    }
    const rectSig = anchor.rects
      .slice(0, 3)
      .map(
        (r) =>
          `${Math.round(r.x * 1000)},${Math.round(r.y * 1000)},${Math.round(r.width * 1000)},${Math.round(r.height * 1000)}`,
      )
      .join('|');
    return `pdf:${anchor.page}:${rectSig}:${highlight.text.trim()}`;
  }
  if (anchor.kind === 'epub') {
    return `epub:${anchor.sectionIndex}:${anchor.quote.start}:${anchor.quote.end}:${highlight.text.trim()}`;
  }
  return `snap:${anchor.quote.start}:${anchor.quote.end}:${highlight.text.trim()}`;
}

function stableNoteMarker(stableKey: string): string {
  const clean = stableKey.replace(/[^\w:.-]/g, '_');
  return `<!-- ziegel:import:${clean} -->`;
}

function formatFallbackQuotesMarkdown(
  quotes: Array<{ text?: string; comment?: string; page?: number }>,
): string {
  const blocks: string[] = [];
  for (const item of quotes) {
    const lines: string[] = [];
    if (item.text?.trim()) {
      lines.push(
        item.text
          .trim()
          .split(/\r\n?|\n/)
          .map((line) => (line ? `> ${line}` : '>'))
          .join('\n'),
      );
    }
    if (item.page !== undefined) lines.push(`p. ${item.page}`);
    if (item.comment?.trim()) lines.push(item.comment.trim());
    if (lines.length) blocks.push(lines.join('\n\n'));
  }
  return blocks.join('\n\n');
}

function appendSectionsToLinkedNote(
  existingMarkdown: string,
  source: SourceItem,
  newHighlights: SourceHighlight[],
  fallbackQuotes: Array<{ text?: string; comment?: string; page?: number }>,
  childNotes: Array<{ stableKey?: string; title?: string; markdown: string }>,
  insertionOrder: HighlightInsertionOrder | undefined,
): string | undefined {
  const syncableHighlights = newHighlights.filter((highlight) =>
    shouldSyncHighlightToNote(highlight),
  );
  const nonEmptyChildNotes = childNotes.filter((note) => note.markdown.trim());
  if (
    !syncableHighlights.length &&
    !fallbackQuotes.length &&
    !nonEmptyChildNotes.length
  ) {
    return undefined;
  }
  let content = existingMarkdown || createSourceNoteTemplate(source);
  for (const highlight of syncableHighlights) {
    content = upsertHighlightInMarkdown(content, source, highlight, {
      insertionOrder,
    });
  }
  const extraParts: string[] = [];
  const fallbackMd = formatFallbackQuotesMarkdown(fallbackQuotes);
  if (fallbackMd && !content.includes(fallbackMd)) {
    extraParts.push(fallbackMd);
  }
  for (const note of nonEmptyChildNotes) {
    const trimmed = note.markdown.trim();
    if (!trimmed) continue;
    const marker = note.stableKey
      ? stableNoteMarker(note.stableKey)
      : undefined;
    if (marker && content.includes(marker)) continue;
    if (!marker && content.includes(trimmed)) continue;
    const body =
      note.title?.trim() && !trimmed.startsWith('#')
        ? `### ${note.title.trim()}\n\n${trimmed}`
        : trimmed;
    extraParts.push(marker ? `${marker}\n${body}` : body);
  }
  if (extraParts.length) {
    const needsNotesHeading = !/^##\s+Notes\b/im.test(content);
    const separator = content.endsWith('\n\n')
      ? ''
      : content.endsWith('\n')
        ? '\n'
        : '\n\n';
    content += `${separator}${needsNotesHeading ? '## Notes\n\n' : ''}${extraParts.join('\n\n')}\n`;
  }
  return content;
}

export type BulkImportOptions = {
  /** When true, requires `projectId` to remain the active project through commit and enforces Sync writability. */
  requireActive?: boolean;
  signal?: AbortSignal;
  onProgress?: (event: {
    current: number;
    total: number;
    label?: string;
  }) => void;
};

interface ImportContext {
  run<T>(work: () => Promise<T>): Promise<T>;
  resolveTarget(id: string, requireActive: boolean): Promise<OpenProject>;
  assertWritable(project: OpenProject): void;
  isActive(project: OpenProject): boolean;
  getInsertionOrder?: () => Promise<HighlightInsertionOrder | undefined>;
  commit(
    project: OpenProject,
    draft: ProjectDraft,
    files: FileChange[],
    mutations: ProjectMutationPayload[],
  ): Promise<void>;
  notifyNote(project: OpenProject, path: string, content: string): void;
  notifyPdf(projectId: string, sourceId: string): void;
  publishStagedProject(
    id: string,
    project: OpenProject,
    data: ProjectData,
  ): Promise<string>;
}

export async function bulkImportIntoProject(
  context: ImportContext,
  projectId: string,
  batch: BulkImportBatchInput,
  options?: BulkImportOptions,
): Promise<BulkImportResult> {
  type FallbackQuote = { text?: string; comment?: string; page?: number };
  const policy: BulkImportDuplicatePolicy = batch.duplicatePolicy ?? 'skip';
  const requireActive = options?.requireActive ?? false;
  const checkCancelled = () => {
    if (options?.signal?.aborted) throw new Error('Import cancelled.');
  };

  // Capture the destination before any filesystem staging.
  const initial = await context.run(async () => {
    checkCancelled();
    const target = await context.resolveTarget(projectId, requireActive);
    context.assertWritable(target);

    const validColIds = new Set(target.data.collections.map((c) => c.id));
    for (const entry of batch.sources) {
      for (const id of entry.existingCollectionIds ?? []) {
        if (!validColIds.has(id))
          throw new Error('Target collection not found.');
      }
    }

    return target.path;
  });

  // Phase B (OUTSIDE the global queue): stage attachments & convert PDF/EPUB/snapshot annotations.
  const staging = await AttachmentImportStage.create(initial);
  const totalSteps =
    batch.sources.length + (batch.standaloneNotes?.length ?? 0);
  let completedSteps = 0;

  interface PreparedSource {
    item: BulkImportSourceInput;
    fields: Partial<SourceItem> & { title: string };
    stagedAtt?: StagedAttachment;
    failedAttachment: boolean;
    preparedSourceId: string;
    resolvedHighlights?: {
      highlights: SourceHighlight[];
      fallbackNoteQuotes: FallbackQuote[];
    };
  }

  const stageAndResolve = async (
    item: BulkImportSourceInput,
    title: string,
    preparedSourceId: string,
  ): Promise<{
    stagedAtt?: StagedAttachment;
    failedAttachment: boolean;
    resolvedHighlights?: PreparedSource['resolvedHighlights'];
  }> => {
    if (!item.attachment) return { failedAttachment: false };
    let stagedAtt: StagedAttachment;
    try {
      stagedAtt = await staging.stage(
        item.attachment.kind,
        {
          localFilePath: item.attachment.localFilePath,
          title,
          sourceUrl: item.attachment.sourceUrl ?? item.fields.url,
        },
        preparedSourceId,
        options?.signal,
      );
    } catch {
      return { failedAttachment: true };
    }
    if (!item.resolveHighlights) return { stagedAtt, failedAttachment: false };
    checkCancelled();
    const resolvedHighlights = await item
      .resolveHighlights({
        sourceId: preparedSourceId,
        attachmentKind: stagedAtt.kind,
        stagedPath: stagedAtt.path,
        attachmentSha256: stagedAtt.sha256,
        snapshotCanonicalText: stagedAtt.canonicalText,
        fallbackTimestamp: item.createdAt ?? now(),
      })
      .catch(() => undefined);
    return { stagedAtt, failedAttachment: false, resolvedHighlights };
  };

  const preparedSources: PreparedSource[] = [];

  try {
    for (const item of batch.sources) {
      checkCancelled();
      options?.onProgress?.({
        current: ++completedSteps,
        total: totalSteps,
        label: item.fields.title,
      });

      const title = item.fields.title?.trim() || 'Untitled';
      const preparedSourceId = randomUUID();
      const staged = await stageAndResolve(item, title, preparedSourceId);
      preparedSources.push({
        item,
        fields: {
          ...structuredClone(sourceFields(item.fields)),
          title,
          type: item.fields.type ?? 'misc',
          authors: structuredClone(item.fields.authors ?? []),
          tags: [...new Set(item.fields.tags ?? [])],
        },
        preparedSourceId,
        ...staged,
      });
    }

    checkCancelled();

    // Phase C (brief queue hold): revalidate target, apply dedup/merge, allocate case-insensitive paths, commit atomically.
    return await context.run(async () => {
      checkCancelled();
      const target = await context.resolveTarget(projectId, requireActive);
      if (target.path !== initial)
        throw new Error('The import project moved during staging.');
      context.assertWritable(target);
      const isActiveTarget = context.isActive(target);
      const insertionOrder = await context.getInsertionOrder?.();

      const draft = new ProjectDraft(target);
      const { data } = draft;
      const files: FileChange[] = [];
      const usedPathsLower = new Set<string>();
      for (const existing of data.sources) {
        if (existing.notePath) {
          usedPathsLower.add(
            join(target.path, ...existing.notePath.split('/')).toLowerCase(),
          );
        }
        if (existing.attachment?.path) {
          usedPathsLower.add(
            join(
              target.path,
              ...existing.attachment.path.split('/'),
            ).toLowerCase(),
          );
        }
      }
      const usedCitekeys = new Set(data.sources.map((s) => s.citekey));
      const dupIndex = buildDuplicateLookupIndex(data.sources);
      const origins = new Map<string, SourceItem>();
      for (const source of data.sources)
        for (const origin of source.importOrigins ?? [])
          if (!origins.has(origin)) origins.set(origin, source);

      const createdCollections: Collection[] = [];
      const writtenNotes: Array<{
        path: string;
        content: string;
        created: boolean;
      }> = [];
      const stagedNoteContents = new Map<string, string>();
      const writtenNoteIndex = new Map<string, number>();
      const fileWriteIndex = new Map<string, number>();
      const recordNoteWrite = (
        notePath: string,
        absolutePath: string,
        content: string,
        created: boolean,
      ) => {
        stagedNoteContents.set(notePath, content);
        const fileIdx = fileWriteIndex.get(absolutePath);
        if (fileIdx !== undefined) {
          files[fileIdx] = { path: absolutePath, content };
        } else {
          fileWriteIndex.set(absolutePath, files.length);
          files.push({ path: absolutePath, content });
        }
        const noteIdx = writtenNoteIndex.get(notePath);
        if (noteIdx !== undefined) {
          const prev = writtenNotes[noteIdx];
          writtenNotes[noteIdx] = {
            path: notePath,
            content,
            created: prev.created || created,
          };
        } else {
          writtenNoteIndex.set(notePath, writtenNotes.length);
          writtenNotes.push({ path: notePath, content, created });
        }
      };
      const pdfSourcesToIndex: string[] = [];

      let importedSources = 0;
      let mergedSources = 0;
      let skippedDuplicates = 0;
      let attachmentsImported = 0;
      let failedAttachments = 0;
      let highlightsImported = 0;
      let notesImported = 0;

      // 1. Upsert nested collections
      const collectionIdByKey = new Map<string, string>();
      const remaining = [...(batch.collections ?? [])];
      const findOrCreateCollection = (
        name: string,
        parentId: string | null,
      ): string => {
        const cleanName = name.trim() || 'Untitled Collection';
        const existing = data.collections.find(
          (col) =>
            col.name.toLowerCase() === cleanName.toLowerCase() &&
            (col.parentId ?? null) === parentId,
        );
        if (existing) return existing.id;
        const created: Collection = {
          id: randomUUID(),
          name: cleanName,
          ...(parentId ? { parentId } : {}),
          createdAt: now(),
        };
        data.collections.push(created);
        createdCollections.push(created);
        return created.id;
      };

      let progressed = true;
      while (remaining.length && progressed) {
        progressed = false;
        for (let i = remaining.length - 1; i >= 0; i--) {
          const entry = remaining[i];
          if (entry.parentKey && !collectionIdByKey.has(entry.parentKey))
            continue;
          collectionIdByKey.set(
            entry.key,
            findOrCreateCollection(
              entry.name,
              entry.parentKey
                ? (collectionIdByKey.get(entry.parentKey) ?? null)
                : null,
            ),
          );
          remaining.splice(i, 1);
          progressed = true;
        }
      }
      for (const entry of remaining) {
        collectionIdByKey.set(
          entry.key,
          findOrCreateCollection(entry.name, null),
        );
      }

      const validCollectionIds = new Set(data.collections.map((c) => c.id));
      const resolveCollectionIds = (
        keys?: string[],
        existingIds?: string[],
      ): string[] => {
        const ids: string[] = [];
        for (const key of keys ?? []) {
          const mapped = collectionIdByKey.get(key);
          if (mapped) ids.push(mapped);
        }
        for (const id of existingIds ?? []) {
          if (!validCollectionIds.has(id))
            throw new Error('Target collection not found.');
          ids.push(id);
        }
        return sortedUniqueIds(ids);
      };

      const attachStagedFile = async (
        source: SourceItem,
        stagedAtt: StagedAttachment,
      ) => {
        const ext = attachmentExtensionForKind(stagedAtt.kind);
        const stem = safeFilenameStem(source.citekey, source.id.slice(0, 8));
        const attDest = await availableCaseInsensitiveCopyPath(
          target.path,
          `sources/${stem}${ext}`,
          'sources',
          usedPathsLower,
          source.id.slice(0, 8),
        );
        source.attachment = {
          kind: stagedAtt.kind,
          path: attDest.path,
          sha256: stagedAtt.sha256,
        };
        files.push({ path: attDest.absolute, staged: stagedAtt.path });
        attachmentsImported++;
        if (stagedAtt.kind === 'pdf') pdfSourcesToIndex.push(source.id);
      };

      const syncLinkedNote = async (
        source: SourceItem,
        newHighlights: SourceHighlight[],
        fallbackQuotes: FallbackQuote[],
        childNotes: NonNullable<BulkImportSourceInput['childNoteSections']>,
      ): Promise<boolean> => {
        const existingNotePath = source.notePath;
        const currentNote = existingNotePath
          ? ((stagedNoteContents.has(existingNotePath)
              ? stagedNoteContents.get(existingNotePath)
              : await readIfPresent(
                  await projectPath(target.path, existingNotePath, 'notes'),
                )) ?? '')
          : '';
        const updatedNote = appendSectionsToLinkedNote(
          currentNote,
          source,
          newHighlights,
          fallbackQuotes,
          childNotes,
          insertionOrder,
        );
        if (updatedNote === undefined || updatedNote === currentNote)
          return false;
        const created = !existingNotePath;
        const noteDest = existingNotePath
          ? {
              path: existingNotePath,
              absolute: await projectPath(
                target.path,
                existingNotePath,
                'notes',
              ),
            }
          : await availableCaseInsensitiveCopyPath(
              target.path,
              `notes/${safeFilenameStem(source.citekey, source.id.slice(0, 8))}.md`,
              'notes',
              usedPathsLower,
              source.id.slice(0, 8),
            );
        source.notePath = noteDest.path;
        recordNoteWrite(noteDest.path, noteDest.absolute, updatedNote, created);
        if (created) notesImported++;
        return true;
      };

      // 2. Apply prepared sources
      let anySourceChanged = false;
      for (const prepared of preparedSources) {
        checkCancelled();
        const { item, fields, preparedSourceId } = prepared;
        const { title } = fields;
        const { stagedAtt, resolvedHighlights } = prepared;
        if (prepared.failedAttachment) failedAttachments++;

        const mappedCollections = resolveCollectionIds(
          item.collectionKeys,
          item.existingCollectionIds,
        );
        const candidateFields = { ...fields, collectionIds: mappedCollections };

        let existingMatch =
          policy !== 'keep-both'
            ? ((item.originKey ? origins.get(item.originKey) : undefined) ??
              findUnambiguousDuplicate(
                candidateFields,
                stagedAtt?.sha256,
                dupIndex,
              ))
            : undefined;

        if (existingMatch && policy === 'skip') {
          if (
            item.originKey &&
            !existingMatch.importOrigins?.includes(item.originKey)
          ) {
            const source = draft.update(existingMatch);
            source.importOrigins = sortedUniqueIds([
              ...(source.importOrigins ?? []),
              item.originKey,
            ]);
            origins.set(item.originKey, source);
            anySourceChanged = true;
          }
          skippedDuplicates++;
          continue;
        }

        const fallbackQuotes: FallbackQuote[] = [
          ...(item.fallbackNoteQuotes ?? []),
          ...(!resolvedHighlights && item.primaryAnnotationFallbacks
            ? item.primaryAnnotationFallbacks
            : []),
        ];

        if (existingMatch && policy === 'merge') {
          existingMatch = draft.update(existingMatch);
          let changed = false;
          const beforeJson = canonicalJson(existingMatch);
          mergeMissingMetadata(existingMatch, candidateFields);
          if (
            item.originKey &&
            !existingMatch.importOrigins?.includes(item.originKey)
          ) {
            existingMatch.importOrigins = sortedUniqueIds([
              ...(existingMatch.importOrigins ?? []),
              item.originKey,
            ]);
            origins.set(item.originKey, existingMatch);
            changed = true;
          }
          for (const tag of candidateFields.tags ?? []) {
            if (!existingMatch.tags.includes(tag)) {
              existingMatch.tags.push(tag);
              changed = true;
            }
          }
          for (const colId of mappedCollections) {
            if (!existingMatch.collectionIds.includes(colId)) {
              existingMatch.collectionIds.push(colId);
              changed = true;
            }
          }
          existingMatch.collectionIds = sortedUniqueIds(
            existingMatch.collectionIds,
          );

          if (!existingMatch.attachment && stagedAtt) {
            await attachStagedFile(existingMatch, stagedAtt);
            pushToIndex(dupIndex.bySha256, stagedAtt.sha256, existingMatch);
            changed = true;
          }

          const newHighlights: SourceHighlight[] = [];
          const attachmentMatches = Boolean(
            stagedAtt && existingMatch.attachment?.sha256 === stagedAtt.sha256,
          );
          if (resolvedHighlights) {
            fallbackQuotes.push(...resolvedHighlights.fallbackNoteQuotes);
            if (attachmentMatches) {
              const existingKeys = new Set(
                existingMatch.highlights.map(highlightOverlapKey),
              );
              for (const hl of resolvedHighlights.highlights) {
                const remapped: SourceHighlight = {
                  ...hl,
                  sourceId: existingMatch.id,
                };
                const key = highlightOverlapKey(remapped);
                if (existingKeys.has(key)) continue;
                validateHighlight(remapped, existingMatch);
                existingMatch.highlights.push(remapped);
                existingKeys.add(key);
                newHighlights.push(remapped);
                highlightsImported++;
                changed = true;
              }
            } else {
              for (const hl of resolvedHighlights.highlights) {
                if (hl.text.trim() || hl.annotation?.trim()) {
                  fallbackQuotes.push({
                    text: hl.text.trim() || undefined,
                    comment: hl.annotation?.trim() || undefined,
                    page: hl.anchor.kind === 'pdf' ? hl.anchor.page : undefined,
                  });
                }
              }
            }
          }

          if (
            await syncLinkedNote(
              existingMatch,
              newHighlights,
              fallbackQuotes,
              item.childNoteSections ?? [],
            )
          ) {
            changed = true;
          }

          if (changed || canonicalJson(existingMatch) !== beforeJson) {
            existingMatch.updatedAt = now();
            validateSource(data, existingMatch);
            indexSourceForDuplicates(dupIndex, existingMatch);
            anySourceChanged = true;
            mergedSources++;
          } else {
            skippedDuplicates++;
          }
          continue;
        }

        // Insert new source
        const timestamp = item.createdAt ?? now();
        const source: SourceItem = {
          ...sourceFields(candidateFields),
          id: preparedSourceId,
          citekey: '',
          type: candidateFields.type ?? 'misc',
          title,
          authors: candidateFields.authors ?? [],
          tags: candidateFields.tags ?? [],
          collectionIds: mappedCollections,
          highlights: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        source.citekey = preferredAvailableCitekey(
          item.citekey ?? item.fields.citekey,
          source,
          usedCitekeys,
        );

        if (stagedAtt) await attachStagedFile(source, stagedAtt);

        if (resolvedHighlights && source.attachment) {
          fallbackQuotes.push(...resolvedHighlights.fallbackNoteQuotes);
          for (const hl of resolvedHighlights.highlights) {
            validateHighlight(hl, source);
            source.highlights.push(hl);
            highlightsImported++;
          }
        }

        await syncLinkedNote(
          source,
          source.highlights,
          fallbackQuotes,
          item.childNoteSections ?? [],
        );

        validateSource(data, source);
        if (item.originKey) {
          source.importOrigins = [item.originKey];
          if (!origins.has(item.originKey)) origins.set(item.originKey, source);
        }
        draft.insert(source);
        indexSourceForDuplicates(dupIndex, source);
        anySourceChanged = true;
        importedSources++;
      }

      const existingStandaloneMarkers = new Set<string>();
      if (
        policy !== 'keep-both' &&
        (batch.standaloneNotes?.some((n) => Boolean(n.stableKey)) ?? false)
      ) {
        for (const notePath of await listFiles(target.path)) {
          const text = await readIfPresent(
            await projectPath(target.path, notePath, 'notes'),
          ).catch(() => undefined);
          if (!text) continue;
          for (const match of text.matchAll(
            /<!-- ziegel:import:([^\s>]+) -->/g,
          )) {
            existingStandaloneMarkers.add(match[1]);
          }
        }
      }

      // 3. Write standalone notes (skipping already-imported stableKey notes unless keep-both)
      for (const note of batch.standaloneNotes ?? []) {
        checkCancelled();
        options?.onProgress?.({
          current: ++completedSteps,
          total: totalSteps,
          label: note.title,
        });
        const body = note.markdown.trim();
        if (!body) continue;

        const cleanKey = note.stableKey?.replace(/[^\w:.-]/g, '_');
        if (
          policy !== 'keep-both' &&
          cleanKey &&
          existingStandaloneMarkers.has(cleanKey)
        ) {
          continue;
        }

        const cleanTitle = note.title.trim() || 'Note';
        const marker = note.stableKey
          ? `${stableNoteMarker(note.stableKey)}\n`
          : '';
        const content = /^#\s+/.test(body)
          ? `${body}\n${marker ? `\n${marker}` : ''}`
          : `# ${cleanTitle}\n\n${marker}${body}\n`;
        const slug = safeFilenameStem(
          slugifyProjectName(cleanTitle),
          randomUUID().slice(0, 8),
        );
        const noteDest = await availableCaseInsensitiveCopyPath(
          target.path,
          `notes/${slug}.md`,
          'notes',
          usedPathsLower,
          randomUUID().slice(0, 8),
        );
        if (cleanKey) existingStandaloneMarkers.add(cleanKey);
        recordNoteWrite(noteDest.path, noteDest.absolute, content, true);
        notesImported++;
      }

      // 4. Final cancellation check right at the commit boundary
      checkCancelled();

      if (
        createdCollections.length > 0 ||
        anySourceChanged ||
        writtenNotes.length > 0
      ) {
        await context.commit(target, draft, files, [
          { type: 'project:bulkImported', notes: writtenNotes },
        ]);
        if (isActiveTarget) {
          for (const note of writtenNotes) {
            context.notifyNote(target, note.path, note.content);
          }
          for (const sourceId of pdfSourcesToIndex) {
            context.notifyPdf(target.data.meta.id, sourceId);
          }
        }
      }

      const publishedPath = await context.publishStagedProject(
        projectId,
        target,
        data,
      );
      return {
        projectId: data.meta.id,
        projectName: data.meta.name,
        projectPath: publishedPath,
        collectionsCreated: createdCollections.length,
        importedSources,
        mergedSources,
        skippedDuplicates,
        attachmentsImported,
        failedAttachments,
        highlightsImported,
        notesImported,
      };
    });
  } finally {
    await staging.dispose();
  }
}
