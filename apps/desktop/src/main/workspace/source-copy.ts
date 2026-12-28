import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { rewriteAnnotation } from '@ziegel/editor/markdown/syntax';
import {
  appendAttachment,
  attachmentExtensionForKind,
  DuplicateMatcher,
  isValidCitekey,
  type SourceAttachment,
  type SourceHighlight,
  type SourceItem,
  setSourceAttachments,
  sourceAttachment,
  sourceAttachments,
} from '@ziegel/shared';
import type {
  CopySourcesFromWorkspaceInput,
  CopySourcesFromWorkspaceResult,
  SkippedCopySource,
} from '../../shared/ipc';
import { type FileChange, fileInfo, workspacePath } from '../workspace-files';
import { stageAttachment } from './attachment-store';
import { availableCitekey, sourceFields } from './source-service';
import {
  availableCaseInsensitiveCopyPath,
  findById,
  now,
  type OpenWorkspace,
  readIfPresent,
  safeFilenameStem,
  sortedUniqueIds,
  type WorkspaceCommands,
  WorkspaceDraft,
} from './workspace-store';

export type SourceHighlightCopyMode =
  'none' | 'all' | { onlyIds: ReadonlySet<string> };

export interface EnsureSourceOptions {
  collectionIds?: string[];
  highlightMode: SourceHighlightCopyMode;
  forceDuplicate?: boolean;
  skipDuplicateHighlights?: boolean;
  /** Map citekey for any matched duplicate (used when rewriting notes/Typst). */
  mapNonExactDuplicateCitekey?: boolean;
  /** Add requested collectionIds to an existing duplicate source in destination. */
  addCollectionsToDuplicates?: boolean;
  /** Keep original citekey when valid and unused in destination (default: false -> regenerate with availableCitekey). */
  preserveOriginalCitekey?: boolean;
}

export function sourceCopyOriginKey(
  fromWorkspaceId: string,
  sourceId: string,
): string {
  return `ziegel:${fromWorkspaceId}:${sourceId}`;
}

function sameHighlightContent(
  existing: SourceHighlight,
  candidate: SourceHighlight,
  remappedSha256: string,
): boolean {
  return (
    existing.attachmentSha256 === remappedSha256 &&
    existing.text === candidate.text &&
    existing.color === candidate.color &&
    existing.section === candidate.section &&
    (existing.annotation ?? '') === (candidate.annotation ?? '') &&
    isDeepStrictEqual(existing.anchor, candidate.anchor)
  );
}

export class SourceCopySession {
  readonly files: FileChange[] = [];
  readonly stagedPaths: string[] = [];
  readonly copiedPdfSourceIdsWithoutCache: string[] = [];
  readonly updatedPdfHashes = new Set<string>();
  readonly copied: SourceItem[] = [];
  readonly skipped: SkippedCopySource[] = [];
  readonly keys = new Map<string, string>();
  readonly sourceIdMap = new Map<string, SourceItem>();
  readonly highlightIdMap = new Map<string, string>();
  readonly attachmentChangedSourceIds = new Set<string>();
  copiedHighlightsCount = 0;

  private readonly usedPaths: Set<string>;
  private readonly usedCitekeys: Set<string>;
  private readonly sourceByHash = new Map<string, SourceItem>();
  private readonly sourceByOrigin = new Map<string, SourceItem>();
  private readonly duplicates: DuplicateMatcher;
  private readonly newlyCopiedHighlights: SourceHighlight[] = [];

