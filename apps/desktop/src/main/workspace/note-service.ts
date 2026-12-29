import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { parseCanvasFile } from '@ziegel/canvas';
import {
  annotationLinks,
  noteHeading,
  noteIdentityHeader,
  noteLinkSummary,
  withNoteIdentity,
} from '@ziegel/editor/markdown/syntax';
import {
  buildSourceLink,
  formatHighlightEmbed,
  type NoteSummary,
  parseZiegelUrl,
  type SourceItem,
  scanHighlightEmbeds,
  type WorkspaceData,
} from '@ziegel/shared';
import { rewriteMarkdownCitations } from '../../shared/citation-rewrite';
import { renameLeadingNoteHeading } from '../../shared/note-heading';
import type { FileChange } from '../workspace-files';
import {
  fileInfo,
  withRecoveredWorkspaceFiles,
  workspacePath,
} from '../workspace-files';
import { validateImportedImage } from './attachment-store';
import {
  mapWithConcurrency,
  type OpenWorkspace,
  readIfPresent,
  type WorkspaceCommands,
  WorkspaceDraft,
} from './workspace-store';

function isCanvasPath(path: string): boolean {
  return extname(path).toLowerCase() === '.zcanvas';
}

function notePathKind(path: string): 'notes' | 'canvas' {
  return isCanvasPath(path) ? 'canvas' : 'notes';
}

export async function listFiles(
  root: string,
  prefix = 'notes',
  includeCanvases = true,
): Promise<string[]> {
  const info = await fileInfo(join(root, prefix));
  if (!info?.isDirectory()) return [];
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.ziegel-')) continue;
    const path = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(root, path, includeCanvases)));
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase();
      if (ext === '.md' || (includeCanvases && ext === '.zcanvas')) {
        files.push(path);
      }
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

function sortedUniqueIds(ids: string[]) {
  return [...new Set(ids)].sort();
}

function validateNoteCollectionId(workspace: WorkspaceData, id: string) {
  if (!workspace.noteCollections.some((entry) => entry.id === id)) {
    throw new Error('Collection not found.');
  }
}

function validateNoteCollectionIds(
  workspace: WorkspaceData,
  collectionIds: string[],
): string[] {
  if (!Array.isArray(collectionIds))
    throw new Error('Collections must be an array.');
  for (const id of collectionIds) validateNoteCollectionId(workspace, id);
  return sortedUniqueIds(collectionIds);
}

export class NoteService {
  constructor(private readonly commands: WorkspaceCommands) {}

  private root?: string;
  private readonly content = new Map<
    string,
    {
      mtimeMs: number;
      title: string;
      updatedAt: string;
    } & Pick<NoteSummary, 'linkId' | 'links' | 'highlightIds'>
  >();
  private readonly summaries = new Map<string, NoteSummary>();

  reset(workspace?: OpenWorkspace) {
    this.root = workspace?.path;
    this.content.clear();
    this.summaries.clear();
  }

  forget(path: string) {
    this.content.delete(path);
    this.summaries.delete(path);
  }

  current(workspace: OpenWorkspace): NoteSummary[] | undefined {
    if (this.root === workspace.path)
      return [...this.summaries.values()].sort((a, b) =>
        a.path.localeCompare(b.path),
      );
  }

  cached(workspace: OpenWorkspace, path: string) {
    return this.root === workspace.path ? this.summaries.get(path) : undefined;
  }

