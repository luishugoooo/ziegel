import {
  type CompletionSource,
  snippet,
  snippetCompletion,
} from '@codemirror/autocomplete';
import type { EditorView } from '@codemirror/view';
import { isTypstMarkupRange } from '../../../../shared/typst-syntax';
import { isTypstOpaque } from './typst-language';

const section = { name: 'Snippets' };
const blocks = {
  table: `table(
\tcolumns: (1fr, 1fr),
\ttable.header([\${1:Column A}], [\${2:Column B}]),
\t[\${3:First value}], [\${4:Second value}],
)\${0}`,
  figure: `figure(
\timage("\${1:image.png}", width: \${2:80%}),
\tcaption: [\${3:Caption}],
) <\${4:fig-example}>\${0}`,
  outline: `outline(depth: \${1:2})\${0}`,
};

export function insertTypstBlock(label: keyof typeof blocks) {
  return (view: EditorView): boolean => {
    const { state } = view;
    const { from, to } = state.selection.main;
    if (state.readOnly || !isTypstMarkupRange(state.doc, from, to))
      return false;

    const before = state.sliceDoc(state.doc.lineAt(from).from, from);
    const after = state.sliceDoc(to, state.doc.lineAt(to).to);
    const template =
      (before.trim() ? '\n' : '') +
      '#' +
      blocks[label] +
      (after.trim() ? '\n' : '');
    snippet(template)(view, { label }, from, to);
    return true;
  };
}

const snippets = [
  snippetCompletion(blocks.table, {
    label: 'table',
    detail: 'Two-column table',
    section,
  }),
  snippetCompletion(blocks.figure, {
    label: 'figure',
    detail: 'Image with caption and label',
    section,
  }),
  snippetCompletion(blocks.outline, {
    label: 'outline',
    detail: 'Table of contents',
    section,
  }),
  snippetCompletion(`set page("\${1:a4}", margin: \${2:25mm})\${0}`, {
    label: 'set-page',
    detail: 'Paper size and margins',
    section,
  }),
  snippetCompletion(`set heading(numbering: "\${1:1.1}")\${0}`, {
    label: 'set-heading',
    detail: 'Numbered headings',
    section,
  }),
  snippetCompletion(`link("\${1:https://example.com}")[\${2:Link text}]\${0}`, {
    label: 'link',
    detail: 'Link with display text',
    section,
  }),
];

export const typstSnippetSource: CompletionSource = (context) => {
  const prefix = context.matchBefore(/#[\w-]*/);
  if (!prefix || context.state.sliceDoc(prefix.from - 1, prefix.from) === '\\')
    return null;

  const from = prefix.from + 1;
  if (isTypstOpaque(context.state, from, -1)) return null;

  return { from, options: snippets, validFor: /^[\w-]*$/ };
};
