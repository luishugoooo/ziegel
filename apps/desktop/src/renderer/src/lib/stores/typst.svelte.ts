import { resolveTypstDocumentGraph } from '@ziegel/editor/writing';
import type {
  ProjectSnapshot,
  TypstDiagnosticsEvent,
  TypstPreviewStatusEvent,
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
  type PaneId,
  tabId,
} from '../workspace-layout';
import type { LayoutStore } from './layout.svelte';

import type { ProjectStore } from './project.svelte';
import { errorMessage } from './project.svelte';

const chromeState = readViewState(chromeViewKey);

export class TypstStore {
  constructor(
    private readonly project: ProjectStore,
    private readonly layout: LayoutStore,
  ) {}
  diagnostics = $state.raw<
    Record<string, TypstDiagnosticsEvent['diagnostics']>
  >({});
  previewStatus = $state.raw<Record<string, TypstPreviewStatusEvent>>({});
  typstSyncScroll = $state(chromeState.typstSyncScroll !== false);
  exporting = $state<Record<string, boolean>>({});
  private liveIncludes = new Map<string, Map<string, readonly string[]>>();
  private liveGraphVersion = $state(0);

  setLiveIncludes(
    path: string,
    instanceId: string,
    includes: readonly string[],
  ) {
    const editors =
      this.liveIncludes.get(path) ?? new Map<string, readonly string[]>();
    editors.delete(instanceId);
    editors.set(instanceId, includes);
    this.liveIncludes.set(path, editors);
    this.liveGraphVersion += 1;
  }

  clearLiveIncludes(path: string, instanceId: string) {
    const editors = this.liveIncludes.get(path);
    if (!editors?.delete(instanceId)) return;
    if (!editors.size) this.liveIncludes.delete(path);
    this.liveGraphVersion += 1;
  }

  private includesByPath(): Map<string, readonly string[]> {
    void this.liveGraphVersion;
    const map = new Map<string, readonly string[]>();
    for (const file of this.project.typstFiles) {
      map.set(file.path, file.includes);
    }
    for (const [path, editors] of this.liveIncludes) {
      const latest = [...editors.values()].at(-1);
      if (latest) map.set(path, latest);
    }
    return map;
  }

  documentGraphFor(filePath: string) {
    return resolveTypstDocumentGraph(filePath, this.includesByPath());
  }

  documentRootFor(filePath: string) {
    return this.documentGraphFor(filePath).root;
  }

  get documentRoots(): Set<string> {
    const includes = this.includesByPath();
    const known = new Set(includes.keys());
    const referenced = new Set<string>();
    let hasEdges = false;
    for (const targets of includes.values()) {
      for (const target of targets) {
        if (known.has(target)) {
          referenced.add(target);
          hasEdges = true;
        }
      }
    }
    if (!hasEdges) {
      return known.has('typst/main.typ')
        ? new Set(['typst/main.typ'])
        : new Set();
    }
    const roots = new Set<string>();
    for (const path of known) {
      if (!referenced.has(path)) roots.add(path);
    }
    // Cycles with no external root still resolve to a deterministic entry file.
    if (known.size > 0 && roots.size === 0) {
      for (const path of known) {
        roots.add(resolveTypstDocumentGraph(path, includes).root);
      }
    }
    return roots;
  }

