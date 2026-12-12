import { Annotation, StateEffect, StateField } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { NoteSummary, SourceItem } from '@ziegel/shared';
import type { createNoteLinkIndex } from '../../../../shared/note-links';
import type { NoteImageLoader } from './note-images';
import type { NotePageLabels } from './note-markdown';

export interface NoteContext {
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
