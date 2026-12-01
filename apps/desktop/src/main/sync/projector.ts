import { COPYFILE_EXCL } from 'node:constants';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, rm, rmdir } from 'node:fs/promises';
import { posix } from 'node:path';
import { generateBibtex } from '@ziegel/shared';
import {
  attachmentKindForPath,
  foldedName,
  isLogicalName,
  isManifestPath,
  PROJECT_FILE_PATH,
  type ProjectionWarning,
  type ProjectProjection,
  REFERENCES_FILE_PATH,
} from '@ziegel/sync-core';
import type { SyncProjectionUpdate } from '../project-events';
import {
  assertNoSymlinksInTree,
  canonicalJson,
  commitFiles,
  computeFileSha256,
  type FileChange,
  fileInfo,
  projectPath,
  sibling,
  withRecoveredProjectFiles,
} from '../project-files';
import { isSyncSource } from './metadata';
import type {
  DiskSyncStorage,
  ProjectedFile,
  ProjectedHashes,
  ProjectionJournal,
} from './storage';

export const syncedRoots = ['notes', 'typst', 'sources', '.ziegel/sources'];
const tempName =
  /^\.ziegel-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?:\.tmp)?$/i;

export function isSyncPath(path: string) {
  return (
    isManifestPath(path) ||
    (path.startsWith('.ziegel/sources/') &&
      path.slice('.ziegel/sources/'.length).split('/').every(isLogicalName))
  );
}

export function syncPath(root: string, path: string, folder = false) {
  if (!(isSyncPath(path) || (folder && syncedRoots.includes(path))))
    throw new Error(`Invalid sync path: ${path}`);
  return projectPath(root, path, undefined, { directory: folder });
}

export function syncFileKind(path: string): 'text' | 'blob' | undefined {
  const ext = posix.extname(path).toLowerCase();
  if (path.startsWith('typst/')) return ext === '.typ' ? 'text' : 'blob';
  if (path.startsWith('notes/') && ext === '.md') return 'text';
  if (/^notes\/assets\/[^/]+$/.test(path) && ext === '.png') return 'blob';
  if (attachmentKindForPath(path)) return 'blob';
}

export function scanSyncPaths(root: string, cleanTemps = false) {
  return withRecoveredProjectFiles(root, () =>
    scanRecoveredSyncPaths(root, cleanTemps),
  );
}

