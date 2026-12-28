import { collectTypstFiles, indexTypstDocuments } from '@ziegel/editor/writing';
import type {
  TypstDiagnosticsEvent,
  TypstPreviewStatusEvent,
  TypstWorkspaceDiagnostic,
  WorkspaceSnapshot,
} from '../../../../shared/ipc';
import {
  isTypstImageAsset,
  isTypstPathInside,
  remapTypstPath,
} from '../typst-tree';
import { chromeViewKey, readViewState } from '../view-state';
import {
  type OpenTab,
  type OpenTabOptions,
  type Pane,
  type PaneId,
  tabId,
} from '../workspace-layout';
import type { LayoutStore } from './layout.svelte';

import type { WorkspaceStore } from './workspace.svelte';
import { errorMessage } from './workspace.svelte';

const chromeState = readViewState(chromeViewKey);

/**
 * Drop preview status entries affected by moving/renaming `from` -> `to`
 * instead of copying a dying proxy URL onto `to`.
 */
export function clearMovedTypstPreviewStatus(
  previewStatus: Readonly<Record<string, TypstPreviewStatusEvent>>,
  from: string,
  to: string,
): Record<string, TypstPreviewStatusEvent> {
  let next: Record<string, TypstPreviewStatusEvent> | undefined;
  for (const key of Object.keys(previewStatus)) {
    if (isTypstPathInside(key, from) || isTypstPathInside(key, to)) {
      next ??= { ...previewStatus };
      delete next[key];
    }
  }
  return next ?? (previewStatus as Record<string, TypstPreviewStatusEvent>);
}

export function collectPreferredTypstRoots(
  panes: readonly Pick<Pane, 'id' | 'activeId' | 'tabs'>[],
  focusedPaneId?: string,
): string[] {
  const orderedPanes = focusedPaneId
    ? [
        ...panes.filter((pane) => pane.id === focusedPaneId),
        ...panes.filter((pane) => pane.id !== focusedPaneId),
      ]
    : panes;
  const preferred = new Set<string>();
  for (const kind of ['typst-preview', 'typst'] as const) {
    for (const pane of orderedPanes) {
      const active = pane.tabs.find((tab) => tab.id === pane.activeId);
      if (active?.kind === kind) preferred.add(active.filePath);
    }
    for (const pane of orderedPanes) {
      for (const tab of pane.tabs) {
        if (tab.kind === kind) preferred.add(tab.filePath);
      }
    }
  }
  return [...preferred];
}

// A trace naming a different manuscript is more specific than the fact
// that both manuscripts depend on the same file.
export function diagnosticAppliesToRoot(
  diagnostic: TypstWorkspaceDiagnostic,
  root: string,
  roots: ReadonlySet<string>,
) {
  const trace = diagnostic.relatedPaths;
  return (
    !trace || trace.includes(root) || !trace.some((path) => roots.has(path))
  );
}

export class TypstStore {
  constructor(
    private readonly workspace: WorkspaceStore,
    private readonly layout: LayoutStore,
  ) {}
  diagnostics = $state.raw<
    Record<string, TypstDiagnosticsEvent['diagnostics']>
  >({});
  previewStatus = $state.raw<Record<string, TypstPreviewStatusEvent>>({});
  typstSyncScroll = $state(chromeState.typstSyncScroll !== false);
  exporting = $state<Record<string, boolean>>({});
  private liveDependencies = new Map<string, Map<string, readonly string[]>>();
  private liveGraphVersion = $state(0);

  setLiveDependencies(
    path: string,
    instanceId: string,
    dependencies: readonly string[],
  ) {
    const editors =
      this.liveDependencies.get(path) ?? new Map<string, readonly string[]>();
    const previous = editors.get(instanceId);
    const unchanged =
      previous !== undefined &&
      previous.length === dependencies.length &&
      previous.every((dep, index) => dep === dependencies[index]);
    if (unchanged) return;
    editors.delete(instanceId);
    editors.set(instanceId, dependencies);
    this.liveDependencies.set(path, editors);
    this.liveGraphVersion += 1;
  }

  clearLiveDependencies(path: string, instanceId: string) {
    const editors = this.liveDependencies.get(path);
    if (!editors?.delete(instanceId)) return;
    if (!editors.size) this.liveDependencies.delete(path);
    this.liveGraphVersion += 1;
  }

  private dependenciesByPath = $derived.by(() => {
    void this.liveGraphVersion;
    const map = new Map<string, readonly string[]>();
    for (const file of this.workspace.typstFiles) {
      map.set(file.path, [
        ...new Set([...(file.includes ?? []), ...(file.imports ?? [])]),
      ]);
    }
    for (const [path, editors] of this.liveDependencies) {
      if (!map.has(path)) continue;
      const latest = [...editors.values()].at(-1);
      if (latest) map.set(path, latest);
    }
    return map;
  });