  async summary(
    workspace: OpenWorkspace,
    path: string,
    content?: string,
    validNoteCollectionIds?: Set<string>,
  ): Promise<NoteSummary> {
    const canvas = isCanvasPath(path);
    const absolute = await workspacePath(
      workspace.path,
      path,
      canvas ? 'canvas' : 'notes',
    );
    const info =
      content === undefined
        ? await fileInfo(absolute)
        : await fileInfo(absolute).catch(() => undefined);
    if (!info && content === undefined)
      throw new Error(`Note not found: ${path}`);
    const name = basename(path, extname(path));
    let cached =
      this.root === workspace.path ? this.content.get(path) : undefined;
    if (content !== undefined || !cached || cached.mtimeMs !== info?.mtimeMs) {
      const text = content ?? (await readFile(absolute, 'utf8'));
      if (canvas) {
        let linkId: string | undefined;
        let highlightIds: string[] | undefined;
        try {
          const parsed = parseCanvasFile(text);
          if (parsed.id) linkId = parsed.id;
          const ids = parsed.items
            .filter((item) => item.kind === 'highlight')
            .map((item) => item.highlightId);
          if (ids.length) highlightIds = [...new Set(ids)];
        } catch {
          // Keep invalid canvas files visible in the sidebar rather than breaking listing.
        }
        cached = {
          mtimeMs: info?.mtimeMs ?? Date.now(),
          title: name,
          ...(linkId ? { linkId } : {}),
          ...(highlightIds ? { highlightIds } : {}),
          updatedAt: (info?.mtime ?? new Date()).toISOString(),
        };
      } else {
        cached = {
          mtimeMs: info?.mtimeMs ?? Date.now(),
          ...noteLinkSummary(text),
          title: noteHeading(text) ?? name,
          updatedAt: (info?.mtime ?? new Date()).toISOString(),
        };
      }
      if (this.root === workspace.path) this.content.set(path, cached);
    }
    const noteCollectionIds =
      validNoteCollectionIds ??
      new Set(workspace.data.noteCollections.map(({ id }) => id));
    const collectionIds = sortedUniqueIds(
      (workspace.data.noteCollectionIds[path] ?? []).filter((id) =>
        noteCollectionIds.has(id),
      ),
    );
    const summary: NoteSummary = {
      path,
      name,
      title: cached.title,
      ...(canvas ? { kind: 'canvas' as const } : {}),
      ...(cached.linkId ? { linkId: cached.linkId } : {}),
      ...(cached.links?.length ? { links: cached.links } : {}),
      ...(cached.highlightIds?.length
        ? { highlightIds: cached.highlightIds }
        : {}),
      updatedAt: cached.updatedAt,
      collectionIds,
    };
    if (this.root === workspace.path) this.summaries.set(path, summary);
    return summary;
  }

  async list(workspace: OpenWorkspace, cache = true) {
    if (cache && this.root !== workspace.path) this.reset(workspace);
    const paths = await listFiles(workspace.path);
    if (this.root === workspace.path) {
      const existing = new Set(paths);
      for (const path of this.content.keys()) {
        if (!existing.has(path)) this.forget(path);
      }
    }
    const validNoteCollectionIds = new Set(
      workspace.data.noteCollections.map(({ id }) => id),
    );
    return mapWithConcurrency(paths, 32, (path) =>
      this.summary(workspace, path, undefined, validNoteCollectionIds),
    );
  }
  listNotes(): Promise<NoteSummary[]> {
    return this.commands.runRead(() => this.list(this.commands.active()));
  }

  readNote(path: string, workspaceId?: string) {
    return this.commands.runRead(async () =>
      readFile(
        await workspacePath(
          this.commands.active(workspaceId).path,
          path,
          notePathKind(path),
        ),
        'utf8',
      ),
    );
  }

  readNoteImage(path: string): Promise<Uint8Array> {
    return this.commands.runRead(async () => {
      const absolute = await workspacePath(
        this.commands.active().path,
        path,
        'assets',
      );
      const buf = await readFile(absolute);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    });
  }

  importNoteImage(
    notePath: string,
    name: string,
    png: Uint8Array,
  ): Promise<string> {
    return this.commands.run(async () => {
      const workspace = this.commands.active();
      this.commands.assertWritable(workspace);
      validateImportedImage(png);
      const note = await workspacePath(workspace.path, notePath, 'notes');
      if (!(await fileInfo(note))?.isFile())
        throw new Error(`Note not found: ${notePath}`);
      const stem =
        basename(name, extname(name))
          .replace(/[^a-z0-9_-]+/gi, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 80) || 'image';
      const path = `notes/assets/${stem}-${randomUUID()}.png`;
      await this.commands.commit(
        workspace,
        new WorkspaceDraft(workspace),
        [
          {
            path: await workspacePath(workspace.path, path, 'assets'),
            content: png,
          },
        ],
        { mutations: [{ type: 'note:imageImported', path }] },
      );
      return path;
    });
  }

  private async initializeNoteIdentity(
    workspace: OpenWorkspace,
    path: string,
    content: string,
  ) {
    const notes = this.current(workspace) ?? (await this.list(workspace));
    const reserved =
      notes.some(
        (note) =>
          note.linkId === path || note.links?.some((link) => link.id === path),
      ) ||
      workspace.data.sources.some((source) =>
        source.highlights.some(
          ({ annotation }) =>
            annotation?.includes('#note:') &&
            annotationLinks(annotation).some(({ link }) => link.id === path),
        ),
      );
    // Avoid reusing an identity that belongs to a moved or deleted note.
    return reserved ? withNoteIdentity(content, randomUUID()) : content;
  }

