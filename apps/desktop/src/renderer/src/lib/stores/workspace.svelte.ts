import {
  annotationBacklinks,
  createNoteLinkIndex,
  highlightUses,
  noteTitleKey,
} from '@ziegel/editor/markdown/syntax';
import { buildAcademicAllowlist } from '@ziegel/editor/writing';
import type {
  Collection,
  NoteSummary,
  SourceItem,
  TypstAssetSummary,
  TypstFileSummary,
  TypstFolderSummary,
  WorkspaceRegistryEntry,
} from '@ziegel/shared';
import type {
  WorkspaceChangeEvent,
  WorkspaceSnapshot,
} from '../../../../shared/ipc';

const noteLinkCollator = new Intl.Collator();

export type ToastKind = 'info' | 'success' | 'error';
interface Toast {
  id: number;
  message: string;
  kind: ToastKind;
}
export function errorMessage(error: unknown) {
  return error instanceof Error
    ? error.message.replace(
        /^Error invoking remote method '[^']+': Error: /,
        '',
      )
    : String(error);
}

function sameNoteLinks(
  a: NoteSummary['links'],
  b: NoteSummary['links'],
): boolean {
  if (a === b) return true;
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (
      left[i].id !== right[i].id ||
      left[i].title !== right[i].title ||
      left[i].excerpt !== right[i].excerpt
    ) {
      return false;
    }
  }
  return true;
}

function sameNoteLinkMetadata(
  prev: readonly NoteSummary[],
  next: readonly NoteSummary[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (a === b) continue;
    if (
      a.path !== b.path ||
      a.title !== b.title ||
      a.linkId !== b.linkId ||
      a.collectionIds.length !== b.collectionIds.length ||
      a.collectionIds.some((id, idx) => id !== b.collectionIds[idx]) ||
      !sameNoteLinks(a.links, b.links)
    ) {
      return false;
    }
  }
  return true;
}

export class WorkspaceStore {
  constructor(
    private readonly beforeChange: () => Promise<boolean>,
    private readonly acceptSnapshot: (
      snapshot: WorkspaceSnapshot | null,
    ) => void,
  ) {}
  private activeWorkspaceTransition: Promise<unknown> | null = null;

  async waitForTransition() {
    while (this.activeWorkspaceTransition) await this.activeWorkspaceTransition;
  }

  get revision() {
    return this.snapshot?.revision;
  }

  async closeWorkspace() {
    await this.changeWorkspace(async () => {
      await window.ziegel.workspaces.close();
      return undefined;
    });
  }

  async changeWorkspace(
    action: () => Promise<WorkspaceSnapshot | null | undefined>,
  ) {
    if (this.loading) return false;
    this.loading = true;
    this.error = null;
    const transition = (async () => {
      try {
        if (!(await this.beforeChange())) return false;
        const snapshot = await action();
        if (
          snapshot &&
          (this.snapshot?.workspace.meta.id !== snapshot.workspace.meta.id ||
            this.snapshot.path !== snapshot.path)
        ) {
          this.acceptSnapshot(snapshot);
        }
        if (snapshot === undefined) this.acceptSnapshot(null);
        if (snapshot !== null) await this.refreshRecents();
        return snapshot !== null;
      } catch (error) {
        this.error = errorMessage(error);
        this.notify(this.error, 'error');
        return false;
      } finally {
        this.loading = false;
      }
    })();
    this.activeWorkspaceTransition = transition;
    void transition.finally(() => {
      if (this.activeWorkspaceTransition === transition) {
        this.activeWorkspaceTransition = null;
      }
    });
    return transition;
  }

  #snapshot = $state.raw<WorkspaceSnapshot | null>(null);
  sources = $state.raw<SourceItem[]>([]);
  citationSources = $state.raw<SourceItem[]>([]);
  notes = $state.raw<NoteSummary[]>([]);
  linkNotes = $state.raw<NoteSummary[]>([]);
  typstFiles = $state.raw<TypstFileSummary[]>([]);
  typstAssets = $state.raw<TypstAssetSummary[]>([]);
  typstFolders = $state.raw<TypstFolderSummary[]>([]);
  collections = $state.raw<Collection[]>([]);
  noteCollections = $state.raw<Collection[]>([]);

