import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { posix } from 'node:path';
import { rewriteAnnotation } from '@ziegel/editor/markdown/syntax';
import {
  attachmentExtensionForKind,
  detectDuplicateOrPreprint,
  type SourceAttachment,
  type SourceItem,
  setSourceAttachments,
  sourceAttachments,
} from '@ziegel/shared';
import type {
  CopySourcesFromProjectInput,
  CopySourcesFromProjectResult,
  SkippedCopySource,
} from '../../shared/ipc';
import { copySourceEmbeddingShard } from '../embedding-cache';
import { type FileChange, fileInfo, projectPath } from '../project-files';
import { stageAttachment } from './attachment-store';
import {
  findById,
  now,
  type OpenProject,
  type ProjectCommands,
  ProjectDraft,
  readIfPresent,
} from './project-store';
import { availableCitekey, sourceFields } from './source-service';

async function availableCopyPath(
  root: string,
  path: string,
  used: Set<string>,
  suffix: string,
) {
  const extension = posix.extname(path);
  const stem = path.slice(0, -extension.length);
  for (let attempt = 0; ; attempt++) {
    const candidate =
      attempt === 0
        ? path
        : `${stem}-${suffix}${attempt === 1 ? '' : `-${attempt}`}${extension}`;
    const absolute = await projectPath(root, candidate, 'sources');
    if (used.has(absolute) || (await fileInfo(absolute))) continue;
    used.add(absolute);
    return { path: candidate, absolute };
  }
}

export function copySourcesFromProject(
  commands: ProjectCommands,
  options: {
    resolve(id: string): Promise<OpenProject>;
    ensureAvailable?(
      projectPath: string,
      attachmentPath: string,
    ): Promise<void>;
    pdfAttached(projectId: string, sourceId: string): void;
  },
  input: CopySourcesFromProjectInput,
): Promise<CopySourcesFromProjectResult> {
  return commands.run(async () => {
    const destination = commands.active();
    commands.assertWritable(destination);
    if (input.fromProjectId === destination.data.meta.id)
      throw new Error('Choose a different source project.');
    const fromProject = await options.resolve(input.fromProjectId);
    const { targetCollectionId } = input;
    const includeHighlights = input.includeHighlights ?? true;
    const forceDuplicate = input.forceDuplicate ?? false;
    const draft = new ProjectDraft(destination);
    const { data } = draft;
    if (targetCollectionId !== undefined)
      findById(data.collections, targetCollectionId, 'Collection');
    const files: FileChange[] = [];
    const stagedPaths: string[] = [];
    const copiedPdfSourceIdsWithoutCache: string[] = [];
    const copied: SourceItem[] = [];
    const keys = new Map<string, string>();
    const skipped: SkippedCopySource[] = [];
    const usedPaths = new Set<string>();
    for (const existing of data.sources) {
      for (const file of sourceAttachments(existing)) {
        usedPaths.add(
          await projectPath(destination.path, file.path, 'sources'),
        );
      }
    }
    const sourceByHash = new Map<string, SourceItem>();
    for (const existing of data.sources) {
      for (const file of sourceAttachments(existing))
        if (!sourceByHash.has(file.sha256))
          sourceByHash.set(file.sha256, existing);
    }
    const updatedPdfHashes = new Set<string>();

    try {
      for (const sourceId of new Set(input.sourceIds)) {
        const original = findById(fromProject.data.sources, sourceId, 'Source');
        if (!forceDuplicate) {
          const exact = sourceAttachments(original)
            .map((file) => sourceByHash.get(file.sha256))
            .find(Boolean);
          const match = exact
            ? {
                reason: 'Identical attachment content',
                confidence: 'exact' as const,
                existingSourceId: exact.id,
              }
            : detectDuplicateOrPreprint(original, data.sources);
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
          const attachmentFile = await projectPath(
            fromProject.path,
            originalAttachment.path,
            'sources',
          );
          if (!(await fileInfo(attachmentFile))) {
            await options.ensureAvailable?.(
              fromProject.path,
              originalAttachment.path,
            );
          }
          if (!(await fileInfo(attachmentFile))) {
            throw new Error(
              `Source attachment is not downloaded locally: ${originalAttachment.path}. Open the source project to download it before copying.`,
            );
          }
          const ext = attachmentExtensionForKind(originalAttachment.kind);
          const target = await availableCopyPath(
            destination.path,
            `sources/${source.citekey}${ext}`,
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
              await projectPath(fromProject.path, relative, 'cache'),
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
              const cache = await projectPath(
                destination.path,
                relative,
                'cache',
              );
              const ignore = await projectPath(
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

        const primary = source.attachments[0];
        await copySourceEmbeddingShard(
          fromProject.path,
          destination.path,
          original.id,
          primary?.kind === 'pdf' ? primary.sha256 : undefined,
          source.id,
        ).catch(() => false);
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
        for (const file of sourceAttachments(source))
          if (!sourceByHash.has(file.sha256))
            sourceByHash.set(file.sha256, source);
        keys.set(original.citekey, source.citekey);
        copied.push(source);
      }
      if (copied.length) {
        // Resolve forward references only after all destination keys have been allocated.
        const sources = new Map(
          fromProject.data.sources.map((source) => [source.citekey, source]),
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
