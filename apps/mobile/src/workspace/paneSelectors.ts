import type { CanvasFile } from '@ziegel/canvas';
import {
  formatAuthorName,
  type NoteSummary,
  type SourceAttachment,
  type SourceHighlight,
  type SourceItem,
} from '@ziegel/shared';
import type { WorkspaceProjection } from '@ziegel/sync-core';
import { pdfFiles, type Workspace } from './workspace';

export interface WorkspaceScreenSelection {
  activePdfKey: string;
  activeNoteKind: '' | 'canvas' | 'note';
  noteHasWikiLink: boolean;
}

export function selectWorkspaceScreenState(
  workspace: Workspace,
  sourceId: string,
  fileHash: string | undefined,
  noteId: string,
): WorkspaceScreenSelection {
  let activePdfKey = '';
  if (sourceId) {
    const src = workspace.projection?.workspace.sources.find(
      (s) => s.id === sourceId,
    );
    if (src) {
      const files = pdfFiles(src);
      const file = files.find((f) => f.sha256 === fileHash) ?? files[0];
      if (file) activePdfKey = `${src.id}:${file.sha256}`;
    }
  }
  const activeNoteKind: '' | 'canvas' | 'note' = !noteId
    ? ''
    : workspace.isCanvas(noteId)
      ? 'canvas'
      : 'note';
  const noteHasWikiLink = Boolean(
    activeNoteKind === 'note' && workspace.noteText(noteId)?.includes('[['),
  );
  return { activePdfKey, activeNoteKind, noteHasWikiLink };
}

export function workspaceScreenStateEqual(
  a: WorkspaceScreenSelection,
  b: WorkspaceScreenSelection,
): boolean {
  return (
    a.activePdfKey === b.activePdfKey &&
    a.activeNoteKind === b.activeNoteKind &&
    a.noteHasWikiLink === b.noteHasWikiLink
  );
}

export interface PdfPaneState {
  source: SourceItem | undefined;
  files: SourceAttachment[];
  attachment: SourceAttachment | undefined;
  writable: boolean;
}

export function selectPdfPaneState(
  workspace: Workspace,
  sourceId: string,
  fileHash?: string,
): PdfPaneState {
  const source = workspace.projection?.workspace.sources.find(
    (s) => s.id === sourceId,
  );
  const files = source ? pdfFiles(source) : [];
  const attachment = files.find((f) => f.sha256 === fileHash) ?? files[0];
  return {
    source,
    files,
    attachment,
    writable: workspace.writable,
  };
}

export function pdfPaneStateEqual(a: PdfPaneState, b: PdfPaneState): boolean {
  if (
    a.writable !== b.writable ||
    a.attachment?.sha256 !== b.attachment?.sha256 ||
    a.files.length !== b.files.length
  ) {
    return false;
  }
  if (a.source === b.source && a.attachment === b.attachment) {
    return true;
  }
  if (!a.source || !b.source) {
    return a.source === b.source;
  }
  return JSON.stringify(a.source) === JSON.stringify(b.source);
}

export interface CanvasPaneState {
  title: string;
  writable: boolean;
  cardsJson: string;
}

export function buildCanvasCardsJson(
  canvasFile: CanvasFile | null,
  sources: readonly SourceItem[],
): string {
  if (!canvasFile || canvasFile.items.length === 0) return '[]';
  const lookup = new Map<
    string,
    { source: SourceItem; highlight: SourceHighlight }
  >();
  for (const s of sources) {
    for (const h of s.highlights) {
      lookup.set(h.id, { source: s, highlight: h });
    }
  }
  return JSON.stringify(
    canvasFile.items.map((item) => {
      const resolved = lookup.get(item.highlightId);
      if (!resolved) {
        return {
          id: item.id,
          highlightId: item.highlightId,
          x: item.x,
          y: item.y,
          width: item.width,
          color: 'amber',
          quote: 'Highlight unavailable',
          citation: '',
        };
      }
      const { source, highlight } = resolved;
      const author = source.authors[0]
        ? formatAuthorName(source.authors[0])
        : source.title;
      const page =
        highlight.anchor.kind === 'pdf' ? `p. ${highlight.anchor.page}` : '';
      const citation = [author, source.year, page].filter(Boolean).join(', ');
      return {
        id: item.id,
        highlightId: item.highlightId,
        x: item.x,
        y: item.y,
        width: item.width,
        color: highlight.color,
        quote: highlight.text,
        citation,
        annotation: highlight.annotation,
      };
    }),
  );
}

export function selectCanvasPaneState(
  workspace: Workspace,
  docId: string,
  canvasFile: CanvasFile | null,
  canvasSupported: boolean,
): CanvasPaneState {
  const entry = workspace.canvasEntries.find((e) => e.docId === docId);
  const title = entry ? workspace.canvasTitle(entry) : 'Canvas';
  const writable = canvasSupported && workspace.writable && Boolean(entry);
  const sources = workspace.projection?.workspace.sources ?? [];
  const cardsJson = buildCanvasCardsJson(canvasFile, sources);
  return { title, writable, cardsJson };
}

export function canvasPaneStateEqual(
  a: CanvasPaneState,
  b: CanvasPaneState,
): boolean {
  return (
    a.title === b.title &&
    a.writable === b.writable &&
    a.cardsJson === b.cardsJson
  );
}

export interface NotePaneState {
  hasNote: boolean;
  writable: boolean;
  title: string;
  entryPath: string | undefined;
  projection: WorkspaceProjection | undefined;
  noteSummaries: NoteSummary[];
  noteImages: Map<string, string>;
  pageLabels: Map<string, string[] | null>;
}

export function selectNotePaneState(
  workspace: Workspace,
  docId: string,
): NotePaneState {
  const hasNote = workspace.notes.has(docId);
  const entry = workspace.noteEntries.find((e) => e.docId === docId);
  const writable = workspace.writable && Boolean(entry);
  const title = entry ? workspace.noteTitle(entry) : 'Note';
  return {
    hasNote,
    writable,
    title,
    entryPath: entry?.path,
    projection: workspace.projection,
    noteSummaries: workspace.noteSummaries,
    noteImages: workspace.noteImages,
    pageLabels: workspace.pageLabels,
  };
}

export function notePaneStateEqual(
  a: NotePaneState,
  b: NotePaneState,
): boolean {
  return (
    a.hasNote === b.hasNote &&
    a.writable === b.writable &&
    a.title === b.title &&
    a.entryPath === b.entryPath &&
    a.projection === b.projection &&
    a.noteSummaries === b.noteSummaries &&
    a.noteImages === b.noteImages &&
    a.pageLabels === b.pageLabels
  );
}
