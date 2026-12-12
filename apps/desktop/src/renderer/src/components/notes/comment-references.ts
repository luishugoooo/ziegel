import type { SourceItem } from '@ziegel/shared';
import { annotationReferences } from '../../../../shared/annotation-references';
import { formatApaCitation } from '../citations/apa';
import type { NoteContext } from './note-context';

export interface CommentPart {
  from: number;
  text: string;
  note?: { path?: string };
  source?: { id: string; title: string };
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
    if (from < start) continue;
    let part: CommentPart;
    if ('link' in ref) {
      const target = index?.resolve(ref.link);
      part = {
        from,
        text: target?.title ?? ref.link.title,
        note: { path: target?.path },
      };
    } else {
      const source = sources.get(ref.citekey);
      if (!source) continue;
      part = {
        from,
        text: formatApaCitation(source, ref.form),
        source: { id: source.id, title: source.title },
      };
    }
    if (start < from)
      parts.push({ from: start, text: text.slice(start, from) });
    parts.push(part);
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