  private constructor(
    private readonly origin: OpenWorkspace,
    private readonly destination: OpenWorkspace,
    readonly draft: WorkspaceDraft,
    private readonly ensureAvailable?: (
      workspacePath: string,
      attachmentPath: string,
    ) => Promise<string | undefined>,
    usedPaths: Set<string> = new Set(),
  ) {
    this.usedPaths = usedPaths;
    this.usedCitekeys = new Set(
      draft.data.sources.map((source) => source.citekey),
    );
    for (const existing of draft.data.sources) {
      for (const file of sourceAttachments(existing)) {
        if (!this.sourceByHash.has(file.sha256)) {
          this.sourceByHash.set(file.sha256, existing);
        }
      }
      for (const originKey of existing.importOrigins ?? []) {
        if (!this.sourceByOrigin.has(originKey)) {
          this.sourceByOrigin.set(originKey, existing);
        }
      }
    }
    this.duplicates = new DuplicateMatcher(draft.data.sources);
  }

  static async create(
    origin: OpenWorkspace,
    destination: OpenWorkspace,
    draft: WorkspaceDraft,
    ensureAvailable?: (
      workspacePath: string,
      attachmentPath: string,
    ) => Promise<string | undefined>,
    reservedPaths: readonly string[] = [],
  ): Promise<SourceCopySession> {
    const directory = await workspacePath(
      destination.path,
      'sources',
      undefined,
      { directory: true },
    );
    const usedPaths = new Set(
      ((await fileInfo(directory)) ? await readdir(directory) : []).map(
        (name) => join(directory, name).toLowerCase(),
      ),
    );
    for (const path of reservedPaths)
      usedPaths.add(join(destination.path, path).toLowerCase());
    for (const existing of draft.data.sources) {
      for (const file of sourceAttachments(existing)) {
        usedPaths.add(
          (
            await workspacePath(destination.path, file.path, 'sources')
          ).toLowerCase(),
        );
      }
    }
    return new SourceCopySession(
      origin,
      destination,
      draft,
      ensureAvailable,
      usedPaths,
    );
  }

  private async copyAttachmentToDestination(
    originalAttachment: SourceAttachment,
    destSource: Pick<SourceItem, 'id' | 'citekey' | 'title' | 'url'>,
  ): Promise<SourceAttachment> {
    const originalHash = originalAttachment.sha256;
    let attachmentFile = await workspacePath(
      this.origin.path,
      originalAttachment.path,
      'sources',
    );
    if (!(await fileInfo(attachmentFile))) {
      attachmentFile =
        (await this.ensureAvailable?.(
          this.origin.path,
          originalAttachment.path,
        )) || attachmentFile;
    }
    if (!(await fileInfo(attachmentFile))) {
      throw new Error(
        `Source attachment is not downloaded locally: ${originalAttachment.path}. Open the source workspace to download it before copying.`,
      );
    }
    const ext = attachmentExtensionForKind(originalAttachment.kind);
    const target = await availableCaseInsensitiveCopyPath(
      this.destination.path,
      `sources/${safeFilenameStem(destSource.citekey, destSource.id)}${ext}`,
      'sources',
      this.usedPaths,
      destSource.id,
    );
    const staged = await stageAttachment(
      target.absolute,
      originalAttachment.kind,
      {
        localFilePath: attachmentFile,
        ...(originalAttachment.kind === 'snapshot'
          ? { preserveSnapshotMetadata: true }
          : { title: destSource.title, sourceUrl: destSource.url }),
      },
    );
    this.stagedPaths.push(staged.path);
    if (
      originalAttachment.kind !== 'snapshot' &&
      originalHash &&
      staged.sha256 !== originalHash
    ) {
      throw new Error('The source attachment changed during copying.');
    }
    const copiedAttachment: SourceAttachment = {
      ...originalAttachment,
      path: target.path,
      sha256: staged.sha256,
    };
    this.files.push({ path: target.absolute, staged: staged.path });
    if (originalAttachment.kind === 'pdf') {
      const relative = `.ziegel/cache/${staged.sha256}.json`;
      const cached = await readIfPresent(
        await workspacePath(this.origin.path, relative, 'cache'),
      ).catch((error) => {
        if (
          (error as NodeJS.ErrnoException).code !== 'EACCES' &&
          (error as NodeJS.ErrnoException).code !== 'EPERM'
        ) {
          throw error;
        }
        return undefined;
      });
      if (cached === undefined) {
        this.copiedPdfSourceIdsWithoutCache.push(destSource.id);
      } else {
        const cache = await workspacePath(
          this.destination.path,
          relative,
          'cache',
        );
        const ignore = await workspacePath(
          this.destination.path,
          '.ziegel/cache/.gitignore',
        );
        if (!this.usedPaths.has(ignore) && !(await fileInfo(ignore))) {
          this.usedPaths.add(ignore);
          this.files.push({ path: ignore, content: '*\n' });
        }
        if (!this.usedPaths.has(cache)) {
          this.usedPaths.add(cache);
          this.files.push({ path: cache, content: cached });
          this.updatedPdfHashes.add(staged.sha256);
        }
      }
    }
    return copiedAttachment;
  }