  preferredDocumentRoots = $derived.by(() =>
    collectPreferredTypstRoots(this.layout.panes, this.layout.focusedPaneId),
  );

  private documents = $derived(indexTypstDocuments(this.dependenciesByPath));
  documentRoots = $derived(this.documents.roots);

  documentRootFor(filePath: string) {
    return this.documents.rootFor(filePath, this.preferredDocumentRoots);
  }

  openPreviewsFor(filePath: string): string[] {
    const previewPaths = this.layout.allTabs.flatMap((tab) =>
      tab.kind === 'typst-preview' ? [tab.filePath] : [],
    );
    if (!previewPaths.length) return [];
    const deps = this.dependenciesByPath;
    const matches: string[] = [];
    for (const previewPath of previewPaths) {
      if (previewPath === filePath) {
        matches.push(previewPath);
        continue;
      }
      const seen = new Set<string>();
      const queue = [previewPath];
      while (queue.length) {
        const current = queue.shift();
        if (!current || seen.has(current)) continue;
        seen.add(current);
        if (current === filePath) {
          matches.push(previewPath);
          break;
        }
        for (const dep of deps.get(current) ?? []) {
          if (!seen.has(dep)) queue.push(dep);
        }
      }
    }
    return matches;
  }

  diagnosticsFor(path: string, root = this.documentRootFor(path)) {
    const entries = this.diagnostics[path];
    if (!entries?.some((entry) => entry.relatedPaths?.length)) return entries;
    return entries.filter((entry) =>
      diagnosticAppliesToRoot(entry, root, this.documentRoots),
    );
  }

  setDiagnostics(
    path: string,
    diagnostics: TypstDiagnosticsEvent['diagnostics'],
  ) {
    this.diagnostics = { ...this.diagnostics, [path]: diagnostics };
  }

  setPreviewStatus(path: string, event: TypstPreviewStatusEvent) {
    const next = { ...this.previewStatus };
    if (event.status === 'disposed') delete next[path];
    else next[path] = event;
    this.previewStatus = next;
  }
  private remapRecord<T>(
    record: Record<string, T>,
    from: string,
    to: string,
    transform?: (value: T) => T,
  ): Record<string, T> {
    const next: Record<string, T> = {};
    for (const [key, value] of Object.entries(record)) {
      const mapped = remapTypstPath(key, from, to) ?? key;
      next[mapped] = transform ? transform(value) : value;
    }
    return next;
  }

  remapTypstPaths(from: string, to: string) {
    this.layout.remapTypstTabs(from, to);
    this.diagnostics = this.remapRecord(
      this.diagnostics,
      from,
      to,
      (diagnostics) =>
        diagnostics.map((diagnostic) => ({
          ...diagnostic,
          file: diagnostic.file
            ? (remapTypstPath(diagnostic.file, from, to) ?? diagnostic.file)
            : diagnostic.file,
          relatedPaths: diagnostic.relatedPaths?.map(
            (path) => remapTypstPath(path, from, to) ?? path,
          ),
        })),
    );
    this.previewStatus = clearMovedTypstPreviewStatus(
      this.previewStatus,
      from,
      to,
    );
    this.exporting = this.remapRecord(this.exporting, from, to);
    if (this.liveDependencies.size) {
      const nextLive = new Map<string, Map<string, readonly string[]>>();
      for (const [key, editors] of this.liveDependencies) {
        const mappedKey = remapTypstPath(key, from, to) ?? key;
        const mappedEditors = new Map<string, readonly string[]>();
        for (const [id, deps] of editors) {
          mappedEditors.set(
            id,
            deps.map((dep) => remapTypstPath(dep, from, to) ?? dep),
          );
        }
        nextLive.set(mappedKey, mappedEditors);
      }
      this.liveDependencies = nextLive;
      this.liveGraphVersion += 1;
    }
  }

  get hasTypstPreview() {
    return this.layout.panes.some((pane) =>
      pane.tabs.some((tab) => tab.kind === 'typst-preview'),
    );
  }

  openTypstPreview(filePath: string, options?: { standalone?: boolean }) {
    const targetPath = options?.standalone
      ? filePath
      : this.documentRootFor(filePath);
    const keepEditorFocus = this.layout.activeTab?.kind === 'typst';
    this.layout.openTab(
      { kind: 'typst-preview', filePath: targetPath },
      { target: 'sibling', focus: !keepEditorFocus },
    );
  }

