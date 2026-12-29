import { COPYFILE_EXCL } from 'node:constants';
import { createHash } from 'node:crypto';
import {
  copyFile,
  mkdir,
  readdir,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { dirname, posix } from 'node:path';
import {
  isValidSourceItem,
  setSourceAttachments,
  sourceAttachments,
  type WorkspaceData,
} from '@ziegel/shared';
import {
  attachmentKindForPath,
  foldedName,
  isLogicalName,
  isManifestPath,
  type ProjectionWarning,
  REFERENCES_FILE_PATH,
  WORKSPACE_FILE_PATH,
  type WorkspaceProjection,
} from '@ziegel/sync-core';
import type { SyncProjectionUpdate } from '../workspace-events';
import {
  assertNoSymlinksInTree,
  canonicalJson,
  commitFiles,
  computeFileSha256,
  type FileChange,
  fileInfo,
  sibling,
  withRecoveredWorkspaceFiles,
  workspacePath,
} from '../workspace-files';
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
  return workspacePath(root, path, undefined, { directory: folder });
}

export function syncFileKind(
  path: string,
): 'text' | 'canvas' | 'blob' | undefined {
  const ext = posix.extname(path).toLowerCase();
  if (path.startsWith('typst/')) return ext === '.typ' ? 'text' : 'blob';
  if (path.startsWith('notes/') && ext === '.md') return 'text';
  if (path.startsWith('notes/') && ext === '.zcanvas') return 'canvas';
  if (/^notes\/assets\/[^/]+$/.test(path) && ext === '.png') return 'blob';
  if (attachmentKindForPath(path)) return 'blob';
}