  private selectHighlights(
    original: SourceItem,
    mode: SourceHighlightCopyMode,
  ): SourceHighlight[] {
    if (mode === 'none') return [];
    if (mode === 'all') return original.highlights;
    return original.highlights.filter((highlight) =>
      mode.onlyIds.has(highlight.id),
    );
  }

  private async ensureHighlightsOnDestination(
    original: SourceItem,
    destSource: SourceItem,
    mode: SourceHighlightCopyMode,
    remappedHashes = new Map<string, string>(),
  ): Promise<number> {
    const requested = this.selectHighlights(original, mode);
    if (!requested.length) return 0;

    let added = 0;
    let editable: SourceItem | undefined;
    const ensureEditable = () => {
      editable ??= this.draft.upserts.has(destSource.id)
        ? destSource
        : this.draft.update(destSource);
      return editable;
    };

    for (const highlight of requested) {
      if (this.highlightIdMap.has(highlight.id)) continue;
      let targetSha =
        remappedHashes.get(highlight.attachmentSha256) ??
        highlight.attachmentSha256;

      // Ensure the destination source owns the attachment anchored by this highlight.
      if (
        highlight.attachmentSha256 &&
        !sourceAttachment(editable ?? destSource, targetSha)
      ) {
        const originAtt = sourceAttachment(
          original,
          highlight.attachmentSha256,
        );
        if (originAtt) {
          const target = ensureEditable();
          const copiedAtt = await this.copyAttachmentToDestination(
            originAtt,
            target,
          );
          appendAttachment(target, copiedAtt);
          this.attachmentChangedSourceIds.add(target.id);
          if (!this.sourceByHash.has(copiedAtt.sha256)) {
            this.sourceByHash.set(copiedAtt.sha256, target);
          }
          targetSha = copiedAtt.sha256;
          remappedHashes.set(originAtt.sha256, copiedAtt.sha256);
        }
      }

      const current = editable ?? destSource;
      const existingMatch = current.highlights.find((existing) =>
        sameHighlightContent(existing, highlight, targetSha),
      );
      if (existingMatch) {
        this.highlightIdMap.set(highlight.id, existingMatch.id);
        continue;
      }

      const target = ensureEditable();
      const id = randomUUID();
      const copiedHighlight: SourceHighlight = {
        ...structuredClone(highlight),
        id,
        sourceId: target.id,
        attachmentSha256: targetSha,
      };
      target.highlights.push(copiedHighlight);
      target.updatedAt = now();
      this.highlightIdMap.set(highlight.id, id);
      this.newlyCopiedHighlights.push(copiedHighlight);
      this.copiedHighlightsCount++;
      added++;
    }
    return added;
  }

