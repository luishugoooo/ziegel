import { openSearchPanel } from '@codemirror/search';
import { EditorState } from '@codemirror/state';
import { undo } from '@ziegel/editor/core';
import {
  refreshPresenceEffect,
  remoteCursorDecorations,
} from '@ziegel/editor/loro';
import {
  createMarkdownEditor,
  markdownFormatting,
  type NoteContext,
  noteContext,
  refreshNotes,
} from '@ziegel/editor/markdown';
import {
  createNoteLinkIndex,
  formatNoteLink,
} from '@ziegel/editor/markdown/syntax';
import { createTypstEditor } from '@ziegel/editor/typst';
import {
  setWritingContext,
  type WritingReport,
  writingExtensions,
} from '@ziegel/editor/writing';
import '@ziegel/editor/styles/core.css';
import '@ziegel/editor/styles/markdown.css';
import '@ziegel/editor/styles/typst.css';

const target = {
  path: 'notes/Research.md',
  name: 'Research.md',
  title: 'Research',
  updatedAt: '',
  collectionIds: [],
};
const doc = [
  'Start',
  formatNoteLink(target),
  '![[hl:passage]]',
  '| Source |\n| --- |\n| [Link](https://example.com/) |',
  '[Prose](https://example.com/prose) and <https://example.com/auto>',
  'Finish',
].join('\n\n');
const events: string[] = [];
const context: NoteContext = {
  sources: [
    {
      id: 'book',
      citekey: 'smith',
      type: 'article',
      title: 'Research',
      authors: [],
      collectionIds: [],
      tags: [],
      attachments: [],
      createdAt: '',
      updatedAt: '',
      highlights: [
        {
          id: 'passage',
          sourceId: 'book',
          text: 'Quote',
          attachmentSha256: 'a'.repeat(64),
          color: 'amber',
          anchor: { kind: 'pdf', page: 4, rects: [] },
          annotation: 'Original\nSecond\nThird\nFourth',
          createdAt: '',
          updatedAt: '',
        },
      ],
    },
  ],
  livePreview: true,
  noteLinks: createNoteLinkIndex([target]),
  noteOptions: [{ note: target, detail: target.path }],
  openNote: (path) => events.push(path),
  jump: (_id, page) => events.push(`page ${page}`),
  openReader: (id) => events.push(id),
  openExternal: (url) => events.push(url),
};
const parent = document.body;
function mountTouch() {
  const editor = createMarkdownEditor({
    parent,
    doc,
    context,
    nativeSelection: true,
    keyboardShortcuts: false,
    dragAndDrop: false,
    preview: {
      tables: 'rendered',
      hoverCards: false,
      highlightTransfer: false,
    },
  });
  return editor;
}
let view = mountTouch();
export function setText(text: string) {
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    selection: { anchor: text.length },
  });
  view.focus();
}
export function find() {
  openSearchPanel(view);
}
export function readText() {
  return view.state.doc.toString();
}
export function mountDesktop() {
  view.destroy();
  view = createMarkdownEditor({
    parent,
    doc,
    context: {
      ...context,
      highlights: {
        async update(_source, id, changes) {
          events.push(`${id} ${changes.annotation ?? changes.color}`);
        },
        async delete() {
          throw new Error('unexpected delete');
        },
      },
    },
    extensions: remoteCursorDecorations(() => [
      {
        key: 'key',
        userId: 'alice',
        name: 'Alice',
        color: 'red',
        anchor: 1,
        head: 3,
        receivedAt: Date.now(),
      },
    ]),
  });
  view.dispatch({ effects: refreshPresenceEffect.of(1) });
}
export function addCitationSource() {
  const current = view.state.field(noteContext);
  refreshNotes(view, {
    ...current,
    sources: [
      ...current.sources,
      { ...current.sources[0], id: 'later', citekey: 'miller' },
    ],
  });
}
export function switchMode(livePreview: boolean) {
  refreshNotes(view, { ...view.state.field(noteContext), livePreview });
}
export function runFormatting() {
  view.dispatch({ selection: { anchor: 0, head: 5 } });
  markdownFormatting.bold(view);
  const changed = view.state.doc.toString().startsWith('**Start**');
  undo(view);
  return changed && view.state.doc.toString() === doc;
}
export function mountTypst() {
  view.destroy();
  view = createTypstEditor({
    parent,
    doc: '= Chapter\nHello',
    extensions: EditorState.readOnly.of(true),
  });
}
export let report: WritingReport | undefined;
export function mountProofreading() {
  view.destroy();
  view = createMarkdownEditor({
    parent,
    doc: 'She go.',
    context,
    extensions: writingExtensions('markdown', (next) => {
      report = next;
    }),
  });
  view.dispatch({
    effects: setWritingContext.of({
      mode: 'markdown',
      docId: 'test',
      enabled: true,
      revision: 1,
      dictionaryWords: new Set(),
      academicWords: new Set(),
      ignoredWords: new Set(),
      backend: {
        async check({ text, cursorUtf16 }) {
          if (cursorUtf16 != null || !/^She go\b/.test(text)) return [];
          const range = { from: 4, to: 6, word: 'go' };
          return [
            {
              ...range,
              kind: 'style',
              rule: 'style',
              message: 'Consider revising.',
              suggestions: [],
            },
            {
              ...range,
              kind: 'grammar',
              rule: 'agreement',
              message: 'Check agreement.',
              suggestions: ['goes'],
            },
          ];
        },
      },
    }),
  });
}
export function destroy() {
  view.destroy();
}
export function readEvents() {
  return events;
}
