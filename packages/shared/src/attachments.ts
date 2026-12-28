import { isLegalFilenameSegment } from './paths.js';
import type {
  AttachmentKind,
  FreehandStroke,
  HighlightAnchor,
  HighlightColor,
  HighlightRect,
  SourceAttachment,
  SourceHighlight,
  SourceItem,
  TextQuoteAnchor,
} from './types.js';

export const STORED_ATTACHMENT_EXTENSIONS = ['.pdf', '.epub', '.html'] as const;
export const IMPORTABLE_ATTACHMENT_EXTENSIONS = [
  '.pdf',
  '.epub',
  '.html',
  '.htm',
] as const;

const sha256Pattern = /^[a-f0-9]{64}$/;
const highlightColors = new Set<HighlightColor>([
  'amber',
  'ziegel',
  'sage',
  'slate',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isValidSha256(value: unknown): value is string {
  return typeof value === 'string' && sha256Pattern.test(value);
}

export function attachmentKindForExtension(
  extension: string,
): AttachmentKind | undefined {
  switch (extension.toLowerCase()) {
    case '.pdf':
      return 'pdf';
    case '.epub':
      return 'epub';
    case '.html':
    case '.htm':
      return 'snapshot';
    default:
      return undefined;
  }
}

export function storedAttachmentKindForExtension(
  extension: string,
): AttachmentKind | undefined {
  switch (extension.toLowerCase()) {
    case '.pdf':
      return 'pdf';
    case '.epub':
      return 'epub';
    case '.html':
      return 'snapshot';
    default:
      return undefined;
  }
}

export function attachmentExtensionForKind(
  kind: AttachmentKind,
): '.pdf' | '.epub' | '.html' {
  switch (kind) {
    case 'pdf':
      return '.pdf';
    case 'epub':
      return '.epub';
    case 'snapshot':
      return '.html';
  }
}

export function attachmentLabel(kind: AttachmentKind): string {
  switch (kind) {
    case 'pdf':
      return 'PDF';
    case 'epub':
      return 'EPUB';
    case 'snapshot':
      return 'Snapshot';
  }
}

/**
 * Returns the attachment kind for a stored workspace-relative path `sources/<file>`.
 * Enforces exactly one legal filename under `sources/` with `.pdf`, `.epub`, or `.html`.
 */
export function storedAttachmentKindForPath(
  path: unknown,
): AttachmentKind | undefined {
  if (typeof path !== 'string' || !path.startsWith('sources/'))
    return undefined;
  const filename = path.slice('sources/'.length);
  if (!filename || filename.includes('/') || !isLegalFilenameSegment(filename))
    return undefined;
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return undefined;
  return storedAttachmentKindForExtension(filename.slice(dot));
}

export function attachmentKindForFilePath(
  filePath: string,
): AttachmentKind | undefined {
  const normalized = filePath.replace(/\\/g, '/');
  const name = normalized.slice(normalized.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return undefined;
  return attachmentKindForExtension(name.slice(dot));
}

export function isDenseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) return false;
  }
  return true;
}

export function isValidSourceAttachment(
  value: unknown,
): value is SourceAttachment {
  if (!isRecord(value)) return false;
  const kind = storedAttachmentKindForPath(value.path);
  return (
    kind !== undefined &&
    value.kind === kind &&
    (value.name === undefined ||
      (typeof value.name === 'string' && !!value.name.trim())) &&
    isValidSha256(value.sha256) &&
    (value.pageLabels === undefined ||
      (kind === 'pdf' &&
        isDenseArray(value.pageLabels) &&
        value.pageLabels.every((label) => typeof label === 'string')))
  );
}

export function isValidHighlightRect(value: unknown): value is HighlightRect {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFiniteNumber(value.width) &&
    isFiniteNumber(value.height) &&
    value.x >= 0 &&
    value.y >= 0 &&
    value.width >= 0 &&
    value.height >= 0 &&
    value.x <= 1 &&
    value.y <= 1 &&
    value.width <= 1 &&
    value.height <= 1
  );
}