  async ensureSource(
    originSourceId: string,
    opts: EnsureSourceOptions,
  ): Promise<{ destSource: SourceItem; copied: boolean }> {
    const original = findById(
      this.origin.data.sources,
      originSourceId,
      'Source',
    );
    const originKey = sourceCopyOriginKey(
      this.origin.data.meta.id,
      originSourceId,
    );

    const alreadyMapped = this.sourceIdMap.get(originSourceId);
    if (alreadyMapped) {
      let current = alreadyMapped;
      if (opts.collectionIds?.length) {
        const missing = opts.collectionIds.filter(
          (id) => !current.collectionIds.includes(id),
        );
        if (missing.length) {
          current = this.draft.upserts.has(current.id)
            ? current
            : this.draft.update(current);
          current.collectionIds = sortedUniqueIds([
            ...current.collectionIds,
            ...missing,
          ]);
          current.updatedAt = now();
          this.sourceIdMap.set(originSourceId, current);
        }
      }
      await this.ensureHighlightsOnDestination(
        original,
        current,
        opts.highlightMode,
      );
      return { destSource: current, copied: false };
    }

    if (!opts.forceDuplicate) {
      const exactByHash = sourceAttachments(original)
        .map((file) => this.sourceByHash.get(file.sha256))
        .find(Boolean);
      const exactByOrigin = !exactByHash
        ? this.sourceByOrigin.get(originKey)
        : undefined;
      const match = exactByHash
        ? {
            reason: 'Identical attachment content',
            confidence: 'exact' as const,
            existingSourceId: exactByHash.id,
          }
        : exactByOrigin
          ? {
              reason: 'Already copied from this workspace',
              confidence: 'exact' as const,
              existingSourceId: exactByOrigin.id,
            }
          : this.duplicates.match(original);

      if (match) {
        let existing = findById(
          this.draft.data.sources,
          match.existingSourceId,
          'Source',
        );
        if (match.confidence === 'exact' || opts.mapNonExactDuplicateCitekey) {
          this.keys.set(original.citekey, existing.citekey);
        }
        if (opts.addCollectionsToDuplicates && opts.collectionIds?.length) {
          const missing = opts.collectionIds.filter(
            (id) => !existing.collectionIds.includes(id),
          );
          if (missing.length) {
            existing = this.draft.update(existing);
            existing.collectionIds = sortedUniqueIds([
              ...existing.collectionIds,
              ...missing,
            ]);
            existing.updatedAt = now();
          }
        }
        if (!opts.skipDuplicateHighlights) {
          await this.ensureHighlightsOnDestination(
            original,
            existing,
            opts.highlightMode,
          );
        }
        existing = this.draft.upserts.get(existing.id) ?? existing;
        this.sourceIdMap.set(originSourceId, existing);
        this.skipped.push({
          sourceId: originSourceId,
          title: original.title,
          reason: match.reason,
          existingSourceId: match.existingSourceId,
        });
        return { destSource: existing, copied: false };
      }
    }

    const timestamp = now();
    const importOrigins = sortedUniqueIds([
      ...(original.importOrigins ?? []),
      originKey,
    ]);
    const source: SourceItem = {
      ...structuredClone(sourceFields(original)),
      id: randomUUID(),
      citekey: '',
      title: original.title,
      type: original.type,
      authors: structuredClone(original.authors),
      tags: [...original.tags],
      collectionIds: sortedUniqueIds(opts.collectionIds ?? []),
      importOrigins,
      attachments: [],
      highlights: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    source.citekey =
      opts.preserveOriginalCitekey &&
      isValidCitekey(original.citekey) &&
      !this.usedCitekeys.has(original.citekey)
        ? original.citekey
        : availableCitekey(source, this.draft.data.sources);
    this.usedCitekeys.add(source.citekey);

    const remappedHashes = new Map<string, string>();
    const copiedAttachments: SourceAttachment[] = [];
    for (const originalAttachment of sourceAttachments(original)) {
      const copiedAtt = await this.copyAttachmentToDestination(
        originalAttachment,
        source,
      );
      copiedAttachments.push(copiedAtt);
      remappedHashes.set(originalAttachment.sha256, copiedAtt.sha256);
    }
    setSourceAttachments(source, copiedAttachments);
    if (copiedAttachments.length > 0) {
      this.attachmentChangedSourceIds.add(source.id);
    }

    this.draft.insert(source);
    await this.ensureHighlightsOnDestination(
      original,
      source,
      opts.highlightMode,
      remappedHashes,
    );

    this.duplicates.add(source);
    for (const file of sourceAttachments(source)) {
      if (!this.sourceByHash.has(file.sha256)) {
        this.sourceByHash.set(file.sha256, source);
      }
    }
    for (const key of source.importOrigins ?? []) {
      if (!this.sourceByOrigin.has(key)) {
        this.sourceByOrigin.set(key, source);
      }
    }
    this.keys.set(original.citekey, source.citekey);
    this.sourceIdMap.set(originSourceId, source);
    this.copied.push(source);
    return { destSource: source, copied: true };
  }

  rewriteCopiedAnnotations() {
    if (!this.newlyCopiedHighlights.length) return;
    const sources = new Map(
      this.origin.data.sources.map((source) => [source.citekey, source]),
    );
    const destinationKeys = new Set(
      this.draft.data.sources.map((source) => source.citekey),
    );
    for (const highlight of this.newlyCopiedHighlights) {
      if (highlight.annotation) {
        highlight.annotation = rewriteAnnotation(
          highlight.annotation,
          sources,
          { kind: 'copy', keys: this.keys, destinationKeys },
        );
      }
    }
  }

  sourceMutations() {
    return [...this.draft.upserts.values()].map((source) => ({
      type: 'source:upserted' as const,
      source,
      attachmentChanged: this.attachmentChangedSourceIds.has(source.id),
    }));
  }

  async cleanupStaged() {
    await Promise.allSettled(
      this.stagedPaths.map((path) => rm(path, { force: true })),
    );
  }
}

export function copySourcesFromWorkspace(
  commands: WorkspaceCommands,
  options: {
    resolve(id: string): Promise<OpenWorkspace>;
    ensureAvailable?(
      workspacePath: string,
      attachmentPath: string,
    ): Promise<void>;
    pdfAttached(workspaceId: string, sourceId: string): void;
  },
  input: CopySourcesFromWorkspaceInput,
): Promise<CopySourcesFromWorkspaceResult> {
  return commands.run(async () => {
    const destination = commands.active();
    commands.assertWritable(destination);
    if (input.fromWorkspaceId === destination.data.meta.id) {
      throw new Error('Choose a different source workspace.');
    }
    const fromWorkspace = await options.resolve(input.fromWorkspaceId);
    const { targetCollectionId } = input;
    const includeHighlights = input.includeHighlights ?? true;
    const forceDuplicate = input.forceDuplicate ?? false;
    const draft = new WorkspaceDraft(destination);
    if (targetCollectionId !== undefined) {
      findById(draft.data.collections, targetCollectionId, 'Collection');
    }

    const session = await SourceCopySession.create(
      fromWorkspace,
      destination,
      draft,
      async (path, file) => {
        await options.ensureAvailable?.(path, file);
        return undefined;
      },
    );
    try {
      for (const sourceId of new Set(input.sourceIds)) {
        await session.ensureSource(sourceId, {
          collectionIds:
            targetCollectionId === undefined ? [] : [targetCollectionId],
          highlightMode: includeHighlights ? 'all' : 'none',
          forceDuplicate,
          skipDuplicateHighlights: true,
        });
      }
      if (session.copied.length) {
        session.rewriteCopiedAnnotations();
        await commands.commit(destination, draft, session.files, {
          updatedPdfHashes: session.updatedPdfHashes,
          mutations: session.sourceMutations(),
        });
        for (const sourceId of session.copiedPdfSourceIdsWithoutCache) {
          options.pdfAttached(destination.data.meta.id, sourceId);
        }
      }
      return {
        copied: structuredClone(session.copied),
        skipped: session.skipped,
      };
    } finally {
      await session.cleanupStaged();
    }
  });
}
