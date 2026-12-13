import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import {
  formatHighlightBlock,
  formatHighlightEmbed,
  type SourceHighlight,
  scanHighlightEmbeds,
} from '@ziegel/shared';

export const highlightMime = 'application/x-ziegel-highlights';

export function transferHighlight(
  data: DataTransfer,
  highlight: SourceHighlight,
) {
  data.setData(highlightMime, formatHighlightEmbed(highlight.id));
  data.setData('text/plain', formatHighlightBlock(highlight));
}

export function dragHighlight(event: DragEvent, highlight: SourceHighlight) {
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = 'copy';
  transferHighlight(event.dataTransfer, highlight);
}

export function transferredMarkdown(
  data: DataTransfer | null,
  highlights: ReadonlyMap<string, SourceHighlight>,
) {
  const markdown = data?.getData(highlightMime)?.replace(/\r\n?/g, '\n');
  if (!markdown) return;
  const embeds = scanHighlightEmbeds(markdown);
  if (!embeds.length || embeds.some(({ id }) => !highlights.has(id))) return;
  return markdown;
}

export function emptyBlock(state: EditorState, from: number, to: number) {
  return (
    !state.sliceDoc(state.doc.lineAt(from).from, from).trim() &&
    !state.sliceDoc(to, state.doc.lineAt(to).to).trim()
  );
}

export function highlightInsertion(
  state: EditorState,
  from: number,
  to: number,
  markdown: string,
) {
  const first = state.doc.lineAt(from);
  const last = state.doc.lineAt(to);
  const startsWithEmbed =
    scanHighlightEmbeds(markdown.split('\n', 1)[0]).length > 0;
  const endsWithEmbed =
    scanHighlightEmbeds(markdown.slice(markdown.lastIndexOf('\n') + 1)).length >
    0;
  let insert = markdown;
  if (startsWithEmbed && from > first.from) {
    if (state.sliceDoc(first.from, from).trim()) insert = `\n${insert}`;
    else from = first.from;
  }
  let advance = 0;
  if (endsWithEmbed) {
    if (!state.sliceDoc(to, last.to).trim()) to = last.to;
    if (to === last.to && to < state.doc.length) advance = 1;
    else insert += '\n';
  }
  return {
    changes: { from, to, insert },
    selection: { anchor: from + insert.length + advance },
    scrollIntoView: true,
  };
}

export function insertHighlight(
  view: EditorView,
  id: string,
  range: { from: number; to: number } = view.state.selection.main,
) {
  if (view.state.readOnly) return;
  view.dispatch({
    ...highlightInsertion(
      view.state,
      range.from,
      range.to,
      formatHighlightEmbed(id),
    ),
    userEvent: 'input.complete',
  });
  view.focus();
}
