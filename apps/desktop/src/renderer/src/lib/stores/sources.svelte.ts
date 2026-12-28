import {
  type AttachmentImportResult,
  type DuplicateMatch,
  LOCAL_READ_KEY,
  type NoscoBibItem,
  noscoBibItemToSourceFields,
  type SourceItem,
  sourceAttachments,
  WorkMatcherIndex,
} from '@ziegel/shared';
import type {
  LibraryAction,
  PdfFetchStatusEvent,
  SyncAccount,
  SyncStatus,
} from '../../../../shared/ipc';
import { setAutoReadSuppressed } from '../auto-read';
import { chromeViewKey, readViewState } from '../view-state';
import type { OpenTabOptions } from '../workspace-layout';
import type { LayoutStore } from './layout.svelte';
import type { WorkspaceStore } from './workspace.svelte';
export interface AttachmentConflict {
  path: string;
  match: DuplicateMatch;
  existingSource: SourceItem;
  collectionId?: string;
}

export type ConflictAction = 'open' | 'upgrade' | 'separate' | 'skip';

const chromeState = readViewState(chromeViewKey);

export class SourcesStore {
  constructor(
    private readonly workspace: WorkspaceStore,
    private readonly layout: LayoutStore,
    private readonly sync: () => SyncStatus,
    private readonly account: () => SyncAccount | null,
  ) {}
  libraryRequest = $state.raw<{ id: string }>();
  bibliography = $state.raw<{ selection: string[]; filtered?: string[] }>();
  tags = $derived.by(() =>
    [...new Set(this.workspace.sources.flatMap((source) => source.tags))].sort(
      (a, b) => a.localeCompare(b),
    ),
  );
  smartCollections = $derived.by(() =>
    [...(this.workspace.snapshot?.workspace.smartCollections ?? [])].sort(
      (a, b) => a.name.localeCompare(b.name),
    ),
  );
  async bulk(action: LibraryAction) {
    const id = this.workspace.snapshot?.workspace.meta.id;
    if (!id) return false;
    const generation = this.workspace.generation;
    const changed = await this.workspace.run(() =>
      window.ziegel.sources.bulk(id, action),
    );
    if (changed === undefined || generation !== this.workspace.generation)
      return false;
    if (action.kind === 'read') {
      for (const sourceId of action.ids) {
        const source = this.workspace.sourcesById.get(sourceId);
        if (source && this.readUserKey)
          this.recordReadOverride(id, this.readUserKey, source, action.read);
      }
    }
    return true;
  }
  private recordReadOverride(
    workspaceId: string,
    key: string,
    source: SourceItem,
    read: boolean,
  ) {
    const shas = source.attachments.map((file) => file.sha256);
    if (shas.length) {
      for (const sha of shas) {
        setAutoReadSuppressed(workspaceId, key, source.id, sha, !read);
      }
    } else {
      setAutoReadSuppressed(workspaceId, key, source.id, undefined, !read);
    }
    this.readOverrides[source.id] = { reader: key, shas, suppressed: !read };
  }

  pendingConflicts = $state.raw<AttachmentConflict[]>([]);
  resolvingConflict = $state(false);
  pdfFetchStatus = $state<Record<string, PdfFetchStatusEvent>>({});
  readOverrides = $state<
    Record<string, { reader: string; shas: string[]; suppressed: boolean }>
  >({});
  autoMarkAsRead = $state(chromeState.autoMarkAsRead === true);
  openSource(source: SourceItem, options: OpenTabOptions = {}) {
    return this.layout.openTab(
      {
        kind: source.attachments.length ? 'reader' : 'source',
        sourceId: source.id,
      },
      options,
    );
  }

