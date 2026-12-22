import { isValidSourceHighlight, sourceAttachment } from './attachments.js';
import { formatHighlightEmbed } from './highlights-markdown.js';
import { isLegalFilenameSegment } from './paths.js';
import {
  extendedTextFields,
  type HighlightAuthor,
  type SourceHighlight,
  type SourceItem,
} from './types.js';

export const editableSourceKeys = [
  'type',
  'title',
  'authors',
  'editors',
  'translators',
  ...extendedTextFields,
  'year',
  'venue',
  'volume',
  'issue',
  'pages',
  'publisher',
  'doi',
  'arxivId',
  'pmid',
  'pmcid',
  'isbn',
  'openAlexId',
  'url',
  'abstract',
  'tags',
  'collectionIds',
] as const;

export type EditableSourceKey = (typeof editableSourceKeys)[number];

export function pickEditableSourceFields<
  T extends Partial<Pick<SourceItem, EditableSourceKey>>,
>(input: T): Partial<Pick<SourceItem, EditableSourceKey>> {
  return Object.fromEntries(
    editableSourceKeys
      .filter((key) => Object.hasOwn(input, key))
      .map((key) => [key, input[key]]),
  );
}

export function sortedUniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}

export function normalizeReadBy(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = sortedUniqueIds(
    value
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  return ids.length ? ids : undefined;
}

export function normalizeHighlightAuthor(
  author: unknown,
): HighlightAuthor | undefined {
  if (author === undefined) return undefined;
  if (
    typeof author !== 'object' ||
    author === null ||
    Array.isArray(author) ||
    typeof (author as { id?: unknown }).id !== 'string' ||
    !(author as { id: string }).id.trim() ||
    typeof (author as { name?: unknown }).name !== 'string' ||
    !(author as { name: string }).name.trim()
  ) {
    throw new Error('Highlight author must include a non-empty id and name.');
  }
  return {
    id: (author as { id: string }).id.trim(),
    name: (author as { name: string }).name.trim(),
  };
}

export function assertValidHighlight(
  highlight: SourceHighlight,
  source: SourceItem,
  options?: { requireAttachmentMatch?: boolean },
): void {
  if (highlight.author !== undefined) {
    highlight.author = normalizeHighlightAuthor(highlight.author);
  }
  if (options?.requireAttachmentMatch) {
    if (!source.attachments.length) {
      throw new Error('Cannot create a highlight without an attachment.');
    }
    if (
      sourceAttachment(source, highlight.attachmentSha256)?.kind !==
      highlight.anchor.kind
    ) {
      throw new Error('The attachment changed before the highlight was saved.');
    }
  }
  if (
    highlight.anchor.kind === 'pdf' &&
    highlight.anchor.strokes?.some((stroke) => stroke.width > 0.2)
  ) {
    throw new Error('Highlight strokes must use normalized coordinates.');
  }
  if (
    !isLegalFilenameSegment(highlight.id) ||
    !isValidSourceHighlight(highlight, source.id)
  ) {
    throw new Error('Invalid highlight payload.');
  }
}

export function assertDeletableHighlight(
  highlight: SourceHighlight,
  source: SourceItem,
): void {
  if (
    !isLegalFilenameSegment(highlight.id) ||
    highlight.sourceId !== source.id
  ) {
    throw new Error('Invalid highlight payload.');
  }
}

export function highlightEmbedInsertion(
  existingMarkdown: string,
  highlightId: string,
): string {
  const gap =
    !existingMarkdown || existingMarkdown.endsWith('\n\n')
      ? ''
      : existingMarkdown.endsWith('\n')
        ? '\n'
        : '\n\n';
  return `${gap}${formatHighlightEmbed(highlightId)}\n\n`;
}
