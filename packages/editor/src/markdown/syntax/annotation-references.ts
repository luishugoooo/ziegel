import type { SourceItem } from '@ziegel/shared';
import { formatApaCitation } from '../../citations/apa-format';
import {
  findMarkdownCitations,
  inNonCitationTree,
  type KnownCitekeyLookup,
  type ParsedMarkdownCitation,
} from '../../citations/markdown-citation-syntax';
import { annotationLinks } from './note-links';
import { noteMarkdown } from './note-math-syntax';

type AnnotationReference =
  ReturnType<typeof annotationLinks>[number] | ParsedMarkdownCitation;

export function annotationReferences(
  text: string,
  sources: KnownCitekeyLookup,
) {
  if (!text.includes('[[') && !text.includes('@')) return [];
  const tree = noteMarkdown.language.parser.parse(text);
  const refs: AnnotationReference[] = annotationLinks(text, tree);
  if (!text.includes('@')) return refs;
  for (const citation of findMarkdownCitations(text, 0, sources)) {
    if (!inNonCitationTree(tree, citation.from)) refs.push(citation);
  }
  return refs.sort((a, b) => a.from - b.from);
}

type Rewrite =
  | { kind: 'merge'; from: string; to: string }
  | {
      kind: 'copy';
      keys: ReadonlyMap<string, string>;
      destinationKeys: ReadonlySet<string>;
    };

export function rewriteAnnotation(
  text: string,
  sources: ReadonlyMap<string, SourceItem>,
  rewrite: Rewrite,
) {
  let result = '';
  let cursor = 0;
  const keys =
    rewrite.kind === 'merge' && !sources.has(rewrite.from)
      ? new Set([rewrite.from, ...sources.keys()])
      : sources;
  for (const ref of annotationReferences(text, keys)) {
    if (ref.from < cursor) continue;
    if ('link' in ref) {
      // Notes do not travel with copied sources. A path may identify another note there.
      if (rewrite.kind === 'merge') continue;
      result += text.slice(cursor, ref.from) + ref.link.title;
      cursor = ref.to;
      continue;
    }
    if (
      rewrite.kind === 'copy' &&
      ref.items.some(
        ({ citekey }) =>
          !rewrite.keys.has(citekey) &&
          (sources.has(citekey) || rewrite.destinationKeys.has(citekey)),
      )
    ) {
      // A mix of static attribution and live keys isn't a valid citation group.
      // Split it so each remaining citation still resolves in the destination.
      result +=
        text.slice(cursor, ref.from) +
        ref.items
          .map((item) => {
            const key = rewrite.keys.get(item.citekey);
            if (key) return `[@${key}${text.slice(item.keyTo, item.to)}]`;
            const source = sources.get(item.citekey);
            if (source)
              return formatApaCitation(source, ref.form, item.locator);
            const mention = rewrite.destinationKeys.has(item.citekey)
              ? item.citekey
              : `@${item.citekey}`;
            return item.locator ? `${mention}, ${item.locator}` : mention;
          })
          .join('; ');
      cursor = ref.to;
      continue;
    }
    for (const item of ref.items) {
      const key =
        rewrite.kind === 'copy'
          ? rewrite.keys.get(item.citekey)
          : item.citekey === rewrite.from
            ? rewrite.to
            : undefined;
      if (!key) continue;
      result += text.slice(cursor, item.keyFrom + 1) + key;
      cursor = item.keyTo;
    }
  }
  return result + text.slice(cursor);
}
