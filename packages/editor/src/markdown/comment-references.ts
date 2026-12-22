import type { SourceItem } from '@ziegel/shared';
import {
  formatApaCitation,
  formatApaGroupItem,
  resolveLocatorPage,
} from '../citations/apa';
import type { NoteContext } from './note-context';
import { annotationReferences } from './syntax/annotation-references';

export interface CommentPart {
  from: number;
  text: string;
  note?: { path?: string };
  source?: { id: string; title: string; page?: number };
}

export function annotationParts(
  text: string,
  index: NoteContext['noteLinks'],
  sources: ReadonlyMap<string, SourceItem>,
): CommentPart[] {
  const parts: CommentPart[] = [];
  let start = 0;
  for (const ref of annotationReferences(text, sources)) {
    const { from, to } = ref;
    if (
      from < start ||
      ('items' in ref && ref.items.every((item) => !sources.has(item.citekey)))
    )
      continue;
    if (start < from)
      parts.push({ from: start, text: text.slice(start, from) });
    if ('link' in ref) {
      const target = index?.resolve(ref.link);
      parts.push({
        from,
        text: target?.title ?? ref.link.title,
        note: { path: target?.path },
      });
    } else {
      const grouped = ref.items.length > 1;
      if (grouped) parts.push({ from, text: '(' });
      for (const [i, item] of ref.items.entries()) {
        if (i) parts.push({ from: ref.items[i - 1].to, text: '; ' });
        const source = sources.get(item.citekey);
        const pos = grouped ? item.from : from;
        if (!source) {
          parts.push({
            from: pos,
            text: text.slice(pos, grouped ? item.to : to),
          });
          continue;
        }
        parts.push({
          from: pos,
          text: grouped
            ? formatApaGroupItem(source, item.locator)
            : formatApaCitation(source, ref.form, item.locator),
          source: {
            id: source.id,
            title: source.title,
            page: resolveLocatorPage(
              item.locator,
              source.attachments[0]?.pageLabels,
            ),
          },
        });
      }
      if (grouped) parts.push({ from: to - 1, text: ')' });
    }
    start = to;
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