export function isValidFreehandStroke(value: unknown): value is FreehandStroke {
  if (!isRecord(value)) return false;
  if (!isFiniteNumber(value.width) || value.width <= 0 || value.width > 0.2)
    return false;
  if (
    value.style !== undefined &&
    value.style !== 'highlighter' &&
    value.style !== 'pen'
  )
    return false;
  if (!isDenseArray(value.points) || value.points.length === 0) return false;
  return value.points.every(
    (point) =>
      isRecord(point) &&
      isFiniteNumber(point.x) &&
      isFiniteNumber(point.y) &&
      point.x >= 0 &&
      point.x <= 1 &&
      point.y >= 0 &&
      point.y <= 1,
  );
}

export function isValidTextQuoteAnchor(
  value: unknown,
): value is TextQuoteAnchor {
  if (!isRecord(value)) return false;
  return (
    typeof value.exact === 'string' &&
    value.exact.length > 0 &&
    typeof value.prefix === 'string' &&
    typeof value.suffix === 'string' &&
    typeof value.start === 'number' &&
    typeof value.end === 'number' &&
    Number.isSafeInteger(value.start) &&
    Number.isSafeInteger(value.end) &&
    value.start >= 0 &&
    value.end > value.start
  );
}

export function isValidSpineHref(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.startsWith('/'))
    return false;
  if (/[\0\\]/.test(value)) return false;
  const parts = value.split('/');
  return parts.every(
    (part) => part.length > 0 && part !== '.' && part !== '..',
  );
}

export function isValidHighlightAnchor(
  value: unknown,
): value is HighlightAnchor {
  if (!isRecord(value)) return false;
  if (value.kind === 'pdf') {
    if (
      typeof value.page !== 'number' ||
      !Number.isSafeInteger(value.page) ||
      value.page < 1
    )
      return false;
    if (!isDenseArray(value.rects) || !value.rects.every(isValidHighlightRect))
      return false;
    if (
      value.strokes !== undefined &&
      (!isDenseArray(value.strokes) ||
        !value.strokes.every(isValidFreehandStroke))
    )
      return false;
    if (value.continuations !== undefined) {
      if (!isDenseArray(value.continuations) || value.strokes?.length) {
        return false;
      }
      let previousPage = value.page;
      for (const part of value.continuations) {
        if (
          !isRecord(part) ||
          typeof part.page !== 'number' ||
          !Number.isSafeInteger(part.page) ||
          part.page <= previousPage ||
          !isDenseArray(part.rects) ||
          !part.rects.length ||
          !part.rects.every(isValidHighlightRect)
        )
          return false;
        previousPage = part.page;
      }
    }
    return value.rects.length > 0 || Boolean(value.strokes?.length);
  }
  if (value.kind === 'snapshot') {
    return value.sectionIndex === 0 && isValidTextQuoteAnchor(value.quote);
  }
  if (value.kind === 'epub') {
    return (
      typeof value.sectionIndex === 'number' &&
      Number.isSafeInteger(value.sectionIndex) &&
      value.sectionIndex >= 0 &&
      isValidSpineHref(value.spineHref) &&
      isValidTextQuoteAnchor(value.quote)
    );
  }
  return false;
}

export function isValidHighlightColor(value: unknown): value is HighlightColor {
  return (
    typeof value === 'string' && highlightColors.has(value as HighlightColor)
  );
}

