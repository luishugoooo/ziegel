import {
  type Collection,
  formatAuthorName,
  LOCAL_READ_KEY,
  matchesRules,
  type NoteSummary,
  type SmartCollection,
  type SourceItem,
  type WorkspaceData,
} from '@ziegel/shared/cli';
import { CliError } from './types';

export function isSourceRead(
  source: SourceItem,
  readerKey: string | null = LOCAL_READ_KEY,
): boolean {
  return Boolean(readerKey && source.readBy?.includes(readerKey));
}

export function formatSourceAuthors(source: SourceItem): string {
  if (!source.authors.length) return '';
  return source.authors.map(formatAuthorName).join(', ');
}

export function matchesSourceQuery(source: SourceItem, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const tokens = needle.split(/\s+/).filter(Boolean);
  const haystack = [
    source.id,
    source.citekey,
    source.title,
    source.year ?? '',
    source.venue ?? '',
    source.publisher ?? '',
    source.abstract ?? '',
    source.doi ?? '',
    source.url ?? '',
    source.arxivId ?? '',
    source.isbn ?? '',
    source.pmid ?? '',
    source.pmcid ?? '',
    source.openAlexId ?? '',
    ...source.attachments.flatMap((a) => [a.path, a.name ?? '']),
    ...source.authors.map(formatAuthorName),
    ...source.tags,
  ]
    .join(' ')
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function resolveCollection(
  collections: readonly Collection[],
  selector: string,
): Collection {
  const trimmed = selector.trim();
  const byId = collections.find((c) => c.id === trimmed);
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  const exact = collections.filter((c) => c.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new CliError(
      `Multiple collections match "${selector}". Specify by ID: ${exact.map((c) => c.id).join(', ')}`,
    );
  }
  throw new CliError(`Collection not found: ${selector}`);
}

export function resolveSmartCollection(
  smartCollections: readonly SmartCollection[] | undefined,
  selector: string,
): SmartCollection {
  const list = smartCollections ?? [];
  const trimmed = selector.trim();
  const byId = list.find((item) => item.id === trimmed);
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  const exact = list.filter((item) => item.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new CliError(
      `Multiple smart collections match "${selector}". Specify by ID: ${exact.map((item) => item.id).join(', ')}`,
    );
  }
  throw new CliError(`Smart collection not found: ${selector}`);
}

export function resolveSource(
  sources: readonly SourceItem[],
  selector: string,
): SourceItem {
  const trimmed = selector.trim();
  if (!trimmed) throw new CliError('A source identifier is required.', 2);

  const byId = sources.find((s) => s.id === trimmed);
  if (byId) return byId;

  const citekey = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
  const byCitekey = sources.find((s) => s.citekey === citekey);
  if (byCitekey) return byCitekey;

  const lower = citekey.toLowerCase();
  const byCitekeyCI = sources.filter((s) => s.citekey.toLowerCase() === lower);
  if (byCitekeyCI.length === 1) return byCitekeyCI[0];

  const byTitleExact = sources.filter(
    (s) => s.title.toLowerCase() === trimmed.toLowerCase(),
  );
  if (byTitleExact.length === 1) return byTitleExact[0];

  if (trimmed.startsWith('@'))
    throw new CliError(
      `Citation key not found: ${trimmed}`,
      1,
      'SOURCE_NOT_FOUND',
    );
  const byQuery = sources.filter((s) => matchesSourceQuery(s, trimmed));
  if (byQuery.length === 1) return byQuery[0];
  if (byQuery.length > 1) {
    const preview = byQuery
      .slice(0, 5)
      .map((s) => `  - ${s.citekey} (${s.id}): ${s.title}`)
      .join('\n');
    throw new CliError(
      `Ambiguous source selector "${selector}" matched ${byQuery.length} sources:\n${preview}\nUse the citekey or source ID to disambiguate.`,
      1,
      'AMBIGUOUS_SOURCE',
    );
  }

  throw new CliError(`Source not found: ${selector}`, 1, 'SOURCE_NOT_FOUND');
}

export function evaluateSmartCollection(
  workspace: WorkspaceData,
  smartCollection: SmartCollection,
  readerKey: string | null = LOCAL_READ_KEY,
): SourceItem[] {
  return workspace.sources.filter((source) => {
    if (
      smartCollection.collection &&
      !source.collectionIds.includes(smartCollection.collection)
    ) {
      return false;
    }
    if (
      smartCollection.query &&
      !matchesSourceQuery(source, smartCollection.query)
    ) {
      return false;
    }
    return matchesRules(
      source,
      smartCollection,
      isSourceRead(source, readerKey),
    );
  });
}

export function filterSources(
  workspace: WorkspaceData,
  options: {
    tags?: string[];
    collection?: string;
    smartCollection?: string;
    read?: boolean;
    query?: string;
    readerKey?: string | null;
  },
): SourceItem[] {
  const readerKey =
    options.readerKey === undefined ? LOCAL_READ_KEY : options.readerKey;
  let sources = [...workspace.sources];

  if (options.smartCollection) {
    const filter = resolveSmartCollection(
      workspace.smartCollections,
      options.smartCollection,
    );
    sources = evaluateSmartCollection(workspace, filter, readerKey);
  }

  if (options.collection) {
    const col = resolveCollection(workspace.collections, options.collection);
    sources = sources.filter((s) => s.collectionIds.includes(col.id));
  }

  if (options.tags?.length) {
    for (const tag of options.tags) {
      const target = tag.trim().toLowerCase();
      sources = sources.filter((s) =>
        s.tags.some((existing) => existing.toLowerCase() === target),
      );
    }
  }

  if (options.read !== undefined) {
    sources = sources.filter(
      (s) => isSourceRead(s, readerKey) === options.read,
    );
  }

  if (options.query) {
    sources = sources.filter((s) => matchesSourceQuery(s, options.query ?? ''));
  }

  return sources;
}

export function resolveNote(
  notes: readonly NoteSummary[],
  selector: string,
): NoteSummary {
  const trimmed = selector.trim().replace(/\\/g, '/');
  const exact = notes.find((n) => n.path === trimmed);
  if (exact) return exact;

  const withPrefix = trimmed.startsWith('notes/')
    ? trimmed
    : `notes/${trimmed}`;
  const withExt = withPrefix.toLowerCase().endsWith('.md')
    ? withPrefix
    : `${withPrefix}.md`;
  const byNormalized = notes.find(
    (n) => n.path.toLowerCase() === withExt.toLowerCase(),
  );
  if (byNormalized) return byNormalized;

  const lower = trimmed.toLowerCase();
  const byNameOrTitle = notes.filter(
    (n) => n.name.toLowerCase() === lower || n.title.toLowerCase() === lower,
  );
  if (byNameOrTitle.length === 1) return byNameOrTitle[0];
  if (byNameOrTitle.length > 1) {
    throw new CliError(
      `Multiple notes match "${selector}". Specify the note path: ${byNameOrTitle.map((n) => n.path).join(', ')}`,
    );
  }

  throw new CliError(`Note not found: ${selector}`);
}
