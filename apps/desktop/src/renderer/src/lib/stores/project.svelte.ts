import type { ProjectRegistryEntry } from '@ziegel/shared';
import type {
  ProjectChangeEvent,
  ProjectSnapshot,
} from '../../../../shared/ipc';
import {
  createNoteLinkIndex,
  noteTitleKey,
} from '../../../../shared/note-links';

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

export class ProjectStore {
  constructor(
    private readonly beforeChange: () => Promise<boolean>,
    private readonly acceptSnapshot: (snapshot: ProjectSnapshot | null) => void,
  ) {}
  private activeProjectTransition: Promise<unknown> | null = null;

  async waitForTransition() {
    while (this.activeProjectTransition) await this.activeProjectTransition;
  }

  get revision() {
    return this.snapshot?.revision;
  }

  async closeProject() {
    await this.changeProject(async () => {
      await window.ziegel.projects.close();
      return undefined;
    });
  }

  async changeProject(
    action: () => Promise<ProjectSnapshot | null | undefined>,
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
          (this.snapshot?.project.meta.id !== snapshot.project.meta.id ||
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
    this.activeProjectTransition = transition;
    void transition.finally(() => {
      if (this.activeProjectTransition === transition) {
        this.activeProjectTransition = null;
      }
    });
    return transition;
  }

  snapshot = $state.raw<ProjectSnapshot | null>(null);

  noteLinks = $derived(createNoteLinkIndex(this.snapshot?.notes ?? []));
  noteLinkOptions = $derived.by(() => {
    const snapshot = this.snapshot;
    if (!snapshot) return [];
    const noteCollections = new Map(
      snapshot.project.noteCollections.map(({ id, name }) => [id, name]),
    );
    const sourceKeys = new Map(
      snapshot.project.sources.map(({ id, citekey }) => [id, citekey]),
    );
    const titleCounts = new Map<string, number>();
    for (const { title } of snapshot.notes) {
      const key = noteTitleKey(title);
      titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1);
    }
    return snapshot.notes
      .map((note) => {
        const grouping = note.sourceId
          ? sourceKeys.get(note.sourceId)
          : note.collectionIds
              .map((id) => noteCollections.get(id))
              .filter(Boolean)
              .join(', ');
        const duplicate = (titleCounts.get(noteTitleKey(note.title)) ?? 0) > 1;
        const detail =
          duplicate || !grouping
            ? [grouping, note.path].filter(Boolean).join(' · ')
            : grouping;
        return { note, detail };
      })
      .sort(
        (left, right) =>
          left.note.title.localeCompare(right.note.title) ||
          left.note.path.localeCompare(right.note.path),
      );
  });
  recentProjects = $state.raw<ProjectRegistryEntry[]>([]);
  loading = $state(true);
  error = $state<string | null>(null);
  toasts = $state<Toast[]>([]);
  private nextToastId = 0;
  generation = 0;
  private recentRequest = 0;
  get projectKey() {
    return this.snapshot
      ? `${this.snapshot.project.meta.id}\0${this.snapshot.path}`
      : '';
  }

  async refreshRecents() {
    const request = ++this.recentRequest;
    await this.run(async () => {
      const projects = await window.ziegel.projects.listRecent();
      if (this.recentRequest === request) this.recentProjects = projects;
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
    this.toastTimers.set(
      id,
      setTimeout(() => this.dismissToast(id), kind === 'error' ? 7000 : 4200),
    );
  }

  dismissToast(id: number) {
    clearTimeout(this.toastTimers.get(id));
    this.toastTimers.delete(id);
    this.toasts = this.toasts.filter((toast) => toast.id !== id);
  }

  applyDelta(event: ProjectChangeEvent) {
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
      project: {
        ...current.project,
        ...event.metadata,
        sources: upsert(
          current.project.sources,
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

  private toastTimers = new Map<number, ReturnType<typeof setTimeout>>();

  clearToasts() {
    for (const timer of this.toastTimers.values()) clearTimeout(timer);
    this.toastTimers.clear();
    this.toasts = [];
  }
}