  private writeNoteFile(
    path: string,
    content: string,
    create: boolean,
    collectionId?: string,
    workspaceId?: string,
  ): Promise<NoteSummary> {
    return this.commands.run(async () => {
      const workspace = this.commands.active(workspaceId);
      const text = create
        ? await this.initializeNoteIdentity(workspace, path, content)
        : content;
      await this.writeDocument(workspace, path, text, create, collectionId);
      return this.cached(workspace, path) ?? this.summary(workspace, path);
    });
  }

  createNote(
    path: string,
    content = '',
    collectionId?: string,
    workspaceId?: string,
  ) {
    return this.writeNoteFile(path, content, true, collectionId, workspaceId);
  }

  writeNote(path: string, content: string, workspaceId?: string) {
    return this.writeNoteFile(path, content, false, undefined, workspaceId);
  }

  appendNote(
    path: string,
    addition: string,
    workspaceId?: string,
  ): Promise<NoteSummary> {
    return this.commands.run(async () => {
      const workspace = this.commands.active(workspaceId);
      this.commands.assertWritable(workspace);
      const trimmedAddition = addition.trim();
      if (!trimmedAddition) {
        throw new Error('Content to append cannot be empty.');
      }
      return withRecoveredWorkspaceFiles(workspace.path, async () => {
        const absolute = await workspacePath(workspace.path, path, 'notes');
        if (!(await fileInfo(absolute))?.isFile()) {
          throw new Error(`File not found: ${path}`);
        }
        const existing = await readFile(absolute, 'utf8');
        const separator = existing.trimEnd().length ? '\n\n' : '';
        const content = `${existing.trimEnd()}${separator}${trimmedAddition}\n`;
        await this.writeDocument(workspace, path, content, false);
        return this.cached(workspace, path) ?? this.summary(workspace, path);
      });
    });
  }

  updateNoteCollections(
    path: string,
    collectionIds: string[],
    workspaceId?: string,
  ): Promise<NoteSummary> {
    return this.commands.run(async () => {
      const workspace = this.commands.active(workspaceId);
      this.commands.assertWritable(workspace);
      const absolute = await workspacePath(
        workspace.path,
        path,
        notePathKind(path),
      );
      if (!(await fileInfo(absolute)))
        throw new Error(`Note not found: ${path}`);
      const draft = new WorkspaceDraft(workspace);
      const { data } = draft;
      const validIds = validateNoteCollectionIds(data, collectionIds);
      if (validIds.length) data.noteCollectionIds[path] = validIds;
      else delete data.noteCollectionIds[path];
      await this.commands.commit(workspace, draft, [], {
        mutations: [
          {
            type: 'note:collectionsUpdated',
            path,
            collectionIds: [...validIds],
          },
        ],
      });
      return this.summary(workspace, path);
    });
  }

  private async moveNote(
    workspace: OpenWorkspace,
    path: string,
    newPath?: string,
  ) {
    this.commands.assertWritable(workspace);
    const kind = notePathKind(path);
    const absolute = await workspacePath(workspace.path, path, kind);
    if (!(await fileInfo(absolute))) {
      throw new Error(`File not found: ${path}`);
    }
    const files: FileChange[] = [{ path: absolute }];
    let content: string | undefined;
    if (newPath !== undefined) {
      const destination = await workspacePath(workspace.path, newPath, kind);
      if (await fileInfo(destination))
        throw new Error(`File already exists: ${newPath}`);
      const raw = await readFile(absolute, 'utf8');
      content =
        kind === 'canvas'
          ? raw
          : withNoteIdentity(
              renameLeadingNoteHeading(
                raw,
                basename(path, extname(path)),
                basename(newPath, extname(newPath)),
              ),
              path,
            );
      files.push({ path: destination, content });
    }
    const draft = new WorkspaceDraft(workspace);
    const { data } = draft;
    if (Object.hasOwn(data.noteCollectionIds, path)) {
      const existingIds = data.noteCollectionIds[path];
      delete data.noteCollectionIds[path];
      if (newPath !== undefined && existingIds.length)
        data.noteCollectionIds[newPath] = existingIds;
    }
    await this.commands.commit(workspace, draft, files, {
      mutations:
        newPath !== undefined && content !== undefined
          ? [{ type: 'note:moved', path, newPath, content }]
          : [{ type: 'note:deleted', path }],
    });
    this.commands.notifyNote(workspace, path, null);
    if (newPath !== undefined && content !== undefined)
      this.commands.notifyNote(workspace, newPath, content);
  }

