import type { SourceItem } from '@ziegel/shared';
import { annotationLinks } from '../../../../shared/note-links';
import { noteMarkdown } from '../../../../shared/note-math-syntax';
import { formatApaCitation } from '../citations/apa';
import {
  findMarkdownCitations,
  inNonCitationTree,
} from '../citations/markdown-citations';
import type { NoteContext } from './note-context';

export interface CommentPart {
  from: number;
  text: string;
  note?: { path?: string };
  source?: { id: string; title: string };
}

// Comments have flat references only. Never feed an annotation through the
// note renderer, even if it contains pasted embed markup.
export function annotationParts(
  text: string,
  index: NoteContext['noteLinks'],
  sources: ReadonlyMap<string, SourceItem>,
): CommentPart[] {
  const references: (CommentPart & { to: number })[] = annotationLinks(
    text,
  ).map(({ from, to, link }) => {
    const target = index?.resolve(link);
    return {
      from,
      to,
      text: target?.title ?? link.title,
      note: { path: target?.path },
    };
  });
  if (text.includes('@')) {
    const tree = noteMarkdown.language.parser.parse(text);
    for (const { from, to, items, form } of findMarkdownCitations(
      text,
      0,
      sources,
    )) {
      if (
        items.length !== 1 ||
        items[0].locator ||
        inNonCitationTree(tree, from)
      )
        continue;
      const source = sources.get(items[0].citekey);
      if (source)
        references.push({
          from,
          to,
          text: formatApaCitation(source, form),
          source: { id: source.id, title: source.title },
        });
    }
    references.sort((a, b) => a.from - b.from);
  }
  const parts: CommentPart[] = [];
  let start = 0;
  for (const ref of references) {
    if (ref.from < start) continue;
    if (start < ref.from)
      parts.push({ from: start, text: text.slice(start, ref.from) });
    parts.push(ref);
    start = ref.to;
  }
  if (start < text.length) parts.push({ from: start, text: text.slice(start) });
  return parts;
}

export function annotationText(
  text: string,
  index: NoteContext['noteLinks'],
  sources: ReadonlyMap<string, SourceItem>,
) {
  if (!text.includes('[[') && !text.includes('@')) return text;
  return annotationParts(text, index, sources)
    .map((part) => part.text)
    .join('');
}
