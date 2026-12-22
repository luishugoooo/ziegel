import { Annotation, Facet, StateEffect, StateField } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { NoteSummary, SourceHighlight, SourceItem } from '@ziegel/shared';
import type { NoteImageLoader } from './note-images';
import type { NotePageLabels } from './note-markdown';
import type { MathRenderer } from './note-math';
import type { createNoteLinkIndex } from './syntax/note-links';

export interface MarkdownPreviewOptions {
  cell?: boolean;
  onTableEditor?: (view: EditorView | null) => void;
  tables?: 'interactive' | 'rendered' | 'source';
  renderMath?: MathRenderer;
  images?: boolean;
  highlightEmbeds?: boolean;
  highlightTransfer?: boolean;
  arrows?: boolean;
  taskCheckboxes?: boolean;
  hoverCards?: boolean;
  openLinksOnClick?: boolean;
}
export const previewOptions = Facet.define<
  MarkdownPreviewOptions,
  MarkdownPreviewOptions
>({ combine: (values) => values[0] ?? {} });

export interface HighlightActions {
  canEdit?: (highlight: SourceHighlight) => boolean;
  update(
    sourceId: string,
    id: string,
    changes: Partial<Pick<SourceHighlight, 'annotation' | 'color'>>,
  ): Promise<unknown>;
  delete(sourceId: string, id: string): Promise<void>;
}

export interface NoteContext {
  highlights?: HighlightActions;
  copyHighlight?: (highlight: SourceHighlight) => boolean | Promise<boolean>;

  sources: SourceItem[];
  notePath?: string;
  loadImage?: NoteImageLoader;
  noteLinks?: ReturnType<typeof createNoteLinkIndex>;
  pageLabels?: NotePageLabels;
  noteOptions?: { note: NoteSummary; detail: string }[];
  openNote?: (path: string) => void;
  livePreview: boolean;
  activeCitationFrom?: number;
  onNotify?: (message: string, kind: 'error') => void;
  flush?: () => Promise<boolean>;
  jump: (
    sourceId: string,
    page: number | undefined,
    highlightId?: string,
    inCurrentPane?: boolean,
    attachmentSha256?: string,
  ) => void;
  openReader: (sourceId: string, inCurrentPane?: boolean) => void;
  openExternal: (url: string) => void;
}

export const configureNote = StateEffect.define<NoteContext>();
export const remoteNote = Annotation.define<boolean>();
export const noteContext = StateField.define<NoteContext>({
  create: () => ({
    sources: [],
    livePreview: true,
    jump: () => {},
    openReader: () => {},
    openExternal: () => {},
  }),
  update(context, transaction) {
    return (
      transaction.effects.find((effect) => effect.is(configureNote))?.value ??
      context
    );
  },
});

export function refreshNotes(view: EditorView, context: NoteContext) {
  view.dispatch({ effects: configureNote.of(context) });
}
