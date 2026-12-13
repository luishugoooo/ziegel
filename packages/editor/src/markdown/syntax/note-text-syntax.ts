import type { MarkdownConfig } from '@lezer/markdown';

const highlightDelimiter = { resolve: 'Highlight', mark: 'HighlightMark' };
const wordCharacter = /[\p{L}\p{N}]/u;
let isSourceLineEnd: ((position: number) => boolean) | undefined;

export function isHighlightDelimiter(before: string, after: string) {
  return (
    before !== '=' &&
    before !== '<' &&
    after !== '=' &&
    after !== '>' &&
    !(wordCharacter.test(before) && wordCharacter.test(after))
  );
}

export const noteTextSyntax: MarkdownConfig = {
  defineNodes: [highlightDelimiter.resolve, highlightDelimiter.mark],
  wrap(parse, input) {
    // An inline context can end before the source line, such as in a table cell.
    const endsLine = (position: number) =>
      position === input.length ||
      /[\r\n]/.test(input.read(position, position + 1));
    return {
      get parsedPos() {
        return parse.parsedPos;
      },
      get stoppedAt() {
        return parse.stoppedAt;
      },
      stopAt: (position) => parse.stopAt(position),
      advance() {
        const previous = isSourceLineEnd;
        isSourceLineEnd = endsLine;
        try {
          return parse.advance();
        } finally {
          isSourceLineEnd = previous;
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
        if (!isHighlightDelimiter(before, after)) return -1;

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
        if (
          next !== 96 ||
          context.char(position - 1) === 96 ||
          context.hasOpenLink
        )
          return -1;

        const markerEnd =
          position + (context.char(position + 1) === 96 ? 2 : 1);
        const after = context.slice(markerEnd, markerEnd + 1);
        if (after === '`' || !/\S/.test(after)) return -1;

        // The regular code parser has already tried to find a closing run.
        const newline = context.text.indexOf('\n', position - context.offset);
        const end = newline < 0 ? context.end : context.offset + newline;
        if (!isSourceLineEnd?.(end)) return -1;

        return context.addElement(
          context.elt('InlineCode', position, end, [
            context.elt('CodeMark', position, markerEnd),
          ]),
        );
      },
    },
  ],
};
