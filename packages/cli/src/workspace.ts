import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  type Collection,
  isSmartCollection,
  isSourceAuthor,
  isValidCitekey,
  isValidCollectionList,
  isValidSourceHighlight,
  LOCAL_READ_KEY,
  type NoteSummary,
  optionalSourceTextFields,
  type SemanticPdfIndex,
  type SourceHighlight,
  type SourceItem,
  sourceAttachment,
  sourceTypeLabels,
  type WorkspaceData,
} from '@ziegel/shared/cli';
import {
  recoverWorkspaceFiles,
  workspacePath,
} from '@ziegel/shared/workspace-files';
import { BridgeClient, type BridgeProbeResult, probeBridge } from './bridge';
import {
  type BridgeConfig,
  CliError,
  type CliHighlightInput,
  type CliHighlightUpdateFields,
  type CliLibraryAction,
  type CliSourceUpdateFields,
  type ExecutionMode,
  type GlobalOptions,
} from './types';
import {
  acquireWorkspaceLock,
  appendNoteToDisk,
  assertStandaloneWorkspaceWritable,
  canonicalWorkspaceRoot,
  findNearestWorkspaceRoot,
  listNotesFromDisk,
  normalizeReadBy,
  planCitekeyChange,
  readCachedPdfIndex,
  readNoteFromDisk,
  readWorkspaceFromDisk,
  saveChanges,
  sortedUnique,
  writeBibliographyFile,
  writeNoteToDisk,
} from './workspace-fs';