  private acceptAttachmentImports(
    results: AttachmentImportResult[],
    collectionId?: string,
    openSingle = true,
  ) {
    let imported = 0;
    const addedConflicts: AttachmentConflict[] = [];
    for (const result of results) {
      if (result.status === 'conflict') {
        addedConflicts.push({
          path: result.localFilePath,
          match: result.match,
          existingSource: result.existingSource,
          collectionId,
        });
      } else {
        if (result.status === 'imported') imported++;
        else
          this.workspace.notify(
            `Attached file to ${result.source.title}`,
            'success',
          );
        if (openSingle && results.length === 1) this.openSource(result.source);
      }
    }
    if (addedConflicts.length) {
      this.pendingConflicts = [...this.pendingConflicts, ...addedConflicts];
    }
    if (imported > 1)
      this.workspace.notify(`Imported ${imported} files`, 'success');
  }

  async importFilePaths(
    paths: string[],
    options?: { collectionId?: string; openSingle?: boolean },
  ) {
    if (!paths.length || !this.workspace.snapshot || this.workspace.loading)
      return;
    const generation = this.workspace.generation;
    await this.workspace.run(async () => {
      const results = await window.ziegel.sources.importFilePaths(paths, {
        collectionId: options?.collectionId,
      });
      if (generation === this.workspace.generation)
        this.acceptAttachmentImports(
          results,
          options?.collectionId,
          paths.length === 1 && options?.openSingle !== false,
        );
    });
  }

  async importFilesDialog(collectionId?: string) {
    if (!this.workspace.snapshot || this.workspace.loading) return;
    const generation = this.workspace.generation;
    await this.workspace.run(async () => {
      const results = await window.ziegel.sources.importFiles(collectionId);
      if (generation === this.workspace.generation)
        this.acceptAttachmentImports(results, collectionId);
    });
  }

  async resolveConflict(action: ConflictAction) {
    const conflict = this.pendingConflicts[0];
    if (!conflict || this.resolvingConflict) return;
    if (action === 'skip' || action === 'open') {
      if (action === 'open')
        this.openSource(
          this.workspace.sourcesById.get(conflict.existingSource.id) ??
            conflict.existingSource,
        );
      this.pendingConflicts = this.pendingConflicts.slice(1);
      return;
    }
    const generation = this.workspace.generation;
    this.resolvingConflict = true;
    try {
      const results = await this.workspace.run(() =>
        window.ziegel.sources.importFilePaths(
          [conflict.path],
          action === 'upgrade'
            ? {
                replaceSourceId: conflict.existingSource.id,
                keepMetadata: conflict.match.kind !== 'preprint-upgrade',
                collectionId: conflict.collectionId,
              }
            : { collectionId: conflict.collectionId, forceDuplicate: true },
        ),
      );
      if (results && generation === this.workspace.generation) {
        this.pendingConflicts = this.pendingConflicts.slice(1);
        this.acceptAttachmentImports(results, conflict.collectionId);
      }
    } finally {
      if (generation === this.workspace.generation)
        this.resolvingConflict = false;
    }
  }

  async addReferenceSource(bib: NoscoBibItem): Promise<SourceItem | null> {
    const generation = this.workspace.generation;
    const fields = noscoBibItemToSourceFields(
      bib,
      bib.raw_citation?.trim() || 'Untitled reference',
    );
    const added = await this.workspace.run(() =>
      window.ziegel.sources.addReference(fields),
    );
    if (!added || generation !== this.workspace.generation) return null;
    this.workspace.notify('Added reference to workspace', 'success');
    return added;
  }

  async findPdf(sourceId: string) {
    const workspaceId = this.workspace.snapshot?.workspace.meta.id;
    if (!workspaceId) return;
    const result = await this.workspace.run(() =>
      window.ziegel.sources.findPdf(sourceId, workspaceId),
    );
    if (
      !result ||
      result.workspaceId !== this.workspace.snapshot?.workspace.meta.id
    )
      return;
    this.pdfFetchStatus[sourceId] = result;
    if (result.status === 'not_found') {
      this.workspace.notify(
        result.openUrl
          ? 'No open-access PDF found — try Open in browser'
          : 'No open-access PDF found',
        'info',
      );
    } else if (result.status === 'error') {
      this.workspace.notify(result.message ?? 'Could not find PDF', 'error');
    }
  }