  syncOpenPreviewFor(filePath: string) {
    const focusedPaneId = this.layout.focusedPaneId;
    const candidates = [filePath];
    const root = this.documentRootFor(filePath);
    if (root !== filePath) candidates.push(root);
    for (const candidate of candidates) {
      const location = this.layout.findTabLocation(
        `typst-preview:${candidate}`,
      );
      if (!location || location.pane.id === focusedPaneId) continue;
      if (location.pane.activeId !== location.tab.id) {
        this.layout.revealTabInPane(location.pane.id, location.tab.id);
      }
      return;
    }
  }

  private openTypstSource(filePath: string, target?: 'sibling' | PaneId) {
    const tab = { kind: 'typst', filePath } as const;
    const id = tabId(tab);
    const existing = this.layout.findTabLocation(id);
    this.layout.openTab(tab, existing ? {} : { target });
    return this.layout.findTabLocation(id)?.tab;
  }

  jumpToTypst(
    filePath: string,
    line: number,
    column?: number,
    target?: 'sibling' | PaneId,
  ) {
    const tab = this.openTypstSource(filePath, target);
    if (tab)
      this.layout.handles.dispatch(tab.instanceId, 'jump', {
        kind: 'typst',
        line,
        column,
      });
  }

  revealTypstSource(filePath: string) {
    this.openTypstSource(filePath, 'sibling');
  }

  openTypstDiagnostics(
    filePath: string,
    location?: { line: number; column?: number },
  ) {
    const tab = this.openTypstSource(filePath, 'sibling');
    if (!tab) return;
    if (location)
      this.layout.handles.dispatch(tab.instanceId, 'jump', {
        kind: 'typst',
        ...location,
      });
    this.layout.handles.dispatch(tab.instanceId, 'diagnostics');
  }

  requestTypstFormat(path: string) {
    const tab = this.layout.findTabLocation(`typst:${path}`)?.tab;
    if (tab) void this.layout.handles.get(tab.instanceId)?.format?.(false);
  }

  requestTypstSave(path: string) {
    const tab = this.layout.findTabLocation(`typst:${path}`)?.tab;
    const format = tab
      ? this.layout.handles.get(tab.instanceId)?.format
      : undefined;
    if (format) void format(true);
    else this.revealTypstSource(path);
  }

  dirtyTypstTabsUnder(targetPath: string): OpenTab[] {
    return this.layout.allTabs.filter(
      (tab) =>
        tab.kind === 'typst' &&
        tab.dirty &&
        isTypstPathInside(tab.filePath, targetPath),
    );
  }

  openTypstAsset(filePath: string, options: OpenTabOptions = {}) {
    if (isTypstImageAsset(filePath)) {
      this.layout.openTab({ kind: 'typst-asset', filePath }, options);
    } else {
      void this.workspace.run(() => window.ziegel.typst.openExternal(filePath));
    }
  }

  async moveTypstEntry(from: string, to: string): Promise<boolean> {
    if (from === to || !this.workspace.snapshot || this.workspace.loading)
      return false;
    const generation = this.workspace.generation;
    const tabs = this.layout.allTabs.filter((tab) => tab.kind === 'typst');
    return this.layout.mutateFiles(tabs, async () => {
      if (generation !== this.workspace.generation) return false;
      await window.ziegel.typst.move(from, to);
      if (generation !== this.workspace.generation) return false;
      this.remapTypstPaths(from, to);
      return true;
    });
  }

  async deleteTypstEntry(targetPath: string): Promise<boolean> {
    if (!this.workspace.snapshot || this.workspace.loading) return false;
    const tabs = this.layout.allTabs.filter(
      (tab) =>
        tab.kind === 'typst' && isTypstPathInside(tab.filePath, targetPath),
    );
    const generation = this.workspace.generation;
    return this.layout.mutateFiles(
      tabs,
      async () => {
        if (generation !== this.workspace.generation) return false;
        await window.ziegel.typst.delete(targetPath);
        for (const tab of tabs)
          this.layout.handles.get(tab.instanceId)?.discard?.();
        return true;
      },
      false,
    );
  }

  importTypstPaths(paths: string[], targetFolder = 'typst') {
    if (!paths.length) return;
    return this.acceptTypstImports(() =>
      window.ziegel.typst.importPaths(paths, targetFolder),
    );
  }

  importTypstDialog(targetFolder = 'typst') {
    return this.acceptTypstImports(() =>
      window.ziegel.typst.importFiles(targetFolder),
    );
  }