async function scanRecoveredSyncPaths(root: string, cleanTemps: boolean) {
  const paths = new Map<string, 'folder' | 'file'>();
  async function walk(path: string) {
    const absolute = await syncPath(root, path, true).catch(() => undefined);
    if (!absolute || !(await fileInfo(absolute))) return;
    paths.set(path, 'folder');
    for (const entry of await readdir(absolute, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const child = `${path}/${entry.name}`;
      if (cleanTemps && entry.isFile() && tempName.test(entry.name)) {
        await rm(await projectPath(root, child), { force: true });
      } else if (isLogicalName(entry.name)) {
        if (entry.isDirectory()) await walk(child);
        else if (entry.isFile()) paths.set(child, 'file');
      }
    }
  }
  for (const path of syncedRoots) await walk(path);
  if (cleanTemps) {
    for (const parent of ['', '.ziegel']) {
      const absolute = parent
        ? await projectPath(root, '.ziegel', undefined, { directory: true })
        : root;
      for (const entry of await readdir(absolute, { withFileTypes: true })) {
        if (entry.isFile() && tempName.test(entry.name))
          await rm(
            await projectPath(
              root,
              parent ? `${parent}/${entry.name}` : entry.name,
            ),
            { force: true },
          );
      }
    }
  }
  return paths;
}

function sha256(content: string) {
  return createHash('sha256').update(content).digest('hex');
}

type Frontiers = NonNullable<ProjectedFile['frontiers']>;
type TextProjection = { content: string; frontiers: Frontiers };

export class ProjectProjector {
  constructor(
    private readonly storage: DiskSyncStorage,
    private readonly warn: (warning: ProjectionWarning) => void,
  ) {}

  async project(
    projection: ProjectProjection,
    metaFrontiers: Frontiers,
    readText: (docId: string) => Promise<TextProjection | undefined>,
    repair: boolean | ProjectionJournal = false,
    ingested: ReadonlySet<string> = new Set(),
  ): Promise<SyncProjectionUpdate> {
    const { root } = this.storage;
    const previous = await this.storage.loadProjectedHashes();
    const next: ProjectedHashes = { files: Object.create(null), folders: [] };
    const changes: FileChange[] = [];
    const journalFiles: NonNullable<ProjectionJournal['files']> = {};
    const updatedNotes: NonNullable<SyncProjectionUpdate['updatedNotes']> = [];
    const updatedPdfHashes = new Set<string>();
    const staged: Array<{
      temporary: string;
      validate: () => Promise<string>;
    }> = [];
    const data = structuredClone(projection.project);
    data.sources = [];
    let typstChanged = false;
    const repairAll =
      repair === true || (typeof repair === 'object' && repair.all === true);
    const repairMap =
      typeof repair === 'object' && !repair.all ? repair.files : undefined;

    for (const warning of projection.warnings) this.warn(warning);
    const quarantine = (
      kind: 'manifest' | 'source',
      id: string,
      error: unknown,
    ) =>
      this.warn({
        kind,
        id,
        reason: error instanceof Error ? error.message : String(error),
      });
    const track = (path: string, file: ProjectedFile) => {
      next.files[path] = file;
    };
    const needsWrite = async (path: string, absolute: string, hash: string) => {
      if (!(await fileInfo(absolute))) return true;
      const before = Object.hasOwn(previous.files, path)
        ? previous.files[path]
        : undefined;
      const journaled =
        repairMap && Object.hasOwn(repairMap, path)
          ? repairMap[path]
          : undefined;
      const repairPath = repairAll || journaled !== undefined;
      if (!repairPath && before?.sha256 === hash) return false;
      const actual = await computeFileSha256(absolute);
      if (actual === hash) return false;
      if (
        path !== PROJECT_FILE_PATH &&
        path !== REFERENCES_FILE_PATH &&
        !ingested.has(path) &&
        before?.sha256 !== actual
      ) {
        const knownJournalState =
          journaled !== undefined &&
          (actual === journaled.previous || actual === journaled.next);
        if (!repairAll && !knownJournalState) {
          throw new Error(`Local file conflicts with projection: ${path}`);
        }
        if (repairAll && !before) {
          throw new Error(`Local file conflicts with projection: ${path}`);
        }
      }
      return true;
    };
    const write = async (
      path: string,
      validate: () => Promise<string>,
      content: string,
      file: Omit<ProjectedFile, 'sha256'>,
    ) => {
      const absolute = await validate();
      const hash = sha256(content);
      const changed = await needsWrite(path, absolute, hash);
      track(path, { ...file, sha256: hash });
      if (changed) {
        changes.push({ path: absolute, content, validate });
        journalFiles[path] = {
          previous: previous.files[path]?.sha256,
          next: hash,
        };
      }
      if (!changed && !ingested.has(path)) return;
      if (file.kind === 'text' && path.startsWith('notes/'))
        updatedNotes.push({ path, content });
      if (path.startsWith('typst/')) typstChanged = true;
    };

    try {
      for (const entry of projection.entries) {
        const { path, docId, kind } = entry;
        try {
          if (kind === 'folder') {
            // A folder may contain unrelated local files. Check only the path
            // itself during creation, and check the subtree before removal.
            const absolute = await syncPath(root, path, true);
            if (!(await fileInfo(absolute))) {
              await syncPath(root, path, true);
              await mkdir(absolute, { recursive: true });
              if (path.startsWith('typst/')) typstChanged = true;
            }
            next.folders.push(path);
            continue;
          }
          if (syncFileKind(path) !== kind)
            throw new Error(`Unexpected sync file type: ${path}`);
          const validate = () => syncPath(root, path);
          const absolute = await validate();
          if (kind === 'text') {
            const text = await readText(docId);
            if (text)
              await write(path, validate, text.content, {
                kind,
                docId,
                frontiers: text.frontiers,
              });
            else if (Object.hasOwn(previous.files, path))
              track(path, previous.files[path]);
          } else if ('blobId' in entry) {
            const { blobId } = entry;
            if (await needsWrite(path, absolute, blobId)) {
              const blob = await this.storage.blobPath(blobId);
              if (!(await fileInfo(blob))) {
                if (Object.hasOwn(previous.files, path))
                  track(path, previous.files[path]);
                continue;
              }
              if ((await computeFileSha256(blob)) !== blobId)
                throw new Error('Corrupt local sync blob');
              await validate();
              const temporary = sibling(absolute);
              await copyFile(blob, temporary, COPYFILE_EXCL);
              staged.push({ temporary, validate });
              changes.push({ path: absolute, staged: temporary, validate });
              journalFiles[path] = {
                previous: previous.files[path]?.sha256,
                next: blobId,
              };
              if (path.startsWith('typst/')) typstChanged = true;
              if (attachmentKindForPath(path) === 'pdf')
                updatedPdfHashes.add(blobId);
            }
            track(path, { kind, docId, sha256: blobId });
          }
        } catch (error) {
          quarantine('manifest', docId, error);
          if (Object.hasOwn(previous.files, path))
            track(path, previous.files[path]);
        }
      }

      const availableNotes = new Set(
        projection.entries
          .filter(
            (entry) =>
              entry.kind === 'text' &&
              entry.path.startsWith('notes/') &&
              next.files[entry.path]?.docId === entry.docId,
          )
          .map((entry) => entry.path),
      );
      data.noteCollectionIds = Object.fromEntries(
        Object.entries(data.noteCollectionIds).filter(([path]) =>
          availableNotes.has(path),
        ),
      );
      for (const { path, source: raw } of projection.sourceFiles) {
        const source = structuredClone(raw);
        try {
          if (!isSyncSource(source)) throw new Error('Invalid source metadata');
          if (source.notePath) {
            const path = source.notePath;
            if (syncFileKind(path) !== 'text') delete source.notePath;
            else
              await syncPath(root, path).catch((error) => {
                quarantine('source', source.id, error);
                delete source.notePath;
              });
          }
          if (source.attachment) {
            const path = source.attachment.path;
            if (syncFileKind(path) !== 'blob') delete source.attachment;
            else
              await syncPath(root, path).catch((error) => {
                quarantine('source', source.id, error);
                delete source.attachment;
              });
          }
          await write(path, () => syncPath(root, path), canonicalJson(source), {
            kind: 'source',
            docId: source.id,
            frontiers: metaFrontiers,
          });
          data.sources.push(source);
        } catch (error) {
          quarantine('source', source.id, error);
          if (Object.hasOwn(previous.files, path))
            track(path, previous.files[path]);
        }
      }

      // Fixed destinations never originate in the manifest or the hash index.
      const { sources, ...metadata } = data;
      await write(
        PROJECT_FILE_PATH,
        () => projectPath(root, PROJECT_FILE_PATH),
        canonicalJson(metadata),
        {
          kind: 'project',
          frontiers: metaFrontiers,
        },
      );
      await write(
        REFERENCES_FILE_PATH,
        () => projectPath(root, REFERENCES_FILE_PATH),
        generateBibtex(sources),
        {
          kind: 'references',
        },
      );

      const foldedPaths = new Map(
        Object.keys(next.files).map((path) => [foldedName(path), path]),
      );
      for (const [path, file] of Object.entries(previous.files)) {
        if (Object.hasOwn(next.files, path) || !isSyncPath(path)) continue;
        try {
          const validate = () => syncPath(root, path);
          const absolute = await validate();
          const info = await fileInfo(absolute);
          if (info) {
            const renamed = foldedPaths.get(foldedName(path));
            if (renamed) {
              const nextInfo = await fileInfo(await syncPath(root, renamed));
              if (info.dev === nextInfo?.dev && info.ino === nextInfo.ino)
                continue;
            }
            // An untracked replacement at an old path belongs to the user.
            if ((await computeFileSha256(absolute)) !== file.sha256) continue;
            changes.push({ path: absolute, validate });
            journalFiles[path] = { previous: file.sha256 };
          }
          if (file.kind === 'text' && path.startsWith('notes/'))
            updatedNotes.push({ path, content: null });
          if (path.startsWith('typst/')) typstChanged = true;
          if (file.kind === 'blob' && attachmentKindForPath(path) === 'pdf')
            updatedPdfHashes.add(file.sha256);
        } catch (error) {
          quarantine('manifest', file.docId ?? path, error);
        }
      }
      const hasJournaledChanges = changes.length > 0;
      if (hasJournaledChanges) {
        await this.storage.beginProjection({ files: journalFiles });
        await commitFiles(root, changes);
      }

      const folders = new Set(next.folders);
      for (const path of [...previous.folders].sort(
        (a, b) => b.length - a.length,
      )) {
        if (
          folders.has(path) ||
          syncedRoots.includes(path) ||
          !isManifestPath(path)
        )
          continue;
        try {
          const absolute = await syncPath(root, path, true);
          if (!(await fileInfo(absolute))) continue;
          await assertNoSymlinksInTree(absolute, path);
          if ((await readdir(absolute)).length) continue;
          await rmdir(await syncPath(root, path, true));
          if (path.startsWith('typst/')) typstChanged = true;
        } catch (error) {
          folders.add(path);
          quarantine('manifest', path, error);
        }
      }
      next.folders = [...folders].sort();
      await this.storage.saveProjectedHashes(next);
      await this.storage.endProjection();
      return { data, updatedNotes, typstChanged, updatedPdfHashes };
    } finally {
      await Promise.allSettled(
        staged.map(async ({ temporary, validate }) => {
          await validate();
          await rm(temporary, { force: true });
        }),
      );
    }
  }
}