  openPreviewsFor(filePath: string): string[] {
    const previewPaths = this.layout.allTabs.flatMap((tab) =>
      tab.kind === 'typst-preview' ? [tab.filePath] : [],
    );
    if (!previewPaths.length) return [];
    const includes = this.includesByPath();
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
        for (const dep of includes.get(current) ?? []) {
          if (!seen.has(dep)) queue.push(dep);
        }
      }
    }
    return matches;
  }

  setDiagnostics(
    path: string,
    diagnostics: TypstDiagnosticsEvent['diagnostics'],
  ) {
    this.diagnostics = { ...this.diagnostics, [path]: diagnostics };
  }

  setPreviewStatus(path: string, event: TypstPreviewStatusEvent) {
    this.previewStatus = { ...this.previewStatus, [path]: event };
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
    this.previewStatus = this.remapRecord(
      this.previewStatus,
      from,
      to,
      (event) => ({
        ...event,
        path: remapTypstPath(event.path, from, to) ?? event.path,
      }),
    );
    this.exporting = this.remapRecord(this.exporting, from, to);
    if (this.liveIncludes.size) {
      const nextLive = new Map<string, Map<string, readonly string[]>>();
      for (const [key, editors] of this.liveIncludes) {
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
      this.liveIncludes = nextLive;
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
      void this.project.run(() => window.ziegel.typst.openExternal(filePath));
    }
  }

  async moveTypstEntry(from: string, to: string): Promise<boolean> {
    if (from === to || !this.project.snapshot || this.project.loading)
      return false;
    const generation = this.project.generation;
    const tabs = this.layout.allTabs.filter((tab) => tab.kind === 'typst');
    return this.layout.mutateFiles(tabs, async () => {
      if (generation !== this.project.generation) return false;
      await window.ziegel.typst.move(from, to);
      if (generation !== this.project.generation) return false;
      this.remapTypstPaths(from, to);
      return true;
    });
  }

  async deleteTypstEntry(targetPath: string): Promise<boolean> {
    if (!this.project.snapshot || this.project.loading) return false;
    const tabs = this.layout.allTabs.filter(
      (tab) =>
        tab.kind === 'typst' && isTypstPathInside(tab.filePath, targetPath),
    );
    const generation = this.project.generation;
    return this.layout.mutateFiles(
      tabs,
      async () => {
        if (generation !== this.project.generation) return false;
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
    if (!this.project.snapshot || this.project.loading) return;
    const generation = this.project.generation;
    await this.project.run(async () => {
      const imported = await importFiles();
      if (generation !== this.project.generation || !imported.length) return;
      const [item] = imported;
      if (imported.length === 1) {
        if (item.kind === 'typst')
          this.layout.openTab({ kind: 'typst', filePath: item.path });
        else if (isTypstImageAsset(item.path))
          this.layout.openTab({ kind: 'typst-asset', filePath: item.path });
        this.project.notify(
          `Imported ${item.path.slice('typst/'.length)}`,
          'success',
        );
      } else {
        this.project.notify(`Imported ${imported.length} files`, 'success');
      }
    });
  }

  typstErrorFor(filePath: string) {
    const ownError = this.diagnostics[filePath]?.find(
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
    const includes = this.includesByPath();
    const visited = new Set<string>([filePath]);
    const queue = [...(includes.get(filePath) ?? [])];
    while (queue.length) {
      const dep = queue.shift();
      if (!dep || visited.has(dep)) continue;
      visited.add(dep);
      const depError = this.diagnostics[dep]?.find(
        (entry) => entry.severity === 'error',
      );
      if (depError) return { filePath: dep, diagnostic: depError };
      for (const next of includes.get(dep) ?? []) {
        if (!visited.has(next)) queue.push(next);
      }
    }
    return undefined;
  }

  async exportTypst(path: string) {
    if (this.exporting[path]) return;
    if (this.diagnostics[path]?.some((entry) => entry.severity === 'error')) {
      this.project.notify('Resolve Typst errors before exporting.', 'error');
      return;
    }
    const generation = this.project.generation;
    this.exporting[path] = true;
    try {
      const saved = await Promise.all(
        this.layout.tabSavePromises(
          this.layout.allTabs.filter(({ kind }) => kind === 'typst'),
        ),
      );
      if (generation !== this.project.generation) return;
      if (saved.includes(false)) {
        this.project.notify(
          'Could not save all Typst files before exporting.',
          'error',
        );
        return;
      }
      const result = await window.ziegel.typst.exportPdf(path);
      if (!result || generation !== this.project.generation) return;
      if (result.success) this.project.notify('Typst PDF exported', 'success');
      else {
        const errors = result.diagnostics.filter(
          (entry) => entry.severity === 'error',
        );
        const located = errors.find(({ file }) =>
          this.project.snapshot?.typstFiles.some(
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
        this.project.notify(
          errors[0]?.message ?? 'Typst export failed.',
          'error',
        );
      }
    } catch (error) {
      if (generation === this.project.generation)
        this.project.notify(errorMessage(error), 'error');
    } finally {
      if (generation === this.project.generation) delete this.exporting[path];
    }
  }
  removeMissingFiles(previous: ProjectSnapshot, next: ProjectSnapshot) {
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
    this.liveIncludes.clear();
    this.liveGraphVersion += 1;
  }
}