  get snapshot() {
    return this.#snapshot;
  }

  set snapshot(next: WorkspaceSnapshot | null) {
    this.commitSnapshot(next);
  }

  commitSnapshot(
    next: WorkspaceSnapshot | null,
    options?: { citationSourcesChanged?: boolean },
  ) {
    const prev = this.#snapshot;
    this.#snapshot = next;
    if (!next) {
      if (this.sources.length) this.sources = [];
      if (this.citationSources.length) this.citationSources = [];
      if (this.notes.length) this.notes = [];
      if (this.linkNotes.length) this.linkNotes = [];
      if (this.typstFiles.length) this.typstFiles = [];
      if (this.typstAssets.length) this.typstAssets = [];
      if (this.typstFolders.length) this.typstFolders = [];
      if (this.collections.length) this.collections = [];
      if (this.noteCollections.length) this.noteCollections = [];
      return;
    }
    const switched =
      !prev ||
      prev.workspace.meta.id !== next.workspace.meta.id ||
      prev.path !== next.path;
    if (switched || next.workspace.sources !== prev.workspace.sources) {
      this.sources = next.workspace.sources;
      if (switched || options?.citationSourcesChanged !== false) {
        this.citationSources = next.workspace.sources;
      }
    }
    if (switched || next.notes !== prev.notes) {
      this.notes = next.notes;
      if (switched || !sameNoteLinkMetadata(this.linkNotes, next.notes)) {
        this.linkNotes = next.notes;
      }
    }
    if (switched || next.typstFiles !== prev.typstFiles) {
      this.typstFiles = next.typstFiles;
    }
    if (switched || next.typstAssets !== prev.typstAssets) {
      this.typstAssets = next.typstAssets;
    }
    if (switched || next.typstFolders !== prev.typstFolders) {
      this.typstFolders = next.typstFolders;
    }
    if (switched || next.workspace.collections !== prev.workspace.collections) {
      this.collections = next.workspace.collections;
    }
    if (
      switched ||
      next.workspace.noteCollections !== prev.workspace.noteCollections
    ) {
      this.noteCollections = next.workspace.noteCollections;
    }
  }

  workspaceId = $derived(this.#snapshot?.workspace.meta.id ?? '');
  sourcesById = $derived(
    new Map(this.sources.map((source) => [source.id, source])),
  );
  sourcesByCitekey = $derived(
    new Map(this.sources.map((source) => [source.citekey, source])),
  );
  academicWords = $derived(buildAcademicAllowlist(this.citationSources));
  notesByPath = $derived(new Map(this.notes.map((note) => [note.path, note])));

  noteLinks = $derived(createNoteLinkIndex(this.linkNotes));
  highlightUses = $derived(highlightUses(this.notes));
  annotationBacklinks = $derived(
    annotationBacklinks(this.sources, this.noteLinks),
  );
  noteLinkOptions = $derived.by(() => {
    const notes = this.linkNotes;
    if (!notes.length) return [];
    const noteCollections = new Map(
      this.noteCollections.map(({ id, name }) => [id, name]),
    );
    const titleCounts = new Map<string, number>();
    for (const { title } of notes) {
      const key = noteTitleKey(title);
      titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1);
    }
    return notes
      .map((note) => {
        const grouping = note.collectionIds
          .map((id) => noteCollections.get(id))
          .filter(Boolean)
          .join(', ');
        const duplicate = (titleCounts.get(noteTitleKey(note.title)) ?? 0) > 1;
        const detail = duplicate
          ? [grouping, note.path].filter(Boolean).join(' · ')
          : grouping;
        return { note, detail };
      })
      .sort(
        (left, right) =>
          noteLinkCollator.compare(left.note.title, right.note.title) ||
          noteLinkCollator.compare(left.note.path, right.note.path),
      );
  });
  recentWorkspaces = $state.raw<WorkspaceRegistryEntry[]>([]);
  loading = $state(true);
  error = $state<string | null>(null);
  toasts = $state<Toast[]>([]);
  private nextToastId = 0;
  generation = 0;
  private recentRequest = 0;
  get workspaceKey() {
    return this.snapshot
      ? `${this.snapshot.workspace.meta.id}\0${this.snapshot.path}`
      : '';
  }

