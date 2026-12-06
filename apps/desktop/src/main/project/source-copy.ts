import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { posix } from 'node:path';
import {
  attachmentExtensionForKind,
  buildSourceLink,
  detectDuplicateOrPreprint,
  formatHighlightEmbed,
  parseZiegelUrl,
  removeHighlightFromMarkdown,
  type SourceItem,
  scanHighlightEmbeds,
  syncSourceNoteMetadata,
} from '@ziegel/shared';
import type {
  CopySourcesFromProjectInput,
  CopySourcesFromProjectResult,
  SkippedCopySource,
} from '../../shared/ipc';
import { noteIdentityHeader } from '../../shared/note-links';
import { copySourceEmbeddingShard } from '../embedding-cache';
import {
  type FileChange,
  fileInfo,
  isMissing,
  projectPath,
} from '../project-files';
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
  kind: 'sources' | 'notes' | 'assets',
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
    const absolute = await projectPath(root, candidate, kind);
    if (used.has(absolute) || (await fileInfo(absolute))) continue;
    used.add(absolute);
    return { path: candidate, absolute };
  }
}

async function copyNoteAssets(
  content: string,
  fromRoot: string,
  fromNote: string,
  toRoot: string,
  toNote: string,
  files: FileChange[],
  usedPaths: Set<string>,
  copiedAssetPaths?: string[],
) {
  const images =
    /(!?\[[^\]\r\n]*\]\(\s*)(?:<([^<>\r\n]+)>|([^\s<>()]+))(?=\s|\))|(<img\b[^>]*?\s+src\s*=\s*)(["'])([^"']+)\5/gi;
  const replacements = new Map<string, string>();
  const assets = new Map<string, string>();
  for (const match of content.matchAll(images)) {
    const target = match[2] ?? match[3] ?? match[6];
    if (replacements.has(target) || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(target))
      continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      continue;
    }
    const path = decoded.startsWith('notes/assets/')
      ? posix.normalize(decoded)
      : posix.join(posix.dirname(fromNote), decoded);
    if (!/^notes\/assets\/[^/]+\.png$/i.test(path)) continue;
    let copied = assets.get(path);
    if (!copied) {
      const absolute = await projectPath(fromRoot, path, 'assets');
      const bytes = await readFile(absolute).catch((error) => {
        if (!isMissing(error)) throw error;
      });
      if (!bytes) continue;
      const destination = await availableCopyPath(
        toRoot,
        path,
        'assets',
        usedPaths,
        randomUUID().slice(0, 8),
      );
      files.push({ path: destination.absolute, content: bytes });
      copied = destination.path;
      assets.set(path, copied);
      copiedAssetPaths?.push(copied);
    }
    replacements.set(
      target,
      posix
        .relative(posix.dirname(toNote), copied)
        .split('/')
        .map((part) =>
          encodeURIComponent(part).replace(
            /[()']/g,
            (char) => `%${char.charCodeAt(0).toString(16)}`,
          ),
        )
        .join('/'),
    );
  }
  return content.replace(
    images,
    (image, markdown, angleHref, href, html, quote, src) => {
      const replacement = replacements.get(angleHref ?? href ?? src);
      if (!replacement) return image;
      return markdown
        ? `${markdown}${angleHref ? `<${replacement}>` : replacement}`
        : `${html}${quote}${replacement}${quote}`;
    },
  );
}

export function copySourcesFromProject(
  commands: ProjectCommands,
  options: {
    resolve(id: string): Promise<OpenProject>;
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
    const includeNote = input.includeNote ?? true;
    const forceDuplicate = input.forceDuplicate ?? false;
    const draft = new ProjectDraft(destination);
    const { data } = draft;
    if (targetCollectionId !== undefined)
      findById(data.collections, targetCollectionId, 'Collection');
    const files: FileChange[] = [];
    const stagedPaths: string[] = [];
    const copiedNotes: Array<{
      path: string;
      content: string;
      assetPaths: string[];
    }> = [];
    const copiedPdfSourceIdsWithoutCache: string[] = [];
    const copied: SourceItem[] = [];
    const skipped: SkippedCopySource[] = [];
    const usedPaths = new Set<string>();
    for (const existing of data.sources) {
      if (existing.attachment?.path) {
        usedPaths.add(
          await projectPath(
            destination.path,
            existing.attachment.path,
            'sources',
          ),
        );
      }
      if (existing.notePath) {
        usedPaths.add(
          await projectPath(destination.path, existing.notePath, 'notes'),
        );
      }
    }
    const sourceByHash = new Map<string, SourceItem>();
    for (const existing of data.sources) {
      if (
        existing.attachment?.sha256 &&
        !sourceByHash.has(existing.attachment.sha256)
      ) {
        sourceByHash.set(existing.attachment.sha256, existing);
      }
    }
    const updatedPdfHashes = new Set<string>();

    try {
      for (const sourceId of new Set(input.sourceIds)) {
        const original = findById(fromProject.data.sources, sourceId, 'Source');
        const originalAttachment = original.attachment;
        const originalFilePath =
          originalAttachment &&
          (await projectPath(
            fromProject.path,
            originalAttachment.path,
            'sources',
          ));
        const attachmentFile =
          originalFilePath && (await fileInfo(originalFilePath))
            ? originalFilePath
            : undefined;
        const originalHash = originalAttachment?.sha256;
        if (!forceDuplicate) {
          const exact = originalHash
            ? sourceByHash.get(originalHash)
            : undefined;
          const match = exact
            ? {
                reason: 'Identical attachment content',
                existingSourceId: exact.id,
              }
            : detectDuplicateOrPreprint(original, data.sources);
          if (match) {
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
          highlights: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        source.citekey = availableCitekey(source, data.sources);
        if (attachmentFile && originalAttachment) {
          const ext = attachmentExtensionForKind(originalAttachment.kind);
          const target = await availableCopyPath(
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
          source.attachment = {
            ...originalAttachment,
            path: target.path,
            sha256: staged.sha256,
          };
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

        await copySourceEmbeddingShard(
          fromProject.path,
          destination.path,
          original.id,
          source.attachment?.kind === 'pdf'
            ? source.attachment.sha256
            : undefined,
          source.id,
        ).catch(() => false);
        const highlightIds = new Map<string, string>();
        if (includeHighlights) {
          const remappedSnapshotHash =
            originalAttachment?.kind === 'snapshot' &&
            originalHash &&
            source.attachment?.kind === 'snapshot' &&
            source.attachment.sha256 !== originalHash
              ? source.attachment.sha256
              : undefined;
          source.highlights = original.highlights.map((highlight) => {
            const id = randomUUID();
            highlightIds.set(highlight.id, id);
            return {
              ...structuredClone(highlight),
              id,
              sourceId: source.id,
              ...(remappedSnapshotHash &&
              highlight.attachmentSha256 === originalHash
                ? { attachmentSha256: remappedSnapshotHash }
                : {}),
            };
          });
        }

        if (includeNote && original.notePath) {
          const originalNote = await readIfPresent(
            await projectPath(fromProject.path, original.notePath, 'notes'),
          );
          if (originalNote !== undefined) {
            const target = await availableCopyPath(
              destination.path,
              `notes/${source.citekey}.md`,
              'notes',
              usedPaths,
              source.id.slice(0, 8),
            );
            let content = syncSourceNoteMetadata(
              originalNote.slice(noteIdentityHeader(originalNote).length),
              original,
              source,
            );
            const originalIds = new Set(
              original.highlights.map(({ id }) => id),
            );
            for (const embed of scanHighlightEmbeds(content).reverse()) {
              if (!originalIds.has(embed.id)) continue;
              const replacement = highlightIds.get(embed.id);
              content = replacement
                ? content.slice(0, embed.start) +
                  formatHighlightEmbed(replacement) +
                  content.slice(embed.end)
                : removeHighlightFromMarkdown(content, embed.id);
            }
            content = content.replace(
              /ziegel:\/\/source\/[^\s<>"')]+/gi,
              (link) => {
                const parsed = parseZiegelUrl(link);
                if (parsed?.sourceId !== original.id) return link;
                return buildSourceLink(source.id, {
                  projectId: parsed.projectId
                    ? destination.data.meta.id
                    : undefined,
                  page: parsed.page,
                  highlightId: parsed.highlightId
                    ? highlightIds.get(parsed.highlightId)
                    : undefined,
                });
              },
            );
            const assetPaths: string[] = [];
            content = await copyNoteAssets(
              content,
              fromProject.path,
              original.notePath,
              destination.path,
              target.path,
              files,
              usedPaths,
              assetPaths,
            );
            source.notePath = target.path;
            files.push({ path: target.absolute, content });
            copiedNotes.push({ path: target.path, content, assetPaths });
          }
        }

        draft.insert(source);
        if (
          source.attachment?.sha256 &&
          !sourceByHash.has(source.attachment.sha256)
        ) {
          sourceByHash.set(source.attachment.sha256, source);
        }
        copied.push(structuredClone(source));
      }
      if (copied.length) {
        const copiedNoteMap = new Map(
          copiedNotes.map((note) => [note.path, note]),
        );
        await commands.commit(destination, draft, files, {
          updatedPdfHashes,
          mutations: copied.map((source) => {
            const note = source.notePath
              ? copiedNoteMap.get(source.notePath)
              : undefined;
            return {
              type: 'source:upserted',
              source: structuredClone(source),
              attachmentChanged: Boolean(source.attachment),
              ...(note
                ? {
                    noteUpdated: {
                      path: note.path,
                      content: note.content,
                      created: true,
                      ...(note.assetPaths.length
                        ? { assetPaths: [...note.assetPaths] }
                        : {}),
                    },
                  }
                : {}),
            };
          }),
        });
        for (const note of copiedNotes)
          commands.notifyNote(destination, note.path, note.content);
        for (const sourceId of copiedPdfSourceIdsWithoutCache)
          options.pdfAttached(destination.data.meta.id, sourceId);
      }
      return { copied, skipped };
    } finally {
      await Promise.allSettled(
        stagedPaths.map((path) => rm(path, { force: true })),
      );
    }
  });
}