  async openSourceInBrowser(sourceId: string) {
    const workspaceId = this.workspace.snapshot?.workspace.meta.id;
    if (!workspaceId) return;
    const opened = await this.workspace.run(() =>
      window.ziegel.sources.openInBrowser(sourceId, workspaceId),
    );
    if (
      opened === null &&
      workspaceId === this.workspace.snapshot?.workspace.meta.id
    ) {
      this.workspace.notify('No DOI or URL available for this source.', 'info');
    }
  }

  get readUserKey(): string | null {
    if (this.sync().remoteWorkspaceId) {
      return this.account()?.user?.id ?? null;
    }
    return LOCAL_READ_KEY;
  }

  get canMarkSourceRead(): boolean {
    if (this.sync().remoteWorkspaceId && this.sync().role === 'viewer') {
      return false;
    }
    return this.readUserKey !== null;
  }

  isSourceRead(source: Pick<SourceItem, 'readBy'>): boolean {
    const readBy = source.readBy;
    const key = this.readUserKey;
    return Boolean(key && readBy?.includes(key));
  }

  async setSourceRead(
    sourceId: string,
    read: boolean,
    options: { manual?: boolean } = {},
  ): Promise<boolean> {
    const snapshot = this.workspace.snapshot;
    const source = this.workspace.sourcesById.get(sourceId);
    const key = this.readUserKey;
    if (!snapshot || !source || !key || !this.canMarkSourceRead) return false;
    const manual = options.manual !== false;
    if (manual)
      this.recordReadOverride(snapshot.workspace.meta.id, key, source, read);
    if (this.isSourceRead(source) === read) return true;
    if (manual) {
      const updated = await this.workspace.run(() =>
        window.ziegel.sources.setRead(sourceId, read),
      );
      return updated !== undefined;
    }
    try {
      await window.ziegel.sources.setRead(sourceId, read);
      return true;
    } catch {
      // Automatic background read tracking should stay quiet if read-only or unavailable.
      return false;
    }
  }

  reset() {
    this.libraryRequest = undefined;
    this.bibliography = undefined;
    this.pendingConflicts = [];
    this.resolvingConflict = false;
    this.pdfFetchStatus = {};
    this.readOverrides = {};
  }

  duplicateGroups = $derived.by(() => {
    const index = new WorkMatcherIndex<string>();
    const byAttachmentSha = new Map<string, string[]>();
    const groups = new Map<string, Set<SourceItem>>();
    for (const source of this.workspace.citationSources) {
      const exact = index.exact(source).flatMap(({ matches }) => matches);
      const shaMatches = sourceAttachments(source).flatMap(
        (file) => byAttachmentSha.get(file.sha256) ?? [],
      );
      const matches = new Set([
        ...(exact.length ? exact : index.fuzzy(source)),
        ...shaMatches,
      ]);
      const group = new Set([source]);
      for (const id of matches) {
        for (const related of groups.get(id) ?? []) group.add(related);
      }
      for (const entry of group) groups.set(entry.id, group);
      index.add(source.id, source);
      for (const file of sourceAttachments(source)) {
        const list = byAttachmentSha.get(file.sha256) ?? [];
        list.push(source.id);
        byAttachmentSha.set(file.sha256, list);
      }
    }
    return [...new Set(groups.values())]
      .filter((group) => group.size > 1)
      .map((group) => [...group]);
  });

  duplicatesBySourceId = $derived.by(() => {
    const map = new Map<string, SourceItem[]>();
    for (const group of this.duplicateGroups) {
      for (const item of group) {
        map.set(
          item.id,
          group.filter((other) => other.id !== item.id),
        );
      }
    }
    return map;
  });

  async mergeSources(targetId: string, duplicateId: string) {
    const saved = await Promise.all(
      this.layout.tabSavePromises(
        this.layout.allTabs.filter(
          ({ kind }) => kind === 'note' || kind === 'typst',
        ),
      ),
    );
    if (saved.includes(false)) {
      throw new Error(
        'Could not save open notes or manuscripts before merging.',
      );
    }
    return window.ziegel.sources.merge(targetId, duplicateId);
  }
}