export function isValidSourceHighlight(
  value: unknown,
  expectedSourceId?: string,
): value is SourceHighlight {
  if (!isRecord(value)) return false;
  if (
    typeof value.id !== 'string' ||
    !value.id ||
    typeof value.sourceId !== 'string' ||
    !value.sourceId ||
    (expectedSourceId !== undefined && value.sourceId !== expectedSourceId)
  )
    return false;
  if (!isValidSha256(value.attachmentSha256)) return false;
  if (!isValidHighlightAnchor(value.anchor)) return false;
  if (typeof value.text !== 'string') return false;
  if (value.annotation !== undefined && typeof value.annotation !== 'string')
    return false;
  if (value.section !== undefined && typeof value.section !== 'string')
    return false;
  if (!isValidHighlightColor(value.color)) return false;
  if (value.author !== undefined) {
    if (
      !isRecord(value.author) ||
      typeof value.author.id !== 'string' ||
      !value.author.id.trim() ||
      typeof value.author.name !== 'string' ||
      !value.author.name.trim()
    )
      return false;
  }
  return (
    typeof value.createdAt === 'string' && typeof value.updatedAt === 'string'
  );
}

export function isFreehandHighlight(
  highlight: Pick<SourceHighlight, 'anchor'>,
): boolean {
  return (
    highlight.anchor.kind === 'pdf' && Boolean(highlight.anchor.strokes?.length)
  );
}

export function highlightPage(
  highlight: Pick<SourceHighlight, 'anchor'>,
): number | undefined {
  return highlight.anchor.kind === 'pdf' ? highlight.anchor.page : undefined;
}

type AttachmentSet = Pick<SourceItem, 'attachments'>;

export function sourceAttachments(source: AttachmentSet): SourceAttachment[] {
  return [...source.attachments];
}

export function primaryAttachment(
  source: AttachmentSet,
): SourceAttachment | undefined {
  return source.attachments[0];
}

export function sourceAttachment(source: AttachmentSet, hash?: string) {
  if (hash === undefined) return source.attachments[0];
  return source.attachments.find((file) => file.sha256 === hash);
}

export function attachmentName(file: SourceAttachment) {
  return file.name?.trim() || file.path.slice('sources/'.length);
}

export function secondaryAttachmentName(
  source: AttachmentSet,
  file: SourceAttachment,
) {
  return source.attachments[0]?.sha256 === file.sha256
    ? undefined
    : attachmentName(file);
}

export function attachmentDisplayName(
  source: AttachmentSet,
  file: SourceAttachment,
) {
  return file.name?.trim() || secondaryAttachmentName(source, file);
}

export function attachmentMenuLabel(
  source: AttachmentSet,
  file: SourceAttachment,
) {
  return (
    attachmentDisplayName(source, file) ??
    `Primary ${attachmentLabel(file.kind)}`
  );
}

export function setSourceAttachments(
  source: AttachmentSet,
  files: SourceAttachment[],
) {
  source.attachments = [
    ...new Map(files.map((file) => [file.sha256, file])).values(),
  ];
}

export function appendAttachment(
  source: AttachmentSet,
  file: SourceAttachment,
) {
  if (sourceAttachment(source, file.sha256)) return false;
  if (
    file.kind !== 'snapshot' &&
    source.attachments.length > 0 &&
    source.attachments.every((existing) => existing.kind === 'snapshot')
  ) {
    source.attachments = [file, ...source.attachments];
  } else {
    source.attachments = [...source.attachments, file];
  }
  return true;
}

export function promoteAttachment(
  source: AttachmentSet,
  hash?: string,
): SourceAttachment | undefined {
  const file = sourceAttachment(source, hash);
  if (!file) return undefined;
  setSourceAttachments(source, [
    file,
    ...source.attachments.filter((other) => other !== file),
  ]);
  return file;
}

export function removeAttachment(
  source: AttachmentSet,
  hash?: string,
): SourceAttachment | undefined {
  const file = sourceAttachment(source, hash);
  if (!file) return undefined;
  setSourceAttachments(
    source,
    source.attachments.filter((other) => other !== file),
  );
  return file;
}

export function renameAttachment(
  source: AttachmentSet,
  hash: string | undefined,
  name: string,
): SourceAttachment | undefined {
  const file = sourceAttachment(source, hash);
  if (!file) return undefined;
  if (typeof name !== 'string' || !name.trim() || name.length > 255) {
    throw new Error('Enter an attachment name of up to 255 characters.');
  }
  file.name = name.trim();
  return file;
}
