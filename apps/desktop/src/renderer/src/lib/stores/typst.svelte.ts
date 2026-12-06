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
  }

  get hasTypstPreview() {
    return this.layout.panes.some((pane) =>
      pane.tabs.some((tab) => tab.kind === 'typst-preview'),
    );
  }

  openTypstPreview(filePath: string) {
    this.layout.openTab(
      { kind: 'typst-preview', filePath },
      { target: 'sibling' },
    );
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
    const tabs = this.layout.allTabs.filter(
      (tab) => tab.kind === 'typst' && isTypstPathInside(tab.filePath, from),
    );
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
  }
}