export function scanSyncPaths(root: string, cleanTemps = false) {
  return withRecoveredWorkspaceFiles(root, () =>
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
        await rm(await workspacePath(root, child), { force: true });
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
        ? await workspacePath(root, '.ziegel', undefined, { directory: true })
        : root;
      for (const entry of await readdir(absolute, { withFileTypes: true })) {
        if (entry.isFile() && tempName.test(entry.name))
          await rm(
            await workspacePath(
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

class ProjectionConflict extends Error {
  constructor(path: string) {
    super(`Local file conflicts with projection: ${path}`);
  }
}

export class WorkspaceProjector {
  needsRetry = false;

  constructor(
    private readonly storage: DiskSyncStorage,
    private readonly warn: (warning: ProjectionWarning) => void,
  ) {}

  async project(
    projection: WorkspaceProjection,
    metaFrontiers: Frontiers,
    readText: (docId: string) => Promise<TextProjection | undefined>,
    repair: boolean | ProjectionJournal = false,
    checkCheckout: () => Promise<void> = async () => {},
    allowMissing = false,
    readCanvas?: (docId: string) => Promise<TextProjection | undefined>,
  ): Promise<SyncProjectionUpdate> {
    this.needsRetry = false;
    const { root } = this.storage;
    const previous = await this.storage.loadProjectedHashes();
    const next: ProjectedHashes = {
      files: Object.assign(Object.create(null), previous.files),
      folders: [],
    };
    const dirty = await this.storage.dirtyPaths();
    const finished = new Set<string>();
    const waiting = new Map<string, string>();
    const missing = new Set<string>();
    const desiredPaths = new Set<string>();
    const previousFolders = previous.folders;
    const changes: FileChange[] = [];
    const journalFiles: NonNullable<ProjectionJournal['files']> = {};
    const updatedNotes: NonNullable<SyncProjectionUpdate['updatedNotes']> = [];
    const updatedPdfHashes = new Set<string>();
    const changedSourceIds = new Set<string>();
    const staged: Array<{
      temporary: string;
      validate: () => Promise<string>;
    }> = [];
    const { sources: _sources, ...workspaceRest } = projection.workspace;
    const data: WorkspaceData = {
      ...structuredClone(workspaceRest),
      sources: [],
    };
    let typstChanged = false;
    const journal =
      typeof repair === 'object'
        ? repair
        : await this.storage.loadProjectionJournal();
    const repairAll = repair === true || journal?.all === true;
    const repairMap = journal?.files;
    const selected = (path: string) =>
      repairAll || dirty.has(path) || Object.hasOwn(repairMap ?? {}, path);
    if (dirty.size || journal || repair) await checkCheckout();

    for (const warning of projection.warnings) this.warn(warning);
    const quarantine = (
      kind: 'manifest' | 'source',
      id: string,
      error: unknown,
    ) => {
      if (
        error instanceof ProjectionConflict ||
        (error instanceof Error && 'code' in error)
      )
        this.needsRetry = true;
      this.warn({
        kind,
        id,
        reason: error instanceof Error ? error.message : String(error),
      });
    };
    const track = (path: string, file: ProjectedFile) => {
      next.files[path] = file;
      finished.add(path);
    };
    const previousByFolded = new Map<string, [string, ProjectedFile]>();
    for (const [prevPath, prevFile] of Object.entries(previous.files)) {
      previousByFolded.set(foldedName(prevPath), [prevPath, prevFile]);
    }
    const inspect = async (path: string, absolute: string, hash: string) => {
      const info = await fileInfo(absolute);
      const actual = info ? await computeFileSha256(absolute) : undefined;
      if (actual === hash) return { changed: false, actual };
      const before = previous.files[path]?.sha256;
      let expected = dirty.get(path)?.hash ?? before;
      if (expected === undefined && info) {
        const alias = previousByFolded.get(foldedName(path));
        if (alias && alias[0] !== path) {
          const aliasInfo = await fileInfo(await syncPath(root, alias[0]));
          if (aliasInfo?.dev === info.dev && aliasInfo.ino === info.ino) {
            expected = dirty.get(alias[0])?.hash ?? alias[1].sha256;
          }
        }
      }
      const journaled = Object.hasOwn(repairMap ?? {}, path)
        ? repairMap?.[path]
        : undefined;
      if (actual === undefined) {
        const missingAllowed =
          repairAll ||
          allowMissing ||
          expected === undefined ||
          (journaled !== undefined &&
            (journaled.previous === undefined || journaled.next === undefined));
        if (!missingAllowed) throw new ProjectionConflict(path);
        return { changed: true, actual };
      }
      if (
        expected !== actual &&
        journaled?.previous !== actual &&
        journaled?.next !== actual
      ) {
        throw new ProjectionConflict(path);
      }
      return { changed: true, actual };
    };
    const guard =
      (path: string, validate: () => Promise<string>, expected?: string) =>
      async () => {
        await checkCheckout();
        const absolute = await validate();
        const actual = (await fileInfo(absolute))
          ? await computeFileSha256(absolute)
          : undefined;
        if (actual !== expected) throw new ProjectionConflict(path);
        return absolute;
      };
    const write = async (
      path: string,
      validate: () => Promise<string>,
      content: string,
      file: Omit<ProjectedFile, 'sha256'>,
    ) => {
      desiredPaths.add(path);
      if (!selected(path)) return;
      const absolute = await validate();
      const hash = sha256(content);
      const { changed, actual } = await inspect(path, absolute, hash);
      if (changed) {
        await checkCheckout();
        await validate();
        await mkdir(dirname(absolute), { recursive: true });
        const temporary = sibling(absolute);
        await writeFile(temporary, content, { flag: 'wx' });
        staged.push({ temporary, validate });
        changes.push({
          path: absolute,
          staged: temporary,
          validate: guard(path, validate, actual),
        });
        journalFiles[path] = { previous: actual, next: hash };
      }
      track(path, {
        ...file,
        sha256: hash,
      });
      if (!changed && previous.files[path]?.sha256 === hash) return;
      if (
        (file.kind === 'text' || file.kind === 'canvas') &&
        path.startsWith('notes/')
      )
        updatedNotes.push({ path, content });
      if (path.startsWith('typst/')) typstChanged = true;
    };

    try {
      for (const entry of projection.entries) {
        const { path, docId, kind } = entry;
        desiredPaths.add(path);
        if (!selected(path)) {
          if (kind === 'folder' && previousFolders.includes(path))
            next.folders.push(path);
          continue;
        }
        try {
          if (kind === 'folder') {
            // A folder may contain unrelated local files. Check only the path
            // itself during creation, and check the subtree before removal.
            const absolute = await syncPath(root, path, true);
            if (!(await fileInfo(absolute))) {
              await checkCheckout();
              await syncPath(root, path, true);
              await mkdir(absolute, { recursive: true });
              if (path.startsWith('typst/')) typstChanged = true;
            }
            next.folders.push(path);
            finished.add(path);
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
          } else if (kind === 'canvas') {
            const canvas = await readCanvas?.(docId);
            if (canvas)
              await write(path, validate, canvas.content, {
                kind,
                docId,
                frontiers: canvas.frontiers,
              });
          } else if ('blobId' in entry) {
            const { blobId } = entry;
            const { changed, actual } = await inspect(path, absolute, blobId);
            if (changed) {
              const blob = await this.storage.blobPath(blobId);
              if (!(await fileInfo(blob))) {
                waiting.set(path, blobId);
                if (actual === undefined) missing.add(path);
                continue;
              }
              if ((await computeFileSha256(blob)) !== blobId)
                throw new Error('Corrupt local sync blob');
              await validate();
              const temporary = sibling(absolute);
              await copyFile(blob, temporary, COPYFILE_EXCL);
              staged.push({ temporary, validate });
              changes.push({
                path: absolute,
                staged: temporary,
                validate: guard(path, validate, actual),
              });
              journalFiles[path] = {
                previous: actual,
                next: blobId,
              };
              if (path.startsWith('typst/')) typstChanged = true;
              if (attachmentKindForPath(path) === 'pdf')
                updatedPdfHashes.add(blobId);
            }
            track(path, {
              kind,
              docId,
              sha256: blobId,
            });
          }
        } catch (error) {
          quarantine('manifest', docId, error);
        }
      }

      const availableNotes = new Set(
        projection.entries
          .filter(
            (entry) =>
              (entry.kind === 'text' || entry.kind === 'canvas') &&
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
        desiredPaths.add(path);
        if (!selected(path)) {
          if (previous.files[path]) data.sources.push(raw);
          continue;
        }
        const source = structuredClone(raw);
        try {
          if (!isValidSourceItem(source))
            throw new Error('Invalid source metadata');
          const valid = [];
          for (const file of sourceAttachments(source)) {
            if (syncFileKind(file.path) !== 'blob') continue;
            try {
              if (selected(file.path)) await syncPath(root, file.path);
              valid.push(file);
            } catch (error) {
              quarantine('source', source.id, error);
            }
          }
          setSourceAttachments(source, valid);
          await write(path, () => syncPath(root, path), canonicalJson(source), {
            kind: 'source',
            docId: source.id,
            frontiers: metaFrontiers,
          });
          data.sources.push(source);
          if (previous.files[path]?.sha256 !== next.files[path]?.sha256)
            changedSourceIds.add(source.id);
        } catch (error) {
          quarantine('source', source.id, error);
          if (previous.files[path]) data.sources.push(source);
        }
      }

      // Fixed destinations never originate in the manifest or the hash index.
      const { sources, ...metadata } = data;
      await write(
        WORKSPACE_FILE_PATH,
        () => workspacePath(root, WORKSPACE_FILE_PATH),
        canonicalJson(metadata),
        {
          kind: 'workspace',
          frontiers: metaFrontiers,
        },
      );
      desiredPaths.add(REFERENCES_FILE_PATH);
      if (
        previous.files[REFERENCES_FILE_PATH] ||
        dirty.has(REFERENCES_FILE_PATH)
      ) {
        delete next.files[REFERENCES_FILE_PATH];
        finished.add(REFERENCES_FILE_PATH);
      }

      const foldedPaths = new Map(
        [...desiredPaths].map((path) => [foldedName(path), path]),
      );
      for (const [path, file] of Object.entries(previous.files)) {
        if (desiredPaths.has(path) || !isSyncPath(path) || !selected(path))
          continue;
        delete next.files[path];
        try {
          const validate = () => syncPath(root, path);
          const absolute = await validate();
          const info = await fileInfo(absolute);
          if (info) {
            const renamed = foldedPaths.get(foldedName(path));
            if (renamed) {
              const nextInfo = await fileInfo(await syncPath(root, renamed));
              if (info.dev === nextInfo?.dev && info.ino === nextInfo.ino) {
                finished.add(path);
                continue;
              }
            }
            // An untracked replacement at an old path belongs to the user.
            const actual = await computeFileSha256(absolute);
            if (actual === (dirty.get(path)?.hash ?? file.sha256)) {
              changes.push({
                path: absolute,
                validate: guard(path, validate, actual),
              });
              journalFiles[path] = { previous: actual };
            }
          }
          finished.add(path);
          if (
            (file.kind === 'text' || file.kind === 'canvas') &&
            path.startsWith('notes/')
          )
            updatedNotes.push({ path, content: null });
          if (file.kind === 'source' && file.docId)
            changedSourceIds.add(file.docId);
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
        // Each replacement checks its own baseline immediately before installation.
        // Partial materialization is recovered through the durable install journal.
        for (const change of changes) await commitFiles(root, [change]);
      }

      const folders = new Set(next.folders);
      for (const path of [...previousFolders].sort(
        (a, b) => b.length - a.length,
      )) {
        if (
          folders.has(path) ||
          syncedRoots.includes(path) ||
          !isManifestPath(path)
        )
          continue;
        if (!selected(path)) {
          folders.add(path);
          continue;
        }
        try {
          const absolute = await syncPath(root, path, true);
          if (await fileInfo(absolute)) {
            await assertNoSymlinksInTree(absolute, path);
            if (!(await readdir(absolute)).length) {
              await checkCheckout();
              await rmdir(await syncPath(root, path, true));
            }
          }
          finished.add(path);
          if (path.startsWith('typst/')) typstChanged = true;
        } catch (error) {
          folders.add(path);
          quarantine('manifest', path, error);
        }
      }
      next.folders = [...folders].sort();
      for (const path of dirty.keys()) {
        if (
          !desiredPaths.has(path) &&
          !previous.files[path] &&
          !folders.has(path)
        )
          finished.add(path);
      }
      await this.storage.finishProjection(next, finished, waiting, missing);
      // A download can finish between checking its cache path and deferring it.
      for (const hash of new Set(waiting.values())) {
        if ((await fileInfo(await this.storage.blobPath(hash)))?.isFile()) {
          await this.storage.blobAvailable(hash);
          this.needsRetry = true;
        }
      }
      return {
        data,
        updatedNotes,
        typstChanged,
        updatedPdfHashes,
        changedSourceIds,
      };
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
