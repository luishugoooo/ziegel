import type { SourceItem } from '@ziegel/shared';
import {
  type CitationForm,
  formatApaCitation,
} from '../../citations/apa-format';
import {
  findMarkdownCitations,
  inNonCitationTree,
} from '../../citations/markdown-citation-syntax';
import { annotationLinks } from './note-links';
import { noteMarkdown } from './note-math-syntax';

type AnnotationReference =
  | ReturnType<typeof annotationLinks>[number]
  | {
      from: number;
      to: number;
      citekey: string;
      form: CitationForm;
      keyFrom: number;
      keyTo: number;
    };

// Annotations support flat note links and single citations, never nested embeds.
export function annotationReferences(
  text: string,
  sources: ReadonlyMap<string, SourceItem>,
) {
  if (!text.includes('[[') && !text.includes('@')) return [];
  const tree = noteMarkdown.language.parser.parse(text);
  const refs: AnnotationReference[] = annotationLinks(text, tree);
  if (!text.includes('@')) return refs;
  for (const { from, to, items, form } of findMarkdownCitations(
    text,
    0,
    sources,
  )) {
    if (items.length !== 1 || items[0].locator || inNonCitationTree(tree, from))
      continue;
    const { citekey, keyFrom, keyTo } = items[0];
    refs.push({ from, to, citekey, keyFrom, keyTo, form });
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
  for (const ref of annotationReferences(text, sources)) {
    if (ref.from < cursor) continue;
    if ('link' in ref) {
      // Notes do not travel with copied sources. A path may identify another note there.
      if (rewrite.kind === 'merge') continue;
      result += text.slice(cursor, ref.from) + ref.link.title;
      cursor = ref.to;
      continue;
    }
    if (rewrite.kind === 'merge' && ref.citekey !== rewrite.from) continue;
    const key =
      rewrite.kind === 'merge' ? rewrite.to : rewrite.keys.get(ref.citekey);
    if (key) {
      result += text.slice(cursor, ref.keyFrom + 1) + key;
      cursor = ref.keyTo;
    } else {
      const original = sources.get(ref.citekey);
      // Keep unknown @mentions as prose unless the destination would turn them into a citation.
      if (
        !original &&
        rewrite.kind === 'copy' &&
        !rewrite.destinationKeys.has(ref.citekey)
      )
        continue;
      result +=
        text.slice(cursor, ref.from) +
        (original ? formatApaCitation(original, ref.form) : ref.citekey);
      cursor = ref.to;
    }
  }
  return result + text.slice(cursor);
}
