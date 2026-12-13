import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import type { MarkdownConfig } from '@lezer/markdown';
import { noteTextSyntax } from './note-text-syntax';

export const inlineMathNode = 'NoteInlineMath';
export const displayMathNode = 'NoteDisplayMath';

const inlineEquation = /^\$(?![\s$])((?:\\[^\r\n]|[^\\$`\r\n])+?)\$(?![$\d])/;
const singleLineDisplay =
  /^\$\$(?!\$)((?:\\[^\r\n]|[^\\$\r\n])+?)\$\$[ \t]*(?=\r?\n|$)/;
const displayFence = /^\$\$[ \t]*$/;

export function inlineMathAtStart(source: string) {
  const match = inlineEquation.exec(source);
  if (!match || /\s$/.test(match[1])) return;
  return { raw: match[0], tex: match[1] };
}

export function displayMathAtStart(source: string) {
  const match =
    singleLineDisplay.exec(source) ??
    /^\$\$[ \t]*\r?\n((?:(?![ \t]*\r?\n)[^\r\n]+\r?\n)+?) {0,3}\$\$[ \t]*(?=\r?\n|$)/.exec(
      source,
    );
  if (!match?.[1].trim()) return;
  return { raw: match[0], tex: match[1].trim() };
}

const mathSyntax: MarkdownConfig = {
  defineNodes: [inlineMathNode, { name: displayMathNode, block: true }],
  parseInline: [
    {
      name: inlineMathNode,
      parse(context, next, position) {
        if (next !== 36 || context.char(position - 1) === 36) return -1;
        const math = inlineMathAtStart(context.slice(position, context.end));
        return math
          ? context.addElement(
              context.elt(inlineMathNode, position, position + math.raw.length),
            )
          : -1;
      },
    },
  ],
  parseBlock: [
    {
      name: displayMathNode,
      endLeaf(_context, line, leaf) {
        if (displayFence.test(leaf.content.split('\n', 1)[0])) return false;
        const text = line.text.slice(line.pos);
        return (
          displayFence.test(text) ||
          Boolean(singleLineDisplay.exec(text)?.[1].trim())
        );
      },
      parse(context, line) {
        const math = singleLineDisplay.exec(line.text.slice(line.pos));
        if (!math?.[1].trim()) return false;
        context.addElement(
          context.elt(
            displayMathNode,
            context.lineStart + line.pos,
            context.lineStart + line.text.length,
          ),
        );
        context.nextLine();
        return true;
      },
      leaf(context, leaf) {
        if (!displayFence.test(leaf.content)) return null;
        const parent = context.parentType();
        return {
          nextLine(context, line, leaf) {
            if (
              context.parentType() !== parent ||
              !displayFence.test(line.text.slice(line.pos))
            )
              return false;
            if (!leaf.content.includes('\n')) return false;
            const closingMarkers = [...line.markers];
            context.nextLine();
            context.addLeafElement(
              leaf,
              context.elt(
                displayMathNode,
                leaf.start,
                context.prevLineEnd(),
                closingMarkers,
              ),
            );
            return true;
          },
          finish: () => false,
        };
      },
    },
  ],
};

export const noteMarkdown = markdown({
  base: markdownLanguage,
  extensions: [mathSyntax, noteTextSyntax],
  addKeymap: false,
});
