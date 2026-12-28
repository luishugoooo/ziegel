import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { rewriteAnnotation } from '@ziegel/editor/markdown/syntax';
import {
  attachmentExtensionForKind,
  DuplicateMatcher,
  type SourceAttachment,
  type SourceItem,
  setSourceAttachments,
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
  type WorkspaceCommands,
  WorkspaceDraft,
} from './workspace-store';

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
    if (input.fromWorkspaceId === destination.data.meta.id)
      throw new Error('Choose a different source workspace.');
    const fromWorkspace = await options.resolve(input.fromWorkspaceId);
    const { targetCollectionId } = input;
    const includeHighlights = input.includeHighlights ?? true;
    const forceDuplicate = input.forceDuplicate ?? false;
    const draft = new WorkspaceDraft(destination);
    const { data } = draft;
    if (targetCollectionId !== undefined)
      findById(data.collections, targetCollectionId, 'Collection');
    const files: FileChange[] = [];
    const stagedPaths: string[] = [];
    const copiedPdfSourceIdsWithoutCache: string[] = [];
    const copied: SourceItem[] = [];
    const keys = new Map<string, string>();
    const skipped: SkippedCopySource[] = [];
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
    for (const existing of data.sources) {
      for (const file of sourceAttachments(existing)) {
        usedPaths.add(
          (
            await workspacePath(destination.path, file.path, 'sources')
          ).toLowerCase(),
        );
      }
    }
    const sourceByHash = new Map<string, SourceItem>();
    for (const existing of data.sources) {
      for (const file of sourceAttachments(existing))
        if (!sourceByHash.has(file.sha256))
          sourceByHash.set(file.sha256, existing);
    }
    const duplicates = forceDuplicate
      ? undefined
      : new DuplicateMatcher(data.sources);
    const updatedPdfHashes = new Set<string>();

    try {
      for (const sourceId of new Set(input.sourceIds)) {
        const original = findById(
          fromWorkspace.data.sources,
          sourceId,
          'Source',
        );
        if (duplicates) {
          const exact = sourceAttachments(original)
            .map((file) => sourceByHash.get(file.sha256))
            .find(Boolean);
          const match = exact
            ? {
                reason: 'Identical attachment content',
                confidence: 'exact' as const,
                existingSourceId: exact.id,
              }
            : duplicates.match(original);
          if (match) {
            if (match.confidence === 'exact') {
              keys.set(
                original.citekey,
                findById(data.sources, match.existingSourceId, 'Source')
                  .citekey,
              );
            }
            skipped.push({
              sourceId,
              title: original.title,
              reason: match.reason,
              existingSourceId: match.existingSourceId,
            });
            continue;
          }
        }

        const timestamp = now();
        const source: SourceItem = {
          ...structuredClone(sourceFields(original)),
          id: randomUUID(),
          citekey: '',
          title: original.title,
          type: original.type,
          authors: structuredClone(original.authors),
          tags: [...original.tags],
          collectionIds:
            targetCollectionId === undefined ? [] : [targetCollectionId],
          attachments: [],
          highlights: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        source.citekey = availableCitekey(source, data.sources);
        const remappedHashes = new Map<string, string>();
        const copiedAttachments: SourceAttachment[] = [];
        for (const originalAttachment of sourceAttachments(original)) {
          const originalHash = originalAttachment.sha256;
          const attachmentFile = await workspacePath(
            fromWorkspace.path,
            originalAttachment.path,
            'sources',
          );
          if (!(await fileInfo(attachmentFile))) {
            await options.ensureAvailable?.(
              fromWorkspace.path,
              originalAttachment.path,
            );
          }
          if (!(await fileInfo(attachmentFile))) {
            throw new Error(
              `Source attachment is not downloaded locally: ${originalAttachment.path}. Open the source workspace to download it before copying.`,
            );
          }
          const ext = attachmentExtensionForKind(originalAttachment.kind);
          const target = await availableCaseInsensitiveCopyPath(
            destination.path,
            `sources/${source.citekey}${ext}`,
            'sources',
            usedPaths,
            source.id,
          );
          const staged = await stageAttachment(
            target.absolute,
            originalAttachment.kind,
            {
              localFilePath: attachmentFile,
              ...(originalAttachment.kind === 'snapshot'
                ? { preserveSnapshotMetadata: true }
                : { title: source.title, sourceUrl: source.url }),
            },
          );
          stagedPaths.push(staged.path);
          if (
            originalAttachment.kind !== 'snapshot' &&
            originalHash &&
            staged.sha256 !== originalHash
          )
            throw new Error('The source attachment changed during copying.');
          copiedAttachments.push({
            ...originalAttachment,
            path: target.path,
            sha256: staged.sha256,
          });
          remappedHashes.set(originalHash, staged.sha256);
          files.push({ path: target.absolute, staged: staged.path });
          if (originalAttachment.kind === 'pdf') {
            const relative = `.ziegel/cache/${staged.sha256}.json`;
            const cached = await readIfPresent(
              await workspacePath(fromWorkspace.path, relative, 'cache'),
            ).catch((error) => {
              if (
                (error as NodeJS.ErrnoException).code !== 'EACCES' &&
                (error as NodeJS.ErrnoException).code !== 'EPERM'
              )
                throw error;
              return undefined;
            });
            if (cached === undefined) {
              copiedPdfSourceIdsWithoutCache.push(source.id);
            } else {
              const cache = await workspacePath(
                destination.path,
                relative,
                'cache',
              );
              const ignore = await workspacePath(
                destination.path,
                '.ziegel/cache/.gitignore',
              );
              if (!usedPaths.has(ignore) && !(await fileInfo(ignore))) {
                usedPaths.add(ignore);
                files.push({ path: ignore, content: '*\n' });
              }
              if (!usedPaths.has(cache)) {
                usedPaths.add(cache);
                files.push({ path: cache, content: cached });
                updatedPdfHashes.add(staged.sha256);
              }
            }
          }
        }
        setSourceAttachments(source, copiedAttachments);

        if (includeHighlights) {
          source.highlights = original.highlights.map((highlight) => {
            const id = randomUUID();
            return {
              ...structuredClone(highlight),
              id,
              sourceId: source.id,
              attachmentSha256:
                remappedHashes.get(highlight.attachmentSha256) ??
                highlight.attachmentSha256,
            };
          });
        }

        draft.insert(source);
        duplicates?.add(source);
        for (const file of sourceAttachments(source))
          if (!sourceByHash.has(file.sha256))
            sourceByHash.set(file.sha256, source);
        keys.set(original.citekey, source.citekey);
        copied.push(source);
      }
      if (copied.length) {
        // Resolve forward references only after all destination keys have been allocated.
        const sources = new Map(
          fromWorkspace.data.sources.map((source) => [source.citekey, source]),
        );
        const destinationKeys = new Set(
          data.sources.map((source) => source.citekey),
        );
        for (const source of copied) {
          for (const highlight of source.highlights) {
            if (highlight.annotation)
              highlight.annotation = rewriteAnnotation(
                highlight.annotation,
                sources,
                { kind: 'copy', keys, destinationKeys },
              );
          }
        }
        await commands.commit(destination, draft, files, {
          updatedPdfHashes,
          mutations: copied.map((source) => ({
            type: 'source:upserted',
            source,
            attachmentChanged: source.attachments.length > 0,
          })),
        });
        for (const sourceId of copiedPdfSourceIdsWithoutCache)
          options.pdfAttached(destination.data.meta.id, sourceId);
      }
      return { copied: structuredClone(copied), skipped };
    } finally {
      await Promise.allSettled(
        stagedPaths.map((path) => rm(path, { force: true })),
      );
    }
  });
}
