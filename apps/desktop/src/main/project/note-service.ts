import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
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
  type ProjectData,
  parseZiegelUrl,
  type SourceItem,
  scanHighlightEmbeds,
} from '@ziegel/shared';
import { rewriteMarkdownCitations } from '../../shared/citation-rewrite';
import { renameLeadingNoteHeading } from '../../shared/note-heading';
import type { FileChange } from '../project-files';
import {
  fileInfo,
  projectPath,
  withRecoveredProjectFiles,
} from '../project-files';
import { validateImportedImage } from './attachment-store';
import {
  mapWithConcurrency,
  type OpenProject,
  type ProjectCommands,
  ProjectDraft,
  readIfPresent,
} from './project-store';

export async function listFiles(
  root: string,
  prefix = 'notes',
): Promise<string[]> {
  const info = await fileInfo(join(root, prefix));
  if (!info?.isDirectory()) return [];
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.ziegel-')) continue;
    const path = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(root, path)));
    } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
      files.push(path);
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

function sortedUniqueIds(ids: string[]) {
  return [...new Set(ids)].sort();
}

function validateNoteCollectionId(project: ProjectData, id: string) {
  if (!project.noteCollections.some((entry) => entry.id === id)) {
    throw new Error('Collection not found.');
  }
}

function validateNoteCollectionIds(
  project: ProjectData,
  collectionIds: string[],
): string[] {
  if (!Array.isArray(collectionIds))
    throw new Error('Collections must be an array.');
  for (const id of collectionIds) validateNoteCollectionId(project, id);
  return sortedUniqueIds(collectionIds);
}

export class NoteService {
  constructor(private readonly commands: ProjectCommands) {}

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

  reset(project?: OpenProject) {
    this.root = project?.path;
    this.content.clear();
    this.summaries.clear();
  }

  forget(path: string) {
    this.content.delete(path);
    this.summaries.delete(path);
  }

  current(project: OpenProject): NoteSummary[] | undefined {
    if (this.root === project.path)
      return [...this.summaries.values()].sort((a, b) =>
        a.path.localeCompare(b.path),
      );
  }

  cached(project: OpenProject, path: string) {
    return this.root === project.path ? this.summaries.get(path) : undefined;
  }

  async summary(
    project: OpenProject,
    path: string,
    content?: string,
    validNoteCollectionIds?: Set<string>,
  ): Promise<NoteSummary> {
    const absolute = await projectPath(project.path, path, 'notes');
    const info =
      content === undefined
        ? await fileInfo(absolute)
        : await fileInfo(absolute).catch(() => undefined);
    if (!info && content === undefined)
      throw new Error(`Note not found: ${path}`);
    const name = basename(path, extname(path));
    let cached =
      this.root === project.path ? this.content.get(path) : undefined;
    if (content !== undefined || !cached || cached.mtimeMs !== info?.mtimeMs) {
      const text = content ?? (await readFile(absolute, 'utf8'));
      cached = {
        mtimeMs: info?.mtimeMs ?? Date.now(),
        ...noteLinkSummary(text),
        title: noteHeading(text) ?? name,
        updatedAt: (info?.mtime ?? new Date()).toISOString(),
      };
      if (this.root === project.path) this.content.set(path, cached);
    }
    const noteCollectionIds =
      validNoteCollectionIds ??
      new Set(project.data.noteCollections.map(({ id }) => id));
    const collectionIds = sortedUniqueIds(
      (project.data.noteCollectionIds[path] ?? []).filter((id) =>
        noteCollectionIds.has(id),
      ),
    );
    const summary = {
      path,
      name,
      title: cached.title,
      ...(cached.linkId ? { linkId: cached.linkId } : {}),
      ...(cached.links?.length ? { links: cached.links } : {}),
      ...(cached.highlightIds?.length
        ? { highlightIds: cached.highlightIds }
        : {}),
      updatedAt: cached.updatedAt,
      collectionIds,
    };
    if (this.root === project.path) this.summaries.set(path, summary);
    return summary;
  }

