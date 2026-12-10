import type { MarkdownConfig } from '@lezer/markdown';

const highlightDelimiter = { resolve: 'Highlight', mark: 'HighlightMark' };
let isSourceLineStart: ((position: number) => boolean) | undefined;

export const noteTextSyntax: MarkdownConfig = {
  defineNodes: [highlightDelimiter.resolve, highlightDelimiter.mark],
  wrap(parse, input) {
    // Inline contexts can also start inside a heading, list item, or table cell.
    const startsLine = (position: number) =>
      position === 0 || input.read(position - 1, position) === '\n';
    return {
      get parsedPos() {
        return parse.parsedPos;
      },
      get stoppedAt() {
        return parse.stoppedAt;
      },
      stopAt: (position) => parse.stopAt(position),
      advance() {
        const previous = isSourceLineStart;
        isSourceLineStart = startsLine;
        try {
          return parse.advance();
        } finally {
          isSourceLineStart = previous;
        }
      },
    };
  },
  parseInline: [
    {
      name: highlightDelimiter.resolve,
      parse(context, next, position) {
        if (next !== 61 || context.char(position + 1) !== 61) return -1;

        const before = context.slice(
          Math.max(context.offset, position - 1),
          position,
        );
        const after = context.slice(position + 2, position + 3);
        if (before === '=' || before === '<' || after === '=' || after === '>')
          return -1;
        if (/[\p{L}\p{N}]/u.test(before) && /[\p{L}\p{N}]/u.test(after))
          return -1;

        return context.addDelimiter(
          highlightDelimiter,
          position,
          position + 2,
          /\S/.test(after),
          /\S/.test(before),
        );
      },
    },
    {
      name: 'LineCode',
      after: 'InlineCode',
      parse(context, next, position) {
        if (next !== 96 || !isSourceLineStart?.(position)) return -1;

        // The regular code parser has already tried to find a closing run.
        const newline = context.text.indexOf('\n', position - context.offset);
        const end = newline < 0 ? context.end : context.offset + newline;
        const line = context.slice(position, end);
        const marker = /^`{1,2}(?!`)/.exec(line)?.[0];
        if (!marker || !line.slice(marker.length).trim()) return -1;

        return context.addElement(
          context.elt('InlineCode', position, end, [
            context.elt('CodeMark', position, position + marker.length),
          ]),
        );
      },
    },
  ],
};
