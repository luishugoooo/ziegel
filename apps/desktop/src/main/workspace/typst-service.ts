import type { Stats } from 'node:fs';
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { basename, dirname, extname, join, posix, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { analyzeTypstFile } from '@ziegel/editor/typst/syntax';
import type { TypstEntryKind, TypstFolderSummary } from '@ziegel/shared';
import {
  generateBibtex,
  type TypstAssetSummary,
  type TypstFileSummary,
} from '@ziegel/shared';
import { rewriteTypstCitations } from '../../shared/citation-rewrite';
import type {
  TypstImportItem,
  TypstMoveResult,
  WorkspaceSnapshot,
} from '../../shared/ipc';
import { rewriteTypstMovedPaths } from '../../shared/typst-path-rewrite';
import {
  assertNoSymlinksInTree,
  atomicWrite,
  commitFiles,
  type FileChange,
  fileInfo,
  isMissing,
  sibling,
  workspacePath,
} from '../workspace-files';
import { validateImportedImage } from './attachment-store';
import {
  mapWithConcurrency,
  type OpenWorkspace,
  type WorkspaceCommands,
  WorkspaceDraft,
} from './workspace-store';

export type TypstEntries = Pick<
  WorkspaceSnapshot,
  'typstFiles' | 'typstAssets' | 'typstFolders'
>;

async function typstFileEntry(
  root: string,
  path: string,
  info: Stats,
): Promise<TypstFileSummary | TypstAssetSummary> {
  const name = posix.basename(path);
  const extension = posix.extname(name).toLowerCase();
  const updatedAt = info.mtime.toISOString();
  return extension === '.typ'
    ? {
        path,
        name: posix.basename(name, posix.extname(name)),
        updatedAt,
        ...analyzeTypstFile(
          path,
          await readFile(await workspacePath(root, path, 'typst'), 'utf8'),
        ),
      }
    : { path, name, extension, sizeBytes: info.size, updatedAt };
}

function byTypstPath(left: { path: string }, right: { path: string }) {
  return left.path.localeCompare(right.path);
}

export class TypstWorkspace {
  constructor(private readonly commands: WorkspaceCommands) {}
  private readonly derived = new WeakMap<
    OpenWorkspace,
    { bibVersion: number; content: string }
  >();
  private cacheRoot?: string;
  private readonly summaryCache = new Map<
    string,
    {
      mtimeMs: number;
      size: number;
      entry: TypstFileSummary | TypstAssetSummary;
    }
  >();

  private async cachedFileEntry(
    root: string,
    path: string,
    info: Stats,
  ): Promise<TypstFileSummary | TypstAssetSummary> {
    if (this.cacheRoot !== root) {
      this.cacheRoot = root;
      this.summaryCache.clear();
    }
    const cached = this.summaryCache.get(path);
    if (
      cached &&
      cached.mtimeMs === info.mtimeMs &&
      cached.size === info.size
    ) {
      return cached.entry;
    }
    const entry = await typstFileEntry(root, path, info);
    if (this.cacheRoot === root) {
      this.summaryCache.set(path, {
        mtimeMs: info.mtimeMs,
        size: info.size,
        entry,
      });
    }
    return entry;
  }

  cachedBibliography(workspace: OpenWorkspace): string | undefined {
    const entry = this.derived.get(workspace);
    if (entry && entry.bibVersion === workspace.bibVersion) {
      return entry.content;
    }
    return undefined;
  }

  async bibliography(
    workspace: OpenWorkspace,
    ifStale = false,
  ): Promise<string> {
    if (ifStale) {
      const cached = this.cachedBibliography(workspace);
      if (cached !== undefined) return cached;
    }
    const content = generateBibtex(workspace.data.sources);
    const path = await workspacePath(workspace.path, 'references.bib');
    const before = await readFile(path, 'utf8').catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
    if (before !== content) await atomicWrite(path, content);
    this.derived.set(workspace, {
      bibVersion: workspace.bibVersion,
      content,
    });
    return content;
  }

  async summary(
    workspace: OpenWorkspace,
    path: string,
    content?: string,
  ): Promise<TypstFileSummary> {
    const absolute = await workspacePath(workspace.path, path, 'typst');
    const info = await fileInfo(absolute);
    if (!info) throw new Error(`Typst file not found: ${path}`);
    const text = content ?? (await readFile(absolute, 'utf8'));
    const entry: TypstFileSummary = {
      path,
      name: basename(path, extname(path)),
      updatedAt: info.mtime.toISOString(),
      ...analyzeTypstFile(path, text),
    };
    if (this.cacheRoot === workspace.path) {
      this.summaryCache.set(path, {
        mtimeMs: info.mtimeMs,
        size: info.size,
        entry,
      });
    }
    return entry;
  }

  async entries(workspace: OpenWorkspace): Promise<TypstEntries> {
    if (this.cacheRoot !== workspace.path) {
      this.cacheRoot = workspace.path;
      this.summaryCache.clear();
    }
    const typstFiles: WorkspaceSnapshot['typstFiles'] = [];
    const typstAssets: WorkspaceSnapshot['typstAssets'] = [];
    const typstFolders: WorkspaceSnapshot['typstFolders'] = [];
    const fileTargets: Array<{ path: string; absolute: string }> = [];

    async function walk(prefix: string) {
      const absolute = join(workspace.path, prefix);
      const entries = await readdir(absolute, { withFileTypes: true }).catch(
        (error: NodeJS.ErrnoException) => {
          if (isMissing(error) || error.code === 'ENOTDIR') return [];
          throw error;
        },
      );
      for (const entry of entries) {
        const { name } = entry;
        if (name.startsWith('.ziegel-')) continue;
        const path = `${prefix}/${name}`;
        if (entry.isDirectory()) {
          typstFolders.push({ path, name });
          await walk(path);
        } else if (entry.isFile()) {
          fileTargets.push({ path, absolute: join(absolute, name) });
        }
      }
    }

    if ((await fileInfo(join(workspace.path, 'typst')))?.isDirectory())
      await walk('typst');
    const summaries = await mapWithConcurrency(
      fileTargets,
      32,
      async ({ path, absolute }) => {
        const info = await fileInfo(absolute);
        if (!info?.isFile()) return undefined;
        return this.cachedFileEntry(workspace.path, path, info);
      },
    );
    const seen = new Set<string>();
    for (const summary of summaries) {
      if (!summary) continue;
      seen.add(summary.path);
      if ('sizeBytes' in summary) typstAssets.push(summary);
      else typstFiles.push(summary);
    }
    if (this.cacheRoot === workspace.path) {
      for (const key of this.summaryCache.keys()) {
        if (!seen.has(key)) this.summaryCache.delete(key);
      }
    }
    for (const entries of [typstFiles, typstAssets, typstFolders])
      entries.sort(byTypstPath);
    return { typstFiles, typstAssets, typstFolders };
  }

  async refreshFiles(
    workspace: OpenWorkspace,
    previous: TypstEntries,
    paths: Set<string>,
  ): Promise<TypstEntries> {
    const files = new Map<string, TypstFileSummary | TypstAssetSummary>(
      [...previous.typstFiles, ...previous.typstAssets].map((entry) => [
        entry.path,
        entry,
      ]),
    );
    const checkedParents = new Set<string>();
    let changed = false;
    for (const path of paths) {
      const absolute = join(workspace.path, path);
      const parent = dirname(absolute);
      if (!checkedParents.has(parent)) {
        // A queued event can outlive its parent directory.
        const actual = await realpath(parent).catch((error) => {
          if (isMissing(error) || error.code === 'ENOTDIR') return undefined;
          throw error;
        });
        if (!actual || relative(parent, actual)) return this.entries(workspace);
        checkedParents.add(parent);
      }
      const info = await fileInfo(absolute);
      if (info?.isDirectory()) return this.entries(workspace);
      const entry = info?.isFile()
        ? await this.cachedFileEntry(workspace.path, path, info)
        : undefined;
      if (!entry && this.cacheRoot === workspace.path) {
        this.summaryCache.delete(path);
      }
      if (isDeepStrictEqual(entry, files.get(path))) continue;
      if (entry) files.set(path, entry);
      else files.delete(path);
      changed = true;
    }
    if (!changed) return previous;
    const typstFiles: TypstEntries['typstFiles'] = [];
    const typstAssets: TypstEntries['typstAssets'] = [];
    for (const entry of files.values()) {
      if ('sizeBytes' in entry) typstAssets.push(entry);
      else typstFiles.push(entry);
    }
    return {
      typstFiles: typstFiles.sort(byTypstPath),
      typstAssets: typstAssets.sort(byTypstPath),
      typstFolders: previous.typstFolders,
    };
  }

  listTypstFiles(): Promise<TypstFileSummary[]> {
    return this.commands.runRead(
      async () => (await this.entries(this.commands.active())).typstFiles,
    );
  }

  readTypstFile(path: string) {
    return this.commands.runRead(async () =>
      readFile(
        await workspacePath(this.commands.active().path, path, 'typst'),
        'utf8',
      ),
    );
  }

  createTypstFile(
    path: string,
    content = '',
    components: { path: string; content: string }[] = [],
  ): Promise<TypstFileSummary> {
    return this.commands.run(async () => {
      const workspace = this.commands.active();
      this.commands.assertWritable(workspace);
      const files: FileChange[] = [];
      const createdFiles = [...components, { path, content }];
      const seen = new Set<string>();
      for (const file of createdFiles) {
        const absolute = await workspacePath(
          workspace.path,
          file.path,
          'typst',
        );
        const key = absolute.toLowerCase();
        if (seen.has(key) || (await fileInfo(absolute)))
          throw new Error(`File already exists: ${file.path}`);
        seen.add(key);
        files.push({ path: absolute, content: file.content });
      }
      await this.commands.commit(
        workspace,
        new WorkspaceDraft(workspace),
        files,
        {
          mutations: createdFiles.map((file) => ({
            type: 'typst:fileWritten',
            ...file,
            created: true,
          })),
        },
      );
      this.commands.typstFilesCreated(
        workspace,
        files.map(({ path }) => path),
      );
      return this.summary(workspace, path, content);
    });
  }

  writeTypstFile(path: string, content: string): Promise<TypstFileSummary> {
    return this.commands.run(async () => {
      const workspace = this.commands.active();
      const absolute = await workspacePath(workspace.path, path, 'typst');
      if (!(await fileInfo(absolute))?.isFile())
        throw new Error(`File not found: ${path}`);
      await this.commands.commit(
        workspace,
        new WorkspaceDraft(workspace),
        [{ path: absolute, content }],
        {
          mutations: [
            { type: 'typst:fileWritten', path, content, created: false },
          ],
        },
      );
      return this.summary(workspace, path, content);
    });
  }

  createTypstFolder(path: string): Promise<TypstFolderSummary> {
    return this.commands.run(async () => {
      const workspace = this.commands.active();
      this.commands.assertWritable(workspace);
      const absolute = await workspacePath(workspace.path, path, 'typstFolder');
      if (await fileInfo(absolute))
        throw new Error(`Folder already exists: ${path}`);
      await this.commands.commit(workspace, new WorkspaceDraft(workspace), [], {
        mutations: [{ type: 'typst:folderCreated', path }],
        writePlain: async () => {
          await mkdir(absolute, { recursive: true });
        },
      });
      return { path, name: basename(path) };
    });
  }

  readTypstAsset(path: string): Promise<Uint8Array> {
    return this.commands.runRead(async () => {
      const absolute = await workspacePath(
        this.commands.active().path,
        path,
        'typstFile',
      );
      if (!(await fileInfo(absolute)))
        throw new Error(`File not found: ${path}`);
      const buf = await readFile(absolute);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    });
  }

  resolveTypstPath(path: string): Promise<string> {
    return this.commands.runRead(async () => {
      const absolute = await workspacePath(
        this.commands.active().path,
        path,
        path === 'typst' ? 'typstRootOrFolder' : 'typstPath',
      );
      if (!(await fileInfo(absolute)))
        throw new Error(`File not found: ${path}`);
      return absolute;
    });
  }

  private async moveTypst(
    workspace: OpenWorkspace,
    path: string,
    newPath: string,
    kind: 'typst' | 'typstPath',
  ): Promise<TypstMoveResult> {
    this.commands.assertWritable(workspace);
    const source = await workspacePath(workspace.path, path, kind);
    const info = await fileInfo(source);
    if (!info) throw new Error(`File not found: ${path}`);
    const isDir = info.isDirectory();
    const destination = await workspacePath(workspace.path, newPath, kind);
    if (isDir && newPath.toLowerCase().startsWith(`${path.toLowerCase()}/`)) {
      const ancestor = await fileInfo(
        join(workspace.path, newPath.slice(0, path.length)),
      );
      if (ancestor?.dev === info.dev && ancestor.ino === info.ino)
        throw new Error('Cannot move a folder into itself or a subfolder.');
    }
    const entryKind: TypstEntryKind = isDir
      ? 'folder'
      : extname(newPath).toLowerCase() === '.typ'
        ? 'typst'
        : 'asset';
    if (path === newPath) return { path, kind: entryKind };
    if (isDir) await assertNoSymlinksInTree(source, path);

    const caseOnly = path.toLowerCase() === newPath.toLowerCase();
    const existing = await fileInfo(destination);
    if (existing) {
      const aliasesSource =
        caseOnly &&
        existing.dev === info.dev &&
        existing.ino === info.ino &&
        (basename(source) === basename(destination) ||
          !(await readdir(dirname(destination))).includes(
            basename(destination),
          ));
      if (!aliasesSource)
        throw new Error(
          `${isDir ? 'Folder' : 'File'} already exists: ${newPath}`,
        );
    }
    const movedPaths = [source, destination];
    const rewrittenFiles = await planMovedTypstFiles(
      workspace,
      path,
      newPath,
      movedPaths,
    );
    const preMoveChanges: FileChange[] = await Promise.all(
      rewrittenFiles.map(async (file) => ({
        path: await workspacePath(workspace.path, file.oldPath, 'typst'),
        content: file.content,
      })),
    );
    const mutations = [
      { type: 'typst:entryMoved' as const, path, newPath, kind: entryKind },
      ...rewrittenFiles.map((file) => ({
        type: 'typst:fileWritten' as const,
        path: file.path,
        content: file.content,
        created: false,
      })),
    ];
    await this.commands.commit(
      workspace,
      new WorkspaceDraft(workspace),
      preMoveChanges,
      {
        mutations,
        writePlain: async () => {
          await mkdir(dirname(destination), { recursive: true });
          if (caseOnly) {
            const temporary = sibling(source);
            await rename(source, temporary);
            try {
              await rename(temporary, destination);
            } catch (error) {
              await rename(temporary, source);
              throw error;
            }
          } else {
            await rename(source, destination);
          }
          try {
            const changes = await Promise.all(
              rewrittenFiles.map(async (file) => ({
                path: await workspacePath(workspace.path, file.path, 'typst'),
                content: file.content,
              })),
            );
            await commitFiles(workspace.path, changes);
          } catch (error) {
            // commitFiles rolls back the rewritten files. Undo the move as well.
            await rename(destination, source);
            throw error;
          }
        },
      },
    );
    for (const file of rewrittenFiles)
      movedPaths.push(join(workspace.path, file.path));
    this.commands.typstFilesCreated(workspace, [...new Set(movedPaths)]);
    return { path: newPath, kind: entryKind };
  }

  moveTypstEntry(path: string, newPath: string): Promise<TypstMoveResult> {
    return this.commands.run(() =>
      this.moveTypst(this.commands.active(), path, newPath, 'typstPath'),
    );
  }

  renameTypstFile(path: string, newPath: string): Promise<TypstFileSummary> {
    return this.commands.run(async () => {
      const workspace = this.commands.active();
      await this.moveTypst(workspace, path, newPath, 'typst');
      return this.summary(workspace, newPath);
    });
  }

  deleteTypstFile(path: string): Promise<void> {
    return this.commands.run(async () => {
      const workspace = this.commands.active();
      this.commands.assertWritable(workspace);
      const absolute = await workspacePath(workspace.path, path, 'typstPath');
      const info = await fileInfo(absolute);
      if (!info) throw new Error(`File not found: ${path}`);
      if (info.isDirectory()) await assertNoSymlinksInTree(absolute, path);
      const isDirectory = info.isDirectory();
      await this.commands.commit(workspace, new WorkspaceDraft(workspace), [], {
        mutations: [{ type: 'typst:entryDeleted', path, isDirectory }],
        writePlain: () => rm(absolute, { recursive: isDirectory }),
      });
    });
  }

  importTypstImage(filePath: string, png: Uint8Array): Promise<string> {
    return this.commands.run(async () => {
      const workspace = this.commands.active();
      this.commands.assertWritable(workspace);
      validateImportedImage(png);
      const document = await workspacePath(workspace.path, filePath, 'typst');
      if (!(await fileInfo(document))?.isFile())
        throw new Error(`Typst file not found: ${filePath}`);
      const baseDir = posix.dirname(filePath);
      const assetsCandidate = `${baseDir}/assets`;
      const assetsAbsolute = await workspacePath(
        workspace.path,
        assetsCandidate,
        'typstPath',
      );
      const assetsInfo = await fileInfo(assetsAbsolute);
      const targetDir = assetsInfo?.isFile() ? baseDir : assetsCandidate;
      const targetAbsolute = assetsInfo?.isFile()
        ? dirname(document)
        : assetsAbsolute;
      const existingNames = new Set(
        (await readdir(targetAbsolute).catch(() => [])).map((entry) =>
          entry.toLowerCase(),
        ),
      );
      let index = 1;
      let path = `${targetDir}/image-${index}.png`;
      while (
        existingNames.has(`image-${index}.png`) ||
        (await fileInfo(await workspacePath(workspace.path, path, 'typstPath')))
      ) {
        index += 1;
        path = `${targetDir}/image-${index}.png`;
      }
      await this.commands.commit(
        workspace,
        new WorkspaceDraft(workspace),
        [
          {
            path: await workspacePath(workspace.path, path, 'typstFile'),
            content: png,
          },
        ],
        {
          mutations: [
            { type: 'typst:filesImported', items: [{ path, kind: 'asset' }] },
          ],
        },
      );
      return path;
    });
  }

  importTypstFiles(
    sourcePaths: string[],
    targetFolder = 'typst',
  ): Promise<TypstImportItem[]> {
    return this.commands.run(async () => {
      const workspace = this.commands.active();
      this.commands.assertWritable(workspace);
      await workspacePath(workspace.path, targetFolder, 'typstRootOrFolder');
      for (const source of sourcePaths) {
        if (!(await stat(source)).isFile())
          throw new Error('Only files can be imported into Typst folders.');
      }
      const imported: TypstImportItem[] = [];
      if (sourcePaths.length === 0) return imported;
      const files: FileChange[] = [];
      const reservedPaths = new Set<string>();
      for (const source of sourcePaths) {
        let name = basename(source).replace(/[\\:<>"|?*]/g, '_');
        name =
          Array.from(name, (char) => (char.charCodeAt(0) < 32 ? '_' : char))
            .join('')
            .replace(/[. ]+$/, '') || '_';
        if (
          name.startsWith('.ziegel-') ||
          /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)
        )
          name = `_${name}`;
        const extension = extname(name);
        const stem = basename(name, extension);
        let path = `${targetFolder}/${name}`;
        let suffix = 2;
        while (
          reservedPaths.has(path.toLowerCase()) ||
          (await fileInfo(
            await workspacePath(workspace.path, path, 'typstPath'),
          ))
        ) {
          path = `${targetFolder}/${stem}-${suffix++}${extension}`;
        }
        const destination = await workspacePath(
          workspace.path,
          path,
          'typstFile',
        );
        reservedPaths.add(path.toLowerCase());
        files.push({ path: destination, content: await readFile(source) });
        imported.push({
          path,
          kind: extension.toLowerCase() === '.typ' ? 'typst' : 'asset',
        });
      }
      await this.commands.commit(
        workspace,
        new WorkspaceDraft(workspace),
        files,
        {
          mutations: [{ type: 'typst:filesImported', items: imported }],
        },
      );
      return imported;
    });
  }
}

async function planMovedTypstFiles(
  workspace: OpenWorkspace,
  fromPath: string,
  toPath: string,
  movedPaths: string[],
): Promise<Array<{ oldPath: string; path: string; content: string }>> {
  if (fromPath === toPath) return [];
  if (!(await fileInfo(join(workspace.path, 'typst')))?.isDirectory())
    return [];
  const planned: Array<{ oldPath: string; path: string; content: string }> = [];

  async function walk(prefix: string) {
    const absolute = join(workspace.path, prefix);
    const entries = await readdir(absolute, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (isMissing(error) || error.code === 'ENOTDIR') return [];
        throw error;
      },
    );
    for (const entry of entries) {
      const { name } = entry;
      if (name.startsWith('.ziegel-')) continue;
      const relativePath = `${prefix}/${name}`;
      if (entry.isFile() && relativePath.startsWith(`${fromPath}/`)) {
        movedPaths.push(
          join(absolute, name),
          join(workspace.path, toPath, relativePath.slice(fromPath.length + 1)),
        );
      }
      if (entry.isDirectory()) {
        await walk(relativePath);
      } else if (
        entry.isFile() &&
        posix.extname(name).toLowerCase() === '.typ'
      ) {
        const info = await fileInfo(join(absolute, name));
        if (!info?.isFile()) continue;
        const resolved = await workspacePath(
          workspace.path,
          relativePath,
          'typst',
        );
        const existing = await readFile(resolved, 'utf8');
        const mappedPath =
          relativePath === fromPath
            ? toPath
            : relativePath.startsWith(`${fromPath}/`)
              ? `${toPath}${relativePath.slice(fromPath.length)}`
              : relativePath;
        if (posix.extname(mappedPath).toLowerCase() !== '.typ') continue;
        const rewritten = rewriteTypstMovedPaths(
          existing,
          relativePath,
          mappedPath,
          fromPath,
          toPath,
        );
        if (rewritten !== existing) {
          planned.push({
            oldPath: relativePath,
            path: mappedPath,
            content: rewritten,
          });
        }
      }
    }
  }

  await walk('typst');
  return planned.sort(byTypstPath);
}

export async function planMergedTypstFiles(
  workspace: OpenWorkspace,
  fromCitekey: string,
  toCitekey: string,
): Promise<Array<{ path: string; content: string }>> {
  if (!fromCitekey || !toCitekey || fromCitekey === toCitekey) return [];
  if (!(await fileInfo(join(workspace.path, 'typst')))?.isDirectory())
    return [];
  const planned: Array<{ path: string; content: string }> = [];

  async function walk(prefix: string) {
    const absolute = join(workspace.path, prefix);
    const entries = await readdir(absolute, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (isMissing(error) || error.code === 'ENOTDIR') return [];
        throw error;
      },
    );
    for (const entry of entries) {
      const { name } = entry;
      if (name.startsWith('.ziegel-')) continue;
      const relativePath = `${prefix}/${name}`;
      if (entry.isDirectory()) {
        await walk(relativePath);
      } else if (
        entry.isFile() &&
        posix.extname(name).toLowerCase() === '.typ'
      ) {
        const info = await fileInfo(join(absolute, name));
        if (!info?.isFile()) continue;
        const resolved = await workspacePath(
          workspace.path,
          relativePath,
          'typst',
        );
        const existing = await readFile(resolved, 'utf8');
        const rewritten = rewriteTypstCitations(
          existing,
          fromCitekey,
          toCitekey,
        );
        if (rewritten !== existing) {
          planned.push({ path: relativePath, content: rewritten });
        }
      }
    }
  }

  await walk('typst');
  return planned.sort(byTypstPath);
}
