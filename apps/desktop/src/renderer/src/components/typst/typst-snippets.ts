import {
  type CompletionSource,
  snippetCompletion,
} from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';

const section = { name: 'Snippets' };
const snippets = [
  snippetCompletion(
    `table(
\tcolumns: (1fr, 1fr),
\ttable.header([\${1:Column A}], [\${2:Column B}]),
\t[\${3:First value}], [\${4:Second value}],
)\${0}`,
    { label: 'table', detail: 'Two-column table', section },
  ),
  snippetCompletion(
    `figure(
\timage("\${1:image.png}", width: \${2:80%}),
\tcaption: [\${3:Caption}],
) <\${4:fig-example}>\${0}`,
    { label: 'figure', detail: 'Image with caption and label', section },
  ),
  snippetCompletion(`outline(depth: \${1:2})\${0}`, {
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
  const { name } = syntaxTree(context.state).resolveInner(from, -1);
  if (
    ['lineComment', 'blockComment', 'string', 'string.special'].includes(name)
  )
    return null;

  return { from, options: snippets, validFor: /^[\w-]*$/ };
};
