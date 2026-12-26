import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type Collection,
  isSmartCollection,
  isSourceAuthor,
  isValidSourceHighlight,
  LOCAL_READ_KEY,
  type NoteSummary,
  type ProjectData,
  type SemanticPdfIndex,
  type SourceHighlight,
  type SourceItem,
  sourceAttachment,
  sourceTypeLabels,
} from '@ziegel/shared/cli';
import { BridgeClient, type BridgeProbeResult, probeBridge } from './bridge';
import {
  canonicalProjectRoot,
  deleteSourceFile,
  findNearestProjectRoot,
  listNotesFromDisk,
  normalizeReadBy,
  readCachedPdfIndex,
  readNoteFromDisk,
  readProjectFromDisk,
  sortedUnique,
  writeBibliographyFile,
  writeNoteToDisk,
  writeProjectFileData,
  writeSourceFile,
} from './project-fs';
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

function sameCanonicalPath(a: string, b: string): boolean {
  return process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

export interface WorkspaceOpenResult {
  workspace: ProjectWorkspace;
}

export class ProjectWorkspace {
  private constructor(
    readonly mode: ExecutionMode,
    readonly projectPath: string,
    readonly projectId: string,
    readonly bridge?: BridgeClient,
    readonly bridgeConfig?: BridgeConfig,
    readonly forcedStandalone = false,
  ) {}

  static async open(
    options: GlobalOptions,
    cwd: string,
    env: Record<string, string | undefined>,
  ): Promise<ProjectWorkspace> {
    const explicitProject = options.project ?? env.ZIEGEL_PROJECT?.trim();
    let targetRoot: string | undefined;
    if (explicitProject) {
      targetRoot = await canonicalProjectRoot(explicitProject);
    } else {
      targetRoot = await findNearestProjectRoot(cwd);
    }

    const probe: BridgeProbeResult | undefined = await probeBridge({
      bridgeUrl: options.bridgeUrl,
      bridgeToken: options.bridgeToken,
      env,
    });

    const activeBridgePath = probe?.activeProject?.path
      ? await realpath(probe.activeProject.path).catch(
          () => probe.activeProject?.path,
        )
      : undefined;

    if (!targetRoot) {
      if (probe?.activeProject && !options.standalone) {
        const root = activeBridgePath ?? probe.activeProject.path;
        const projectId = probe.activeProject.project.meta.id;
        return new ProjectWorkspace(
          'bridge',
          root,
          projectId,
          new BridgeClient(probe.config, projectId),
          probe.config,
        );
      }
      throw new CliError(
        'No Ziegel project found in this directory or any parent directory. Pass --project <path> or set ZIEGEL_PROJECT.',
        1,
        'PROJECT_NOT_FOUND',
      );
    }

    const projectOpenInDesktop =
      Boolean(probe?.activeProject && activeBridgePath) &&
      sameCanonicalPath(targetRoot, activeBridgePath as string);

    if (projectOpenInDesktop && probe?.activeProject) {
      if (options.standalone && !options.force) {
        throw new CliError(
          `Conflict: Ziegel Desktop currently has this project open (${targetRoot}). Omit --standalone to route safely through the live bridge, or pass --force to override.`,
          1,
          'OPEN_PROJECT_CONFLICT',
        );
      }
      if (!options.standalone) {
        const projectId = probe.activeProject.project.meta.id;
        return new ProjectWorkspace(
          'bridge',
          targetRoot,
          projectId,
          new BridgeClient(probe.config, projectId),
          probe.config,
        );
      }
      const disk = await readProjectFromDisk(targetRoot);
      return new ProjectWorkspace(
        'standalone',
        targetRoot,
        disk.meta.id,
        undefined,
        probe.config,
        true,
      );
    }

    const disk = await readProjectFromDisk(targetRoot);
    return new ProjectWorkspace(
      'standalone',
      targetRoot,
      disk.meta.id,
      undefined,
      probe?.config,
      false,
    );
  }

  async load(): Promise<{ data: ProjectData; notes: NoteSummary[] }> {
    if (this.mode === 'bridge' && this.bridge) {
      const snapshot = await this.bridge.getProject();
      if (!snapshot || snapshot.project.meta.id !== this.projectId) {
        throw new CliError(
          'The active project in Ziegel Desktop changed during execution.',
          1,
          'BRIDGE_CONFLICT',
        );
      }
      return { data: snapshot.project, notes: snapshot.notes };
    }
    const data = await readProjectFromDisk(this.projectPath);
    const notes = await listNotesFromDisk(this.projectPath, data);
    return { data, notes };
  }

  async readCachedPdfIndex(sha256: string): Promise<SemanticPdfIndex | null> {
    return readCachedPdfIndex(this.projectPath, sha256);
  }

  attachmentAbsolutePath(relativePath: string): string {
    return join(this.projectPath, relativePath);
  }

  async updateSource(
    sourceId: string,
    changes?: CliSourceUpdateFields,
    read?: boolean,
  ): Promise<SourceItem> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.updateSource(sourceId, changes, read);
    }
    const data = await readProjectFromDisk(this.projectPath);
    const source = data.sources.find((item) => item.id === sourceId);
    if (!source) throw new CliError(`Source not found: ${sourceId}`);

    if (changes) {
      if (changes.citekey !== undefined) {
        const citekey = changes.citekey.trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(citekey)) {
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
      const optionalTextKeys = [
        'year',
        'venue',
        'volume',
        'issue',
        'pages',
        'publisher',
        'doi',
        'arxivId',
        'pmid',
        'pmcid',
        'isbn',
        'openAlexId',
        'url',
        'abstract',
        'date',
        'accessed',
        'edition',
        'place',
        'series',
        'language',
        'issn',
        'number',
        'version',
      ] as const;
      for (const key of optionalTextKeys) {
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
    await writeSourceFile(this.projectPath, source);
    await writeBibliographyFile(this.projectPath, data.sources);
    return source;
  }

  async bulkSources(action: CliLibraryAction): Promise<number> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.bulkSources(action, LOCAL_READ_KEY);
    }

    const data = await readProjectFromDisk(this.projectPath);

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
      await writeProjectFileData(this.projectPath, data);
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
      for (const source of selected) {
        await deleteSourceFile(this.projectPath, source.id);
      }
      await writeBibliographyFile(this.projectPath, data.sources);
      return selected.length;
    }

    if (action.kind === 'collection') {
      if (!data.collections.some((c) => c.id === action.value)) {
        throw new CliError(`Collection not found: ${action.value}`);
      }
    }

    let projectMetaDirty = false;
    if (action.kind === 'renameTag' && action.replacement !== null) {
      const replacement = action.replacement.trim();
      if (!replacement) throw new CliError('Replacement tag cannot be empty.');
      for (const filter of data.smartCollections ?? []) {
        for (const rule of filter.rules) {
          if (rule.field === 'tag' && rule.value === action.tag) {
            rule.value = replacement;
            projectMetaDirty = true;
          }
        }
      }
    }

    let updatedCount = 0;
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
      if (action.kind === 'renameTag') {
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
      await writeSourceFile(this.projectPath, source);
      updatedCount++;
    }

    if (projectMetaDirty) {
      await writeProjectFileData(this.projectPath, data);
    }
    if (
      updatedCount > 0 &&
      action.kind !== 'read' &&
      action.kind !== 'collection'
    ) {
      await writeBibliographyFile(this.projectPath, data.sources);
    }
    return updatedCount;
  }

  async addHighlight(
    sourceId: string,
    input: CliHighlightInput,
  ): Promise<SourceHighlight> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.addHighlight(sourceId, input);
    }
    const data = await readProjectFromDisk(this.projectPath);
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
    await writeSourceFile(this.projectPath, source);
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
    const data = await readProjectFromDisk(this.projectPath);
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
    await writeSourceFile(this.projectPath, source);
    return highlight;
  }

  async deleteHighlight(sourceId: string, highlightId: string): Promise<void> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.deleteHighlight(sourceId, highlightId);
    }
    const data = await readProjectFromDisk(this.projectPath);
    const source = data.sources.find((item) => item.id === sourceId);
    if (!source) throw new CliError(`Source not found: ${sourceId}`);
    if (!source.highlights.some((item) => item.id === highlightId)) {
      throw new CliError(`Highlight not found: ${highlightId}`);
    }
    source.highlights = source.highlights.filter(
      (item) => item.id !== highlightId,
    );
    source.updatedAt = new Date().toISOString();
    await writeSourceFile(this.projectPath, source);
  }

  async createCollection(
    name: string,
    parentId?: string | null,
  ): Promise<Collection> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.createCollection(name, parentId);
    }
    const trimmed = name.trim();
    if (!trimmed) throw new CliError('Collection name is required.');
    const data = await readProjectFromDisk(this.projectPath);
    if (parentId && !data.collections.some((c) => c.id === parentId)) {
      throw new CliError(`Parent collection not found: ${parentId}`);
    }
    const collection: Collection = {
      id: randomUUID(),
      name: trimmed,
      ...(parentId !== undefined ? { parentId } : {}),
      createdAt: new Date().toISOString(),
    };
    data.collections.push(collection);
    await writeProjectFileData(this.projectPath, data);
    return collection;
  }

  async readNote(path: string): Promise<string> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.readNote(path);
    }
    return readNoteFromDisk(this.projectPath, path);
  }

  async createNote(
    path: string,
    content: string,
    collectionId?: string,
  ): Promise<NoteSummary> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.createNote(path, content, collectionId);
    }
    const data = await readProjectFromDisk(this.projectPath);
    return writeNoteToDisk(this.projectPath, data, path, content, {
      create: true,
      collectionId,
    });
  }

  async writeNote(path: string, content: string): Promise<NoteSummary> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.writeNote(path, content);
    }
    const data = await readProjectFromDisk(this.projectPath);
    return writeNoteToDisk(this.projectPath, data, path, content, {
      create: false,
    });
  }

  async regenerateBib(): Promise<string> {
    if (this.mode === 'bridge' && this.bridge) {
      return this.bridge.regenerateBib();
    }
    const data = await readProjectFromDisk(this.projectPath);
    return writeBibliographyFile(this.projectPath, data.sources);
  }
}
