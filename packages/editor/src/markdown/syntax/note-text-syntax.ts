import type { MarkdownConfig } from '@lezer/markdown';

const highlightDelimiter = { resolve: 'Highlight', mark: 'HighlightMark' };
const wordCharacter = /[\p{L}\p{N}]/u;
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
  ],
};