  private async acceptTypstImports(
    importFiles: () => ReturnType<typeof window.ziegel.typst.importFiles>,
  ) {
    if (!this.workspace.snapshot || this.workspace.loading) return;
    const generation = this.workspace.generation;
    await this.workspace.run(async () => {
      const imported = await importFiles();
      if (generation !== this.workspace.generation || !imported.length) return;
      const [item] = imported;
      if (imported.length === 1) {
        if (item.kind === 'typst')
          this.layout.openTab({ kind: 'typst', filePath: item.path });
        else if (isTypstImageAsset(item.path))
          this.layout.openTab({ kind: 'typst-asset', filePath: item.path });
        this.workspace.notify(
          `Imported ${item.path.slice('typst/'.length)}`,
          'success',
        );
      } else {
        this.workspace.notify(`Imported ${imported.length} files`, 'success');
      }
    });
  }

  typstErrorFor(filePath: string) {
    const ownError = this.diagnosticsFor(filePath, filePath)?.find(
      (entry) => entry.severity === 'error',
    );
    if (ownError) return { filePath, diagnostic: ownError };
    for (const [path, diagnostics] of Object.entries(this.diagnostics)) {
      const diagnostic = diagnostics.find(
        (entry) =>
          entry.severity === 'error' && entry.relatedPaths?.includes(filePath),
      );
      if (diagnostic) return { filePath: path, diagnostic };
    }
    for (const dep of collectTypstFiles(filePath, this.dependenciesByPath)) {
      if (dep === filePath) continue;
      const depError = this.diagnosticsFor(dep, filePath)?.find(
        (entry) => entry.severity === 'error',
      );
      if (depError) return { filePath: dep, diagnostic: depError };
    }
    return undefined;
  }

  async exportTypst(path: string) {
    if (this.exporting[path]) return;
    if (
      this.diagnosticsFor(path, path)?.some(
        (entry) => entry.severity === 'error',
      )
    ) {
      this.workspace.notify('Resolve Typst errors before exporting.', 'error');
      return;
    }
    const generation = this.workspace.generation;
    this.exporting[path] = true;
    try {
      const saved = await Promise.all(
        this.layout.tabSavePromises(
          this.layout.allTabs.filter(({ kind }) => kind === 'typst'),
        ),
      );
      if (generation !== this.workspace.generation) return;
      if (saved.includes(false)) {
        this.workspace.notify(
          'Could not save all Typst files before exporting.',
          'error',
        );
        return;
      }
      const result = await window.ziegel.typst.exportPdf(path);
      if (!result || generation !== this.workspace.generation) return;
      if (result.success)
        this.workspace.notify('Typst PDF exported', 'success');
      else {
        const errors = result.diagnostics.filter(
          (entry) => entry.severity === 'error',
        );
        const located = errors.find(({ file }) =>
          this.workspace.snapshot?.typstFiles.some(
            (entry) => entry.path === file,
          ),
        );
        if (located?.file) {
          this.openTypstDiagnostics(
            located.file,
            located.line === undefined
              ? undefined
              : { line: located.line, column: located.column },
          );
        }
        this.workspace.notify(
          errors[0]?.message ?? 'Typst export failed.',
          'error',
        );
      }
    } catch (error) {
      if (generation === this.workspace.generation)
        this.workspace.notify(errorMessage(error), 'error');
    } finally {
      if (generation === this.workspace.generation) delete this.exporting[path];
    }
  }
  removeMissingFiles(previous: WorkspaceSnapshot, next: WorkspaceSnapshot) {
    if (previous.typstFiles === next.typstFiles) return;
    const nextTypstPaths = new Set(next.typstFiles.map(({ path }) => path));
    let nextDiagnostics:
      | Record<string, TypstDiagnosticsEvent['diagnostics']>
      | undefined;
    let nextPreviewStatus: Record<string, TypstPreviewStatusEvent> | undefined;
    for (const prev of previous.typstFiles) {
      if (!nextTypstPaths.has(prev.path)) {
        if (Object.hasOwn(this.diagnostics, prev.path)) {
          nextDiagnostics ??= { ...this.diagnostics };
          delete nextDiagnostics[prev.path];
        }
        if (Object.hasOwn(this.previewStatus, prev.path)) {
          nextPreviewStatus ??= { ...this.previewStatus };
          delete nextPreviewStatus[prev.path];
        }
        delete this.exporting[prev.path];
      }
    }
    if (nextDiagnostics) this.diagnostics = nextDiagnostics;
    if (nextPreviewStatus) this.previewStatus = nextPreviewStatus;
  }

  reset() {
    this.diagnostics = {};
    this.previewStatus = {};
    this.exporting = {};
    this.liveDependencies.clear();
    this.liveGraphVersion += 1;
  }
}