function sameCanonicalPath(a: string, b: string): boolean {
  return process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

export class Workspace {
  private constructor(
    readonly mode: ExecutionMode,
    readonly workspacePath: string,
    private readonly data: WorkspaceData,
    private readonly notes?: NoteSummary[],
    readonly bridge?: BridgeClient,
    readonly bridgeConfig?: BridgeConfig,
    readonly forcedStandalone = false,
    readonly readActor: string | null = LOCAL_READ_KEY,
  ) {}

  get workspaceId() {
    return this.data.meta.id;
  }
  private releaseLock?: () => Promise<void>;

  async close() {
    await this.releaseLock?.();
    this.releaseLock = undefined;
  }

  static async open(
    options: GlobalOptions,
    cwd: string,
    env: Record<string, string | undefined>,
    writable = false,
  ): Promise<Workspace> {
    const explicitWorkspace = options.workspace ?? env.ZIEGEL_WORKSPACE?.trim();
    let targetRoot: string | undefined;
    if (explicitWorkspace) {
      targetRoot = await canonicalWorkspaceRoot(
        resolve(cwd, explicitWorkspace),
      );
    } else {
      targetRoot = await findNearestWorkspaceRoot(cwd);
    }

    const skipBridgeProbe = options.standalone && options.force;
    const probe: BridgeProbeResult | undefined = skipBridgeProbe
      ? undefined
      : await probeBridge({
          bridgeUrl: options.bridgeUrl,
          bridgeToken: options.bridgeToken,
          env,
        });

    const activeBridgePath = probe?.activeWorkspace?.path
      ? await realpath(probe.activeWorkspace.path).catch(
          () => probe.activeWorkspace?.path,
        )
      : undefined;

    const active = probe?.activeWorkspace;
    if (
      active &&
      activeBridgePath &&
      (!targetRoot || sameCanonicalPath(targetRoot, activeBridgePath))
    ) {
      if (!options.standalone)
        return new Workspace(
          'bridge',
          activeBridgePath,
          active.workspace,
          active.notes,
          new BridgeClient(probe.config, active.workspace.meta.id),
          probe.config,
          false,
          active.readActor !== undefined ? active.readActor : LOCAL_READ_KEY,
        );
      if (targetRoot && !options.force)
        throw new CliError(
          'Ziegel Desktop has this workspace open. Omit --standalone to use the bridge.',
          1,
          'OPEN_WORKSPACE_CONFLICT',
        );
    }
    if (!targetRoot)
      throw new CliError(
        'No Ziegel workspace found. Pass --workspace <path> or set ZIEGEL_WORKSPACE.',
        1,
        'WORKSPACE_NOT_FOUND',
      );

    const lockTimeoutMs =
      env.ZIEGEL_LOCK_TIMEOUT_MS && /^\d+$/.test(env.ZIEGEL_LOCK_TIMEOUT_MS)
        ? Number(env.ZIEGEL_LOCK_TIMEOUT_MS)
        : undefined;
    const releaseLock = writable
      ? await acquireWorkspaceLock(
          targetRoot,
          lockTimeoutMs !== undefined
            ? { timeoutMs: lockTimeoutMs }
            : undefined,
        )
      : undefined;
    try {
      if (writable) {
        await assertStandaloneWorkspaceWritable(targetRoot);
        await recoverWorkspaceFiles(targetRoot);
      }
      const data = await readWorkspaceFromDisk(targetRoot);
      const workspace = new Workspace(
        'standalone',
        targetRoot,
        data,
        undefined,
        undefined,
        probe?.config,
        skipBridgeProbe,
      );
      workspace.releaseLock = releaseLock;
      return workspace;
    } catch (error) {
      await releaseLock?.();
      throw error;
    }
  }

  async load(
    includeNotes = true,
  ): Promise<{ data: WorkspaceData; notes: NoteSummary[] }> {
    return {
      data: this.data,
      notes: includeNotes
        ? (this.notes ??
          (await listNotesFromDisk(this.workspacePath, this.data)))
        : [],
    };
  }

  async readCachedPdfIndex(sha256: string): Promise<SemanticPdfIndex | null> {
    return readCachedPdfIndex(this.workspacePath, sha256);
  }

  attachmentAbsolutePath(relativePath: string) {
    return workspacePath(this.workspacePath, relativePath, 'sources');
  }

  async updateSource(
    sourceId: string,
    changes?: CliSourceUpdateFields,
    read?: boolean,
  ): Promise<SourceItem> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.updateSource(sourceId, changes, read);
    }
    const data = this.data;
    const source = data.sources.find((item) => item.id === sourceId);
    if (!source) throw new CliError(`Source not found: ${sourceId}`);

    const previousKey = source.citekey;
    if (changes) {
      if (changes.citekey !== undefined) {
        const citekey = changes.citekey.trim();
        if (!isValidCitekey(citekey)) {
          throw new CliError(
            'Citation key must start with a letter or number and contain only letters, numbers, periods, underscores, colons, or hyphens.',
          );
        }
        if (
          data.sources.some(
            (item) => item.id !== sourceId && item.citekey === citekey,
          )
        ) {
          throw new CliError(`Citation key "${citekey}" is already in use.`);
        }
        source.citekey = citekey;
      }
      if (changes.title !== undefined) {
        if (!changes.title.trim()) throw new CliError('Title cannot be empty.');
        source.title = changes.title.trim();
      }
      if (changes.type !== undefined) {
        if (!Object.hasOwn(sourceTypeLabels, changes.type)) {
          throw new CliError(`Invalid source type: ${changes.type}`);
        }
        source.type = changes.type;
      }
      if (changes.authors !== undefined) {
        if (!changes.authors.every(isSourceAuthor)) {
          throw new CliError('Invalid authors list.');
        }
        source.authors = changes.authors;
      }
      if (changes.tags !== undefined) {
        source.tags = sortedUnique(
          changes.tags.map((t) => t.trim()).filter(Boolean),
        );
      }
      if (changes.collectionIds !== undefined) {
        for (const id of changes.collectionIds) {
          if (!data.collections.some((c) => c.id === id)) {
            throw new CliError(`Collection not found: ${id}`);
          }
        }
        source.collectionIds = sortedUnique(changes.collectionIds);
      }
      for (const field of ['editors', 'translators'] as const) {
        if (changes[field]) source[field] = changes[field];
      }
      for (const key of optionalSourceTextFields) {
        if (Object.hasOwn(changes, key)) {
          const val = changes[key];
          if (val === undefined || val === '') delete source[key];
          else source[key] = val;
        }
      }
    }

    if (read !== undefined) {
      const current = source.readBy ?? [];
      const next = read
        ? sortedUnique([...current, LOCAL_READ_KEY])
        : current.filter((id) => id !== LOCAL_READ_KEY);
      const normalized = normalizeReadBy(next);
      if (normalized) source.readBy = normalized;
      else delete source.readBy;
    }

    source.updatedAt = new Date().toISOString();
    await saveChanges(this.workspacePath, data, {
      ...(previousKey === source.citekey
        ? { sources: [source] }
        : await planCitekeyChange(
            this.workspacePath,
            data,
            source,
            previousKey,
          )),
      bibliography: true,
    });
    return source;
  }

  async bulkSources(action: CliLibraryAction): Promise<number> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.bulkSources(action);
    }

    const data = this.data;

    if (action.kind === 'saveFilter' || action.kind === 'deleteFilter') {
      const id = action.kind === 'saveFilter' ? action.filter.id : action.id;
      const saved = (data.smartCollections ?? []).filter(
        (item) => item.id !== id,
      );
      if (action.kind === 'saveFilter') {
        if (!isSmartCollection(action.filter)) {
          throw new CliError('Invalid smart collection filter.');
        }
        saved.push(action.filter);
      }
      data.smartCollections = saved.sort((a, b) =>
        a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
      );
      await saveChanges(this.workspacePath, data, { metadata: true });
      return 1;
    }

    const ids = action.kind === 'renameTag' ? null : new Set(action.ids);
    const selected = data.sources.filter((source) =>
      action.kind === 'renameTag'
        ? source.tags.includes(action.tag)
        : ids?.has(source.id),
    );
    if (ids && selected.length !== ids.size) {
      throw new CliError('One or more target sources could not be found.');
    }

    if (action.kind === 'delete') {
      data.sources = data.sources.filter((source) => !ids?.has(source.id));
      await saveChanges(this.workspacePath, data, {
        deleted: selected,
        bibliography: true,
      });
      return selected.length;
    }

    if (action.kind === 'collection') {
      if (!data.collections.some((c) => c.id === action.value)) {
        throw new CliError(`Collection not found: ${action.value}`);
      }
    }

    let workspaceMetaDirty = false;
    if (action.kind === 'renameTag' && action.replacement !== null) {
      const replacement = action.replacement.trim();
      if (!replacement) throw new CliError('Replacement tag cannot be empty.');
      for (const filter of data.smartCollections ?? []) {
        for (const rule of filter.rules) {
          if (rule.field === 'tag' && rule.value === action.tag) {
            rule.value = replacement;
            workspaceMetaDirty = true;
          }
        }
      }
    }

    const changed: SourceItem[] = [];
    const timestamp = new Date().toISOString();
    for (const source of selected) {
      const key =
        action.kind === 'read'
          ? 'readBy'
          : action.kind === 'collection'
            ? 'collectionIds'
            : 'tags';
      const current = source[key] ?? [];
      const next = new Set(current);
      if (action.kind === 'tags') {
        for (const tag of action.add) next.add(tag);
        for (const tag of action.remove) next.delete(tag);
      } else if (action.kind === 'renameTag') {
        next.delete(action.tag);
        if (action.replacement !== null) next.add(action.replacement.trim());
      } else {
        const value =
          action.kind === 'read' ? LOCAL_READ_KEY : action.value.trim();
        if (!value) throw new CliError('Value cannot be empty.');
        if (action.kind === 'read' ? !action.read : action.remove) {
          next.delete(value);
        } else {
          next.add(value);
        }
      }
      if (
        next.size === current.length &&
        current.every((val) => next.has(val))
      ) {
        continue;
      }
      const nextArr = sortedUnique([...next]);
      if (key === 'readBy' && !nextArr.length) delete source.readBy;
      else source[key] = nextArr;
      source.updatedAt = timestamp;
      changed.push(source);
    }
    await saveChanges(this.workspacePath, data, {
      metadata: workspaceMetaDirty,
      sources: changed,
      bibliography:
        changed.length > 0 &&
        action.kind !== 'read' &&
        action.kind !== 'collection',
    });
    return changed.length;
  }

  async addSources(sources: SourceItem[], pdf?: Uint8Array) {
    if (this.bridge) return this.bridge.addSources(sources, pdf);
    const files = pdf
      ? [
          {
            path: await this.attachmentAbsolutePath(
              sources[0].attachments[0].path,
            ),
            content: pdf,
          },
        ]
      : [];
    this.data.sources.push(...sources);
    await saveChanges(this.workspacePath, this.data, {
      sources,
      files,
      bibliography: true,
    });
    return sources;
  }

  async attachPdf(
    source: SourceItem,
    attachment: SourceItem['attachments'][number],
    pdf: Uint8Array,
  ) {
    if (this.bridge)
      return this.bridge.attachPdf(source.id, pdf, attachment.name);
    source.attachments.push(attachment);
    source.updatedAt = new Date().toISOString();
    await saveChanges(this.workspacePath, this.data, {
      sources: [source],
      files: [
        {
          path: await this.attachmentAbsolutePath(attachment.path),
          content: pdf,
        },
      ],
    });
    return source;
  }

  async addHighlight(
    sourceId: string,
    input: CliHighlightInput,
  ): Promise<SourceHighlight> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.addHighlight(sourceId, input);
    }
    const data = this.data;
    const source = data.sources.find((item) => item.id === sourceId);
    if (!source) throw new CliError(`Source not found: ${sourceId}`);
    if (!source.attachments.length) {
      throw new CliError('Cannot create a highlight without an attachment.');
    }
    const attachment = sourceAttachment(source, input.attachmentSha256);
    if (!attachment || attachment.kind !== input.anchor.kind) {
      throw new CliError(
        'Attachment hash or kind does not match the source attachment.',
      );
    }
    const timestamp = new Date().toISOString();
    const highlight: SourceHighlight = {
      ...input,
      id: randomUUID(),
      sourceId,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    if (!isValidSourceHighlight(highlight, source.id)) {
      throw new CliError('Invalid highlight payload.');
    }
    source.highlights.push(highlight);
    source.updatedAt = timestamp;
    await saveChanges(this.workspacePath, data, { sources: [source] });
    return highlight;
  }

  async updateHighlight(
    sourceId: string,
    highlightId: string,
    changes: CliHighlightUpdateFields,
  ): Promise<SourceHighlight> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.updateHighlight(sourceId, highlightId, changes);
    }
    const data = this.data;
    const source = data.sources.find((item) => item.id === sourceId);
    if (!source) throw new CliError(`Source not found: ${sourceId}`);
    const highlight = source.highlights.find((item) => item.id === highlightId);
    if (!highlight) throw new CliError(`Highlight not found: ${highlightId}`);

    const timestamp = new Date().toISOString();
    Object.assign(highlight, changes, { updatedAt: timestamp });
    if (
      Object.hasOwn(changes, 'annotation') &&
      changes.annotation === undefined
    ) {
      delete highlight.annotation;
    }
    if (Object.hasOwn(changes, 'section') && changes.section === undefined) {
      delete highlight.section;
    }
    if (!isValidSourceHighlight(highlight, source.id)) {
      throw new CliError('Invalid highlight payload.');
    }
    source.updatedAt = timestamp;
    await saveChanges(this.workspacePath, data, { sources: [source] });
    return highlight;
  }

  async deleteHighlight(sourceId: string, highlightId: string): Promise<void> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.deleteHighlight(sourceId, highlightId);
    }
    const data = this.data;
    const source = data.sources.find((item) => item.id === sourceId);
    if (!source) throw new CliError(`Source not found: ${sourceId}`);
    if (!source.highlights.some((item) => item.id === highlightId)) {
      throw new CliError(`Highlight not found: ${highlightId}`);
    }
    source.highlights = source.highlights.filter(
      (item) => item.id !== highlightId,
    );
    source.updatedAt = new Date().toISOString();
    await saveChanges(this.workspacePath, data, { sources: [source] });
  }

  async changeCollection(
    action: 'create' | 'update' | 'delete',
    notes: boolean,
    changes: Partial<Pick<Collection, 'name' | 'parentId'>>,
    id?: string,
  ) {
    if (this.bridge)
      return this.bridge.changeCollection(action, notes, changes, id);
    const data = this.data;
    const entries = notes ? data.noteCollections : data.collections;
    const changed: SourceItem[] = [];
    const collection =
      action === 'create'
        ? {
            id: randomUUID(),
            name: changes.name ?? '',
            createdAt: new Date().toISOString(),
            ...changes,
          }
        : entries.find((c) => c.id === id);
    if (!collection) throw new CliError('Collection not found.');
    if (action === 'delete') {
      entries.splice(entries.indexOf(collection), 1);
      for (const child of entries)
        if (child.parentId === id) child.parentId = collection.parentId;
      if (notes) {
        for (const [path, ids] of Object.entries(data.noteCollectionIds)) {
          const kept = ids.filter((value) => value !== id);
          if (kept.length) data.noteCollectionIds[path] = kept;
          else delete data.noteCollectionIds[path];
        }
      } else {
        for (const source of data.sources) {
          if (!source.collectionIds.includes(collection.id)) continue;
          source.collectionIds = source.collectionIds.filter(
            (value) => value !== id,
          );
          source.updatedAt = new Date().toISOString();
          changed.push(source);
        }
      }
    } else if (action === 'create') entries.push(collection);
    else Object.assign(collection, changes);
    if (!isValidCollectionList(entries))
      throw new CliError('Invalid collection parent or circular hierarchy.', 2);
    await saveChanges(this.workspacePath, data, {
      metadata: true,
      sources: changed,
    });
    return collection;
  }

  async updateNoteCollections(path: string, ids: string[]) {
    if (this.bridge) return this.bridge.updateNoteCollections(path, ids);
    if (ids.length) this.data.noteCollectionIds[path] = sortedUnique(ids);
    else delete this.data.noteCollectionIds[path];
    await saveChanges(this.workspacePath, this.data, { metadata: true });
  }

  async visitNotes(visit: (note: NoteSummary, content: string) => void) {
    if (this.bridge) {
      for (const note of this.notes ?? [])
        visit(note, await this.bridge.readNote(note.path));
    } else {
      await listNotesFromDisk(this.workspacePath, this.data, visit);
    }
  }

  async readNote(path: string): Promise<string> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.readNote(path);
    }
    return readNoteFromDisk(this.workspacePath, path);
  }

  async createNote(
    path: string,
    content: string,
    collectionId?: string,
  ): Promise<NoteSummary> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.createNote(path, content, collectionId);
    }
    const data = this.data;
    return writeNoteToDisk(this.workspacePath, data, path, content, {
      create: true,
      collectionId,
    });
  }

  async writeNote(path: string, content: string): Promise<NoteSummary> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.writeNote(path, content);
    }
    const data = this.data;
    return writeNoteToDisk(this.workspacePath, data, path, content, {
      create: false,
    });
  }

  async appendNote(path: string, addition: string): Promise<NoteSummary> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.appendNote(path, addition);
    }
    const data = this.data;
    return appendNoteToDisk(this.workspacePath, data, path, addition);
  }

  async regenerateBib(): Promise<string> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.regenerateBib();
    }
    const data = this.data;
    return writeBibliographyFile(this.workspacePath, data.sources);
  }
}
