import { EditorView } from '@codemirror/view';
import {
  highlightInsertion,
  highlightMime,
  transferredMarkdown,
} from './highlight-transfer';
import { noteBlocks } from './note-blocks';
import { noteContext } from './note-context';
import { copyHighlightEmbeds, highlightIndex } from './note-highlights';
export const highlightTransfer = EditorView.domEventHandlers({
  paste(event, view) {
    const { state } = view;
    if (state.readOnly || !event.clipboardData?.types.includes(highlightMime))
      return false;
    const markdown = transferredMarkdown(
      event.clipboardData,
      highlightIndex(state.field(noteContext).sources),
    );
    if (!markdown) return false;
    const { from, to } = state.selection.main;
    view.dispatch({
      ...highlightInsertion(state, from, to, markdown),
      userEvent: 'input.paste',
    });
    return true;
  },
  dragover(event, view) {
    if (
      view.state.readOnly ||
      !event.dataTransfer?.types.includes(highlightMime)
    )
      return false;
    event.dataTransfer.dropEffect = 'copy';
    event.preventDefault();
    return false;
  },
  drop(event, view) {
    const { state } = view;
    if (state.readOnly || !event.dataTransfer?.types.includes(highlightMime))
      return false;
    const markdown = transferredMarkdown(
      event.dataTransfer,
      highlightIndex(state.field(noteContext).sources),
    );
    if (!markdown) return false;
    // Drop blocks above or below the whole Markdown line, even when it wraps.
    const y = event.clientY - view.documentTop;
    const block = view.lineBlockAtHeight(y);
    const pos = y < block.top + block.height / 2 ? block.from : block.to;
    view.dispatch({
      ...highlightInsertion(state, pos, pos, markdown),
      userEvent: 'input.drop',
    });
    view.focus();
    return true;
  },
  copy(event, view) {
    const { state } = view;
    const { livePreview, sources } = state.field(noteContext);
    if (!livePreview || !event.clipboardData) return false;
    const selected = view.contentDOM.ownerDocument.getSelection();
    if (selected?.anchorNode && !view.contentDOM.contains(selected.anchorNode))
      return false;
    const text = copyHighlightEmbeds(
      state,
      state.field(noteBlocks).embeds,
      sources,
      event.clipboardData,
    );
    if (text === undefined) return false;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
    return true;
  },
});