  async list(project: OpenProject, cache = true) {
    if (cache && this.root !== project.path) this.reset(project);
    const paths = await listFiles(project.path);
    if (this.root === project.path) {
      const existing = new Set(paths);
      for (const path of this.content.keys()) {
        if (!existing.has(path)) this.forget(path);
      }
    }
    const validNoteCollectionIds = new Set(
      project.data.noteCollections.map(({ id }) => id),
    );
    return mapWithConcurrency(paths, 32, (path) =>
      this.summary(project, path, undefined, validNoteCollectionIds),
    );
  }
  listNotes(): Promise<NoteSummary[]> {
    return this.commands.runRead(() => this.list(this.commands.active()));
  }

  readNote(path: string, projectId?: string) {
    return this.commands.runRead(async () =>
      readFile(
        await projectPath(this.commands.active(projectId).path, path, 'notes'),
        'utf8',
      ),
    );
  }

  readNoteImage(path: string): Promise<Uint8Array> {
    return this.commands.runRead(async () => {
      const absolute = await projectPath(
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
      const project = this.commands.active();
      this.commands.assertWritable(project);
      validateImportedImage(png);
      const note = await projectPath(project.path, notePath, 'notes');
      if (!(await fileInfo(note))?.isFile())
        throw new Error(`Note not found: ${notePath}`);
      const stem =
        basename(name, extname(name))
          .replace(/[^a-z0-9_-]+/gi, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 80) || 'image';
      const path = `notes/assets/${stem}-${randomUUID()}.png`;
      await this.commands.commit(
        project,
        new ProjectDraft(project),
        [
          {
            path: await projectPath(project.path, path, 'assets'),
            content: png,
          },
        ],
        { mutations: [{ type: 'note:imageImported', path }] },
      );
      return path;
    });
  }

  private async initializeNoteIdentity(
    project: OpenProject,
    path: string,
    content: string,
  ) {
    const notes = this.current(project) ?? (await this.list(project));
    const reserved =
      notes.some(
        (note) =>
          note.linkId === path || note.links?.some((link) => link.id === path),
      ) ||
      project.data.sources.some((source) =>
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
    projectId?: string,
  ): Promise<NoteSummary> {
    return this.commands.run(async () => {
      const project = this.commands.active(projectId);
      const text = create
        ? await this.initializeNoteIdentity(project, path, content)
        : content;
      await this.writeDocument(project, path, text, create, collectionId);
      return this.cached(project, path) ?? this.summary(project, path);
    });
  }

  createNote(
    path: string,
    content = '',
    collectionId?: string,
    projectId?: string,
  ) {
    return this.writeNoteFile(path, content, true, collectionId, projectId);
  }

  writeNote(path: string, content: string, projectId?: string) {
    return this.writeNoteFile(path, content, false, undefined, projectId);
  }

  appendNote(
    path: string,
    addition: string,
    projectId?: string,
  ): Promise<NoteSummary> {
    return this.commands.run(async () => {
      const project = this.commands.active(projectId);
      this.commands.assertWritable(project);
      const trimmedAddition = addition.trim();
      if (!trimmedAddition) {
        throw new Error('Content to append cannot be empty.');
      }
      return withRecoveredProjectFiles(project.path, async () => {
        const absolute = await projectPath(project.path, path, 'notes');
        if (!(await fileInfo(absolute))?.isFile()) {
          throw new Error(`File not found: ${path}`);
        }
        const existing = await readFile(absolute, 'utf8');
        const separator = existing.trimEnd().length ? '\n\n' : '';
        const content = `${existing.trimEnd()}${separator}${trimmedAddition}\n`;
        await this.writeDocument(project, path, content, false);
        return this.cached(project, path) ?? this.summary(project, path);
      });
    });
  }

  updateNoteCollections(
    path: string,
    collectionIds: string[],
    projectId?: string,
  ): Promise<NoteSummary> {
    return this.commands.run(async () => {
      const project = this.commands.active(projectId);
      this.commands.assertWritable(project);
      const absolute = await projectPath(project.path, path, 'notes');
      if (!(await fileInfo(absolute)))
        throw new Error(`Note not found: ${path}`);
      const draft = new ProjectDraft(project);
      const { data } = draft;
      const validIds = validateNoteCollectionIds(data, collectionIds);
      if (validIds.length) data.noteCollectionIds[path] = validIds;
      else delete data.noteCollectionIds[path];
      await this.commands.commit(project, draft, [], {
        mutations: [
          {
            type: 'note:collectionsUpdated',
            path,
            collectionIds: [...validIds],
          },
        ],
      });
      return this.summary(project, path);
    });
  }

  private async moveNote(project: OpenProject, path: string, newPath?: string) {
    this.commands.assertWritable(project);
    const absolute = await projectPath(project.path, path, 'notes');
    if (!(await fileInfo(absolute))) {
      throw new Error(`File not found: ${path}`);
    }
    const files: FileChange[] = [{ path: absolute }];
    let content: string | undefined;
    if (newPath !== undefined) {
      const destination = await projectPath(project.path, newPath, 'notes');
      if (await fileInfo(destination))
        throw new Error(`File already exists: ${newPath}`);
      content = withNoteIdentity(
        renameLeadingNoteHeading(
          await readFile(absolute, 'utf8'),
          basename(path, extname(path)),
          basename(newPath, extname(newPath)),
        ),
        path,
      );
      files.push({ path: destination, content });
    }
    const draft = new ProjectDraft(project);
    const { data } = draft;
    if (Object.hasOwn(data.noteCollectionIds, path)) {
      const existingIds = data.noteCollectionIds[path];
      delete data.noteCollectionIds[path];
      if (newPath !== undefined && existingIds.length)
        data.noteCollectionIds[newPath] = existingIds;
    }
    await this.commands.commit(project, draft, files, {
      mutations:
        newPath !== undefined && content !== undefined
          ? [{ type: 'note:moved', path, newPath, content }]
          : [{ type: 'note:deleted', path }],
    });
    this.commands.notifyNote(project, path, null);
    if (newPath !== undefined && content !== undefined)
      this.commands.notifyNote(project, newPath, content);
  }

  renameNote(path: string, newPath: string): Promise<NoteSummary> {
    return this.commands.run(async () => {
      const project = this.commands.active();
      await this.moveNote(project, path, newPath);
      return this.summary(project, newPath);
    });
  }

  deleteNote(path: string): Promise<void> {
    return this.commands.run(() => this.moveNote(this.commands.active(), path));
  }

  resolveNotePath(path: string): Promise<string> {
    return this.commands.run(async () => {
      const absolute = await projectPath(
        this.commands.active().path,
        path,
        'notes',
      );
      if (!(await fileInfo(absolute))?.isFile())
        throw new Error(`Note not found: ${path}`);
      return absolute;
    });
  }

  private async writeDocument(
    project: OpenProject,
    path: string,
    content: string,
    create: boolean,
    collectionId?: string,
  ) {
    this.commands.assertWritable(project);
    const absolute = await projectPath(project.path, path, 'notes');
    const exists = Boolean(await fileInfo(absolute));
    if (create === exists)
      throw new Error(
        create ? `File already exists: ${path}` : `File not found: ${path}`,
      );
    if (create && collectionId)
      validateNoteCollectionId(project.data, collectionId);
    const files = [{ path: absolute, content }];
    const draft = new ProjectDraft(project);
    let collectionIds: string[] | undefined;
    if (create && collectionId) {
      collectionIds = [collectionId];
      draft.data.noteCollectionIds[path] = collectionIds;
    }
    await this.commands.commit(project, draft, files, {
      mutations: [
        { type: 'note:written', path, content, created: create, collectionIds },
      ],
    });
    this.commands.notifyNote(project, path, content);
  }
}

function rewriteMergedSourceLinks(
  text: string,
  projectId: string,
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
      (parsed.projectId && parsed.projectId !== projectId)
    )
      return link;
    return buildSourceLink(target.id, {
      projectId: parsed.projectId,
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
  project: OpenProject,
  target: SourceItem,
  duplicate: SourceItem,
  highlightIds: Map<string, string>,
  sources: ReadonlyMap<string, SourceItem>,
) {
  const projectId = project.data.meta.id;
  const planned: Array<{ path: string; content: string }> = [];
  for (const notePath of await listFiles(project.path)) {
    const absolute = await projectPath(project.path, notePath, 'notes');
    const existing = await readIfPresent(absolute);
    if (existing === undefined) continue;
    const header = noteIdentityHeader(existing);
    const body = existing.slice(header.length);
    const rewritten =
      header +
      rewriteMarkdownCitations(
        rewriteMergedSourceLinks(
          body,
          projectId,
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
