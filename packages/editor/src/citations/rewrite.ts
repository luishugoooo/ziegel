import type { SourceItem } from '@ziegel/shared';
import { rewriteAnnotation } from '../markdown/syntax/annotation-references';
import {
  applyEdits,
  collectTypstSyntaxTokens,
  findTypstSupplementClose,
  parseTypstCallArguments,
  quoteTypstString,
  type TextEdit,
  unquoteTypstString,
} from '../typst/syntax';

const exactTypstReferenceKey =
  /^[\p{L}\p{N}_](?:[\p{L}\p{N}_:.+/-]*[\p{L}\p{N}_])?$/u;

/**
 * Rewrite Markdown `@citekey` citations from `fromKey` to `toKey`, skipping
 * escaped `@` tokens, email-like tokens, longer citekeys with `fromKey` as a
 * prefix, and literal Markdown contexts (code, HTML, links, and math).
 */
export function rewriteMarkdownCitations(
  markdown: string,
  fromKey: string,
  toKey: string,
  sources: ReadonlyMap<string, SourceItem> = new Map(),
): string {
  if (!fromKey || !toKey || fromKey === toKey) return markdown;
  if (!markdown.includes(`@${fromKey}`)) return markdown;
  return rewriteAnnotation(markdown, sources, {
    kind: 'merge',
    from: fromKey,
    to: toKey,
  });
}

/**
 * Rewrite Typst bibliography citations (`@key`, `#cite(<key>)`,
 * `#cite(label("key"))`, and non-shadowed `#ref(<key>)` / `#ref(label("key"))`)
 * from `fromKey` to `toKey`, skipping comments, raw blocks, code strings, math,
 * and local Typst label definitions.
 */
export function rewriteTypstCitations(
  typst: string,
  fromKey: string,
  toKey: string,
): string {
  if (!fromKey || !toKey || fromKey === toKey || !typst.includes(fromKey))
    return typst;

  const tokens = collectTypstSyntaxTokens(typst);
  const localLabels = new Set<string>();
  for (const tok of tokens) {
    if (tok.name === 'tagName') localLabels.add(tok.text.slice(1, -1));
  }

  const shadowedByLocalLabel = localLabels.has(fromKey);
  const refReplacement = exactTypstReferenceKey.test(toKey)
    ? `@${toKey}`
    : `#ref(<${toKey}>)`;
  const edits: TextEdit[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (
      tok.name === 'labelName' &&
      tok.text === `@${fromKey}` &&
      !shadowedByLocalLabel
    ) {
      const close =
        refReplacement.startsWith('#ref') && tokens[i + 1]?.from === tok.to
          ? findTypstSupplementClose(tokens, i + 1)
          : -1;
      if (close !== -1) {
        const end = tokens[close].to;
        // Leave the content in place so nested citations can be rewritten too.
        edits.push({
          from: tok.from,
          to: tok.to,
          insert: `#ref(<${toKey}>, supplement: `,
        });
        edits.push({ from: end, to: end, insert: ')' });
      } else edits.push({ from: tok.from, to: tok.to, insert: refReplacement });
      continue;
    }

    if (tok.name !== 'variableName.function') continue;
    const isCite = tok.text === 'cite' || tok.text === '#cite';
    const isRef = tok.text === 'ref' || tok.text === '#ref';
    if (!isCite && (!isRef || shadowedByLocalLabel)) continue;
    if (tokens[i + 1]?.text !== '(') continue;

    const firstPositional = parseTypstCallArguments(tokens, i + 1).find(
      (entry) => !entry.name,
    );
    const args = firstPositional
      ? tokens.slice(firstPositional.valueStartIdx, firstPositional.endIdx + 1)
      : [];
    const [arg, open, key, close] = args;
    if (
      args.length === 1 &&
      arg.name === 'tagName_atom' &&
      arg.text === `<${fromKey}>`
    ) {
      edits.push({ from: arg.from, to: arg.to, insert: `<${toKey}>` });
      continue;
    }
    if (
      args.length === 4 &&
      arg.name === 'variableName.function' &&
      arg.text === 'label' &&
      open.text === '(' &&
      key.name === 'string' &&
      close.text === ')' &&
      unquoteTypstString(key.text) === fromKey
    ) {
      edits.push({
        from: key.from,
        to: key.to,
        insert: quoteTypstString(toKey),
      });
    }
  }

  return applyEdits(typst, edits);
}