  async refreshRecents() {
    const request = ++this.recentRequest;
    await this.run(async () => {
      const workspaces = await window.ziegel.workspaces.listRecent();
      if (this.recentRequest === request) this.recentWorkspaces = workspaces;
    });
  }

  async run<T>(action: () => Promise<T>): Promise<T | undefined> {
    try {
      return await action();
    } catch (error) {
      this.notify(errorMessage(error), 'error');
      return undefined;
    }
  }

  notify(message: string, kind: ToastKind = 'info') {
    const id = ++this.nextToastId;
    for (const toast of this.toasts.slice(0, -3)) this.dismissToast(toast.id);
    this.toasts = [...this.toasts.slice(-3), { id, message, kind }];
    this.scheduleToastTimer(id, kind === 'error' ? 7000 : 4200);
  }

  pauseToast(id: number) {
    if (this.pausedToastIds.has(id)) return;
    const entry = this.toastTimers.get(id);
    if (!entry) return;
    this.pausedToastIds.add(id);
    clearTimeout(entry.timer);
    entry.remaining = Math.max(
      0,
      entry.remaining - (Date.now() - entry.startedAt),
    );
  }

  resumeToast(id: number) {
    if (!this.pausedToastIds.delete(id)) return;
    const entry = this.toastTimers.get(id);
    if (!entry) return;
    this.scheduleToastTimer(id, Math.max(800, entry.remaining));
  }

  dismissToast(id: number) {
    const entry = this.toastTimers.get(id);
    if (entry) clearTimeout(entry.timer);
    this.toastTimers.delete(id);
    this.pausedToastIds.delete(id);
    this.toasts = this.toasts.filter((toast) => toast.id !== id);
  }

  applyDelta(event: WorkspaceChangeEvent) {
    const current = this.snapshot;
    if (!current) return;
    const upsert = <T>(
      previous: T[],
      edited: T[] | undefined,
      removed: string[] | undefined,
      key: (entry: T) => string,
    ) => {
      if (!edited?.length && !removed?.length) return previous;
      const entries = new Map(previous.map((entry) => [key(entry), entry]));
      for (const id of removed ?? []) entries.delete(id);
      for (const entry of edited ?? []) entries.set(key(entry), entry);
      return [...entries.values()];
    };
    const snapshot = {
      ...current,
      ...event.typstEntries,
      revision: event.revision,
      workspace: {
        ...current.workspace,
        ...(event.metadata
          ? { smartCollections: undefined, ...event.metadata }
          : {}),
        sources: upsert(
          current.workspace.sources,
          event.upsertedSources,
          event.deletedSourceIds,
          ({ id }) => id,
        ),
      },
      notes: upsert(
        current.notes,
        event.upsertedNotes,
        event.deletedNotePaths,
        ({ path }) => path,
      ),
    };
    return snapshot;
  }

  private toastTimers = new Map<
    number,
    {
      timer: ReturnType<typeof setTimeout>;
      remaining: number;
      startedAt: number;
    }
  >();
  private pausedToastIds = new Set<number>();

  private scheduleToastTimer(id: number, duration: number) {
    const existing = this.toastTimers.get(id);
    if (existing) clearTimeout(existing.timer);
    this.toastTimers.set(id, {
      timer: setTimeout(() => this.dismissToast(id), duration),
      remaining: duration,
      startedAt: Date.now(),
    });
  }

  clearToasts() {
    for (const entry of this.toastTimers.values()) clearTimeout(entry.timer);
    this.toastTimers.clear();
    this.pausedToastIds.clear();
    this.toasts = [];
  }
}
