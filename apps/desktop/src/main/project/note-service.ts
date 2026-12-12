import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, extname, join, posix } from 'node:path';
import {
  buildSourceLink,
  createSourceNoteTemplate,
  formatHighlightEmbed,
  type HighlightInsertionOrder,
  type NoteSummary,
  type ProjectData,
  parseZiegelUrl,
  removeHighlightFromMarkdown,
  type SourceHighlight,
  type SourceItem,
  scanHighlightEmbeds,
  shouldSyncHighlightToNote,
  syncSourceNoteMetadata,
  upsertHighlightInMarkdown,
} from '@ziegel/shared';
import { rewriteMarkdownCitations } from '../../shared/citation-rewrite';
import type {
  ClipFigureResult,
  HighlightIdentity,
  HighlightInput,
  HighlightUpdateFields,
} from '../../shared/ipc';
import { renameLeadingNoteHeading } from '../../shared/note-heading';
import {
  annotationLinks,
  noteIdentityHeader,
  noteLinkSummary,
  withNoteIdentity,
} from '../../shared/note-links';
import type { FileChange } from '../project-files';
import { fileInfo, projectPath } from '../project-files';
import { validateImportedImage } from './attachment-store';
import {
  findById,
  mapWithConcurrency,
  now,
  type OpenProject,
  type ProjectCommands,
  ProjectDraft,
  readIfPresent,
  safeFilenameStem,
} from './project-store';
import { validateHighlight } from './source-service';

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
  private linked = new Map<string, SourceItem>();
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
    this.linked.clear();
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

  relink(path: string, source?: SourceItem) {
    if (source) this.linked.set(path, source);
    else this.linked.delete(path);
  }

  async summary(
    project: OpenProject,
    path: string,
    content?: string,
    sourcesByNotePath?: Map<string, SourceItem>,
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
        title: /^#[ \t]+(.+)$/m.exec(text)?.[1].trim() ?? name,
        updatedAt: (info?.mtime ?? new Date()).toISOString(),
      };
      if (this.root === project.path) this.content.set(path, cached);
    }
    const linkedSource = sourcesByNotePath
      ? sourcesByNotePath.get(path)
      : this.linked.get(path);
    const noteCollectionIds =
      validNoteCollectionIds ??
      new Set(project.data.noteCollections.map(({ id }) => id));
    const collectionIds = linkedSource
      ? []
      : sortedUniqueIds(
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
      sourceId: linkedSource?.id,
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
    const sourcesByNotePath = new Map<string, SourceItem>();
    for (const source of project.data.sources) {
      if (source.notePath && !sourcesByNotePath.has(source.notePath))
        sourcesByNotePath.set(source.notePath, source);
    }
    if (cache) this.linked = sourcesByNotePath;
    const validNoteCollectionIds = new Set(
      project.data.noteCollections.map(({ id }) => id),
    );
    return mapWithConcurrency(paths, 32, (path) =>
      this.summary(
        project,
        path,
        undefined,
        sourcesByNotePath,
        validNoteCollectionIds,
      ),
    );
  }
  ensureLinkedNote(
    sourceId: string,
  ): Promise<{ path: string; source: SourceItem }> {
    return this.commands.run(() =>
      this.saveLinkedNote(this.commands.active(), sourceId),
    );
  }

  appendSourceFigure(
    sourceId: string,
    png: Uint8Array,
    slug: string,
    figureBlock: (source: SourceItem, link: string) => string,
  ): Promise<ClipFigureResult> {
    return this.commands.run(async () => {
      const { path, imagePath } = await this.saveLinkedNote(
        this.commands.active(),
        sourceId,
        { png, slug, figureBlock },
      );
      if (!imagePath) throw new Error('Figure image path is missing.');
      return { notePath: path, imagePath };
    });
  }

  private async resolveLinkedNotePath(
    project: OpenProject,
    data: ProjectData,
    source: SourceItem,
  ): Promise<{ relative: string; absolute: string }> {
    if (source.notePath) {
      return {
        relative: source.notePath,
        absolute: await projectPath(project.path, source.notePath, 'notes'),
      };
    }
    const stem = safeFilenameStem(source.citekey, source.id.slice(0, 8));
    const occupied = new Set(
      (await listFiles(project.path)).map((entry) => entry.toLowerCase()),
    );
    for (const entry of data.sources) {
      if (entry.notePath) occupied.add(entry.notePath.toLowerCase());
    }
    for (let attempt = 0; ; attempt++) {
      const relative =
        attempt === 0 ? `notes/${stem}.md` : `notes/${stem}-${attempt + 1}.md`;
      if (
        occupied.has(relative.toLowerCase()) ||
        (await fileInfo(join(project.path, relative)))
      ) {
        continue;
      }
      const absolute = await projectPath(project.path, relative, 'notes');
      return { relative, absolute };
    }
  }

  private async saveLinkedNote(
    project: OpenProject,
    sourceId: string,
    figure?: {
      png: Uint8Array;
      slug: string;
      figureBlock: (source: SourceItem, link: string) => string;
    },
  ) {
    const draft = new ProjectDraft(project);
    const { data } = draft;
    const source = draft.update(findById(data.sources, sourceId, 'Source'));
    const { relative, absolute: path } = await this.resolveLinkedNotePath(
      project,
      data,
      source,
    );
    const existing = await readIfPresent(path);
    if (!figure && existing !== undefined && source.notePath === relative)
      return { path: relative, source };
    this.commands.assertWritable(project);

    const files: FileChange[] = [];
    const insertionOrder =
      existing === undefined
        ? await this.commands.highlightInsertionOrder()
        : undefined;
    let content =
      existing ??
      source.highlights.reduce(
        (markdown, highlight) =>
          shouldSyncHighlightToNote(highlight)
            ? upsertHighlightInMarkdown(markdown, source, highlight, {
                insertionOrder,
              })
            : markdown,
        createSourceNoteTemplate(source),
      );
    let imagePath: string | undefined;
    if (figure) {
      const citekey = source.citekey
        .replace(/[^a-z0-9_-]+/gi, '-')
        .slice(0, 80);
      imagePath = `notes/assets/${citekey}-${figure.slug}-${randomUUID().slice(0, 8)}.png`;
      const asset = await projectPath(project.path, imagePath, 'assets');
      await mkdir(dirname(asset), { recursive: true });
      files.push({ path: asset, content: figure.png });
      const link = posix.relative(posix.dirname(relative), imagePath);
      content = `${content.trimEnd()}\n\n${figure.figureBlock(source, link)}\n`;
    }
    if (existing === undefined)
      content = await this.initializeNoteIdentity(project, relative, content);
    if (content !== existing) files.push({ path, content });
    source.notePath = relative;
    delete data.noteCollectionIds[relative];
    source.updatedAt = now();
    await this.commands.commit(project, draft, files, {
      mutations:
        content !== existing
          ? [
              {
                type: 'note:written',
                path: relative,
                content,
                created: existing === undefined,
                assetPath: imagePath,
                linkedSourceId: source.id,
              },
            ]
          : [],
    });
    if (content !== existing)
      this.commands.notifyNote(project, relative, content);
    return { path: relative, source, imagePath };
  }

  private editHighlight<T>(
    sourceId: string,
    edit: (source: SourceItem) => {
      highlight: SourceHighlight;
      result: T;
      created?: boolean;
      removed?: boolean;
      insertInNote?: boolean;
    },
  ): Promise<T> {
    return this.commands.run(async () => {
      const project = this.commands.active();
      this.commands.assertWritable(project);
      const draft = new ProjectDraft(project);
      const { data } = draft;
      const source = draft.update(findById(data.sources, sourceId, 'Source'));
      const {
        highlight,
        result,
        created = false,
        removed,
        insertInNote = created,
      } = edit(source);
      const syncToNote = shouldSyncHighlightToNote(highlight);
      const targetNote =
        (removed && source.notePath) || (insertInNote && syncToNote)
          ? await this.resolveLinkedNotePath(project, data, source)
          : undefined;
      const previous = targetNote
        ? await readIfPresent(targetNote.absolute)
        : undefined;
      let noteCreated = false;
      let noteTouched = false;
      let content = previous;
      let insertionOrder: HighlightInsertionOrder | undefined;
      if (removed) {
        if (previous !== undefined) {
          content = removeHighlightFromMarkdown(previous, highlight.id);
          noteTouched = content !== previous;
        }
      } else if (insertInNote && syncToNote && targetNote) {
        noteCreated = previous === undefined;
        insertionOrder = await this.commands.highlightInsertionOrder();
        let nextContent = previous ?? createSourceNoteTemplate(source);
        nextContent = upsertHighlightInMarkdown(
          nextContent,
          source,
          highlight,
          {
            insertionOrder,
          },
        );
        if (noteCreated) {
          for (const entry of source.highlights) {
            if (entry.id !== highlight.id && shouldSyncHighlightToNote(entry))
              nextContent = upsertHighlightInMarkdown(
                nextContent,
                source,
                entry,
                { insertionOrder },
              );
          }
        }
        content = noteCreated
          ? await this.initializeNoteIdentity(
              project,
              targetNote.relative,
              nextContent,
            )
          : nextContent;
        noteTouched = content !== previous || noteCreated;
        source.notePath = targetNote.relative;
        delete data.noteCollectionIds[targetNote.relative];
      }
      source.updatedAt = now();
      const files =
        targetNote && noteTouched && content !== undefined
          ? [{ path: targetNote.absolute, content }]
          : [];
      const noteEvent =
        targetNote && noteTouched && content !== undefined
          ? { notePath: targetNote.relative, noteContent: content, noteCreated }
          : removed && targetNote
            ? { notePath: targetNote.relative }
            : {};
      await this.commands.commit(project, draft, files, {
        mutations: [
          removed
            ? {
                type: 'highlight:deleted',
                sourceId,
                highlightId: highlight.id,
                ...noteEvent,
              }
            : {
                type: 'highlight:upserted',
                sourceId,
                highlight: structuredClone(highlight),
                created: insertInNote,
                insertionOrder,
                ...noteEvent,
              },
        ],
      });
      if (targetNote && files.length && content !== undefined) {
        const emitted = (await readIfPresent(targetNote.absolute)) ?? content;
        this.commands.notifyNote(project, targetNote.relative, emitted);
      }
      return structuredClone(result);
    });
  }

  addHighlight(
    sourceId: string,
    input: HighlightInput,
    restore?: HighlightIdentity,
  ): Promise<SourceHighlight> {
    return this.editHighlight(sourceId, (source) => {
      if (
        restore &&
        (typeof restore.id !== 'string' ||
          !/^[\w-]+$/.test(restore.id) ||
          !Number.isFinite(Date.parse(restore.createdAt)) ||
          source.highlights.some(({ id }) => id === restore.id))
      ) {
        throw new Error('Could not restore the highlight identity.');
      }
      if (!restore) {
        if (!source.attachment) {
          throw new Error('Cannot create a highlight without an attachment.');
        }
        if (
          source.attachment.sha256 !== input.attachmentSha256 ||
          source.attachment.kind !== input.anchor.kind
        ) {
          throw new Error(
            'The attachment changed before the highlight was saved.',
          );
        }
      }
      const timestamp = now();
      const highlight: SourceHighlight = {
        ...input,
        id: restore?.id ?? randomUUID(),
        sourceId,
        createdAt: restore?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      validateHighlight(highlight, source);
      source.highlights.push(highlight);
      return { highlight, result: highlight, created: true };
    });
  }

  updateHighlight(
    sourceId: string,
    id: string,
    changes: HighlightUpdateFields,
  ): Promise<SourceHighlight> {
    return this.editHighlight(sourceId, (source) => {
      const highlight = findById(source.highlights, id, 'Highlight');
      const wasSynced = shouldSyncHighlightToNote(highlight);
      const { text, annotation, section, color } = {
        ...highlight,
        ...changes,
      };
      Object.assign(highlight, {
        text,
        annotation,
        section,
        color,
        updatedAt: now(),
      });
      if (
        Object.hasOwn(changes, 'annotation') &&
        changes.annotation === undefined
      ) {
        delete highlight.annotation;
      }
      if (Object.hasOwn(changes, 'section') && changes.section === undefined) {
        delete highlight.section;
      }
      validateHighlight(highlight, source);
      return {
        highlight,
        result: highlight,
        insertInNote: !wasSynced && shouldSyncHighlightToNote(highlight),
      };
    });
  }

  deleteHighlight(sourceId: string, id: string): Promise<void> {
    return this.editHighlight(sourceId, (source) => {
      const highlight = findById(source.highlights, id, 'Highlight');
      source.highlights = source.highlights.filter((entry) => entry.id !== id);
      return { highlight, result: undefined, removed: true };
    });
  }

  listNotes(): Promise<NoteSummary[]> {
    return this.commands.run(() => this.list(this.commands.active()));
  }

  readNote(path: string) {
    return this.commands.run(async () =>
      readFile(
        await projectPath(this.commands.active().path, path, 'notes'),
        'utf8',
      ),
    );
  }

  readNoteImage(path: string): Promise<Uint8Array> {
    return this.commands.run(async () => {
      const absolute = await projectPath(
        this.commands.active().path,
        path,
        'assets',
      );
      return new Uint8Array(await readFile(absolute));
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
  ): Promise<NoteSummary> {
    return this.commands.run(async () => {
      const project = this.commands.active();
      const text = create
        ? await this.initializeNoteIdentity(project, path, content)
        : content;
      await this.writeDocument(project, path, text, create, collectionId);
      return this.cached(project, path) ?? this.summary(project, path);
    });
  }

  createNote(path: string, content = '', collectionId?: string) {
    return this.writeNoteFile(path, content, true, collectionId);
  }

  writeNote(path: string, content: string) {
    return this.writeNoteFile(path, content, false);
  }

  updateNoteCollections(
    path: string,
    collectionIds: string[],
  ): Promise<NoteSummary> {
    return this.commands.run(async () => {
      const project = this.commands.active();
      this.commands.assertWritable(project);
      const absolute = await projectPath(project.path, path, 'notes');
      if (!(await fileInfo(absolute)))
        throw new Error(`Note not found: ${path}`);
      const draft = new ProjectDraft(project);
      const { data } = draft;
      if (data.sources.some((source) => source.notePath === path)) {
        throw new Error('Linked notes cannot be assigned to note collections.');
      }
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
    const exists = Boolean(await fileInfo(absolute));
    const hasLinkedSource = project.data.sources.some(
      (source) => source.notePath === path,
    );
    if (!exists && (newPath !== undefined || !hasLinkedSource)) {
      throw new Error(`File not found: ${path}`);
    }
    const files: FileChange[] = exists ? [{ path: absolute }] : [];
    let content: string | undefined;
    if (newPath !== undefined) {
      if (
        project.data.sources.some(
          (source) =>
            source.notePath !== path &&
            source.notePath?.toLowerCase() === newPath.toLowerCase(),
        )
      ) {
        throw new Error(`Note path is already linked to a source: ${newPath}`);
      }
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
    for (const original of data.sources) {
      if (original.notePath === path) {
        const source = draft.update(original);
        if (newPath === undefined) delete source.notePath;
        else source.notePath = newPath;
      }
    }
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
    if (
      create &&
      project.data.sources.some(
        (source) => source.notePath?.toLowerCase() === path.toLowerCase(),
      )
    ) {
      throw new Error(`Note path is already linked to a source: ${path}`);
    }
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
      highlightId: parsed.highlightId
        ? (highlightIds.get(parsed.highlightId) ?? parsed.highlightId)
        : undefined,
    });
  });
  return rewriteMarkdownCitations(body, duplicate.citekey, target.citekey);
}

export async function planMergedNotes(
  project: OpenProject,
  target: SourceItem,
  previous: SourceItem,
  duplicate: SourceItem,
  highlightIds: Map<string, string>,
) {
  const projectId = project.data.meta.id;
  const primary = target.notePath;
  const primaryText = primary
    ? await readIfPresent(await projectPath(project.path, primary, 'notes'))
    : undefined;
  const identity =
    primaryText === undefined ? '' : noteIdentityHeader(primaryText);
  const primaryUpdated =
    primaryText === undefined
      ? undefined
      : identity +
        rewriteMergedSourceLinks(
          syncSourceNoteMetadata(
            primaryText.slice(identity.length),
            previous,
            target,
          ),
          projectId,
          duplicate,
          target,
          highlightIds,
        );
  const secondary = duplicate.notePath;
  const handled = new Set<string>();
  const planned: Array<{ path: string; content: string; created: boolean }> =
    [];

  if (secondary) {
    target.notePath ??= secondary;
    const secondaryText =
      primary === secondary
        ? primaryUpdated
        : await readIfPresent(
            await projectPath(project.path, secondary, 'notes'),
          );
    if (secondaryText !== undefined) {
      const header = noteIdentityHeader(secondaryText);
      const body = rewriteMergedSourceLinks(
        syncSourceNoteMetadata(
          secondaryText.slice(header.length),
          duplicate,
          target,
        ),
        projectId,
        duplicate,
        target,
        highlightIds,
      );
      const retained = {
        path: secondary,
        content: header + body,
        created: false,
      };
      handled.add(secondary);
      if (!primary || primary === secondary) {
        planned.push(retained);
      } else if (primaryUpdated === undefined) {
        target.notePath = secondary;
        planned.push(retained);
      } else {
        const rebased = body.replace(
          /\]\((<?)([^\s)>]+)(>?)/g,
          (match, left, href, right) => {
            if (/^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(href)) return match;
            const destination = posix.join(posix.dirname(secondary), href);
            return `](${left}${posix.relative(posix.dirname(primary), destination)}${right}`;
          },
        );
        // Keep the secondary note addressable by its original note identity.
        planned.push(retained, {
          path: primary,
          content: `${primaryUpdated.trimEnd()}\n\n${rebased.trim()}\n`,
          created: false,
        });
        handled.add(primary);
      }
    }
  }

  if (
    primary &&
    !handled.has(primary) &&
    primaryUpdated !== undefined &&
    primaryUpdated !== primaryText
  ) {
    planned.push({ path: primary, content: primaryUpdated, created: false });
    handled.add(primary);
  }
  if (primary) handled.add(primary);

  for (const notePath of await listFiles(project.path)) {
    if (handled.has(notePath)) continue;
    const absolute = await projectPath(project.path, notePath, 'notes');
    const existing = await readIfPresent(absolute);
    if (existing === undefined) continue;
    const header = noteIdentityHeader(existing);
    const body = existing.slice(header.length);
    const rewritten =
      header +
      rewriteMergedSourceLinks(
        body,
        projectId,
        duplicate,
        target,
        highlightIds,
      );
    if (rewritten !== existing) {
      planned.push({ path: notePath, content: rewritten, created: false });
    }
  }
  return planned;
}