  renameNote(path: string, newPath: string): Promise<NoteSummary> {
    return this.commands.run(async () => {
      const workspace = this.commands.active();
      await this.moveNote(workspace, path, newPath);
      return this.summary(workspace, newPath);
    });
  }

  deleteNote(path: string): Promise<void> {
    return this.commands.run(() => this.moveNote(this.commands.active(), path));
  }

  resolveNotePath(path: string): Promise<string> {
    return this.commands.run(async () => {
      const absolute = await workspacePath(
        this.commands.active().path,
        path,
        notePathKind(path),
      );
      if (!(await fileInfo(absolute))?.isFile())
        throw new Error(`Note not found: ${path}`);
      return absolute;
    });
  }

  private async writeDocument(
    workspace: OpenWorkspace,
    path: string,
    content: string,
    create: boolean,
    collectionId?: string,
  ) {
    this.commands.assertWritable(workspace);
    const absolute = await workspacePath(workspace.path, path, 'notes');
    const exists = Boolean(await fileInfo(absolute));
    if (create === exists)
      throw new Error(
        create ? `File already exists: ${path}` : `File not found: ${path}`,
      );
    if (create && collectionId)
      validateNoteCollectionId(workspace.data, collectionId);
    const files = [{ path: absolute, content }];
    const draft = new WorkspaceDraft(workspace);
    let collectionIds: string[] | undefined;
    if (create && collectionId) {
      collectionIds = [collectionId];
      draft.data.noteCollectionIds[path] = collectionIds;
    }
    await this.commands.commit(workspace, draft, files, {
      mutations: [
        { type: 'note:written', path, content, created: create, collectionIds },
      ],
    });
    this.commands.notifyNote(workspace, path, content);
  }
}

function rewriteMergedSourceLinks(
  text: string,
  workspaceId: string,
  duplicate: Pick<SourceItem, 'id' | 'citekey'>,
  target: Pick<SourceItem, 'id' | 'citekey'>,
  highlightIds: ReadonlyMap<string, string>,
): string {
  if (duplicate.id === target.id) return text;
  let body = text;
  for (const embed of scanHighlightEmbeds(body).reverse()) {
    const replacement = highlightIds.get(embed.id);
    if (replacement && replacement !== embed.id)
      body =
        body.slice(0, embed.start) +
        formatHighlightEmbed(replacement) +
        body.slice(embed.end);
  }
  body = body.replace(/ziegel:\/\/source\/[^\s<>"')]+/gi, (link) => {
    const parsed = parseZiegelUrl(link);
    if (
      parsed?.sourceId !== duplicate.id ||
      (parsed.workspaceId && parsed.workspaceId !== workspaceId)
    )
      return link;
    return buildSourceLink(target.id, {
      workspaceId: parsed.workspaceId,
      page: parsed.page,
      attachmentSha256: parsed.attachmentSha256,
      highlightId: parsed.highlightId
        ? (highlightIds.get(parsed.highlightId) ?? parsed.highlightId)
        : undefined,
    });
  });
  return body;
}

export async function planCitationNotes(
  workspace: OpenWorkspace,
  target: SourceItem,
  duplicate: SourceItem,
  highlightIds: Map<string, string>,
  sources: ReadonlyMap<string, SourceItem>,
) {
  const workspaceId = workspace.data.meta.id;
  const planned: Array<{ path: string; content: string }> = [];
  for (const notePath of await listFiles(workspace.path, 'notes', false)) {
    const absolute = await workspacePath(workspace.path, notePath, 'notes');
    const existing = await readIfPresent(absolute);
    if (existing === undefined) continue;
    const header = noteIdentityHeader(existing);
    const body = existing.slice(header.length);
    const rewritten =
      header +
      rewriteMarkdownCitations(
        rewriteMergedSourceLinks(
          body,
          workspaceId,
          duplicate,
          target,
          highlightIds,
        ),
        duplicate.citekey,
        target.citekey,
        sources,
      );
    if (rewritten !== existing) {
      planned.push({ path: notePath, content: rewritten });
    }
  }
  return planned;
}
