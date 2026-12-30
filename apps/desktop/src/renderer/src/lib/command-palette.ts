import { fuzzy } from '@ziegel/editor/citations';
import {
  arxivDoi,
  authorSortKey,
  type Collection,
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractPmcid,
  formatAuthorName,
  httpUrl,
  type NoteSummary,
  type SearchHit,
  type SourceItem,
  sourceIdentifiers,
  sourceTypeLabels,
  type TypstFileSummary,
  type WorkspaceRegistryEntry,
} from '@ziegel/shared';
import { collectionPath } from './sources';
import { readStorageRecord, saveDebounced } from './storage';

export const paletteZones = {
  abs: 'abstract',
  body: 'body',
  cap: 'caption',
  ref: 'reference',
  hl: 'highlight',
  note: 'note',
} as const satisfies Record<string, SearchHit['zone']>;

export type PaletteZoneKey = keyof typeof paletteZones;
export const paletteZoneKeys: PaletteZoneKey[] = [
  'abs',
  'body',
  'cap',
  'ref',
  'hl',
  'note',
];
export const paletteZonePrompts: Record<PaletteZoneKey, string> = {
  abs: 'abstracts',
  body: 'body text',
  cap: 'captions',
  ref: 'references',
  hl: 'highlights',
  note: 'notes',
};
export const paletteZoneNames: Record<SearchHit['zone'], string> = {
  abstract: 'Abstract',
  body: 'Body',
  caption: 'Caption',
  reference: 'Reference',
  highlight: 'Highlight',
  note: 'Note',
};

const zoneAliases: Record<string, PaletteZoneKey> = {
  abs: 'abs',
  abstract: 'abs',
  body: 'body',
  cap: 'cap',
  caption: 'cap',
  ref: 'ref',
  reference: 'ref',
  hl: 'hl',
  highlight: 'hl',
  note: 'note',
};

export interface DetectedIdentifier {
  kind: 'doi' | 'arxiv' | 'isbn' | 'pmid' | 'pmcid' | 'url';
  label: string;
  value: string;
  lookupInput: string;
}

export interface ParsedPaletteQuery {
  trimmed: string;
  mode: 'all' | 'commands' | 'sources';
  zones: PaletteZoneKey[];
  primaryZone?: PaletteZoneKey;
  text: string;
  terms: string[];
  atScope?: { sourceQuery: string; passageQuery: string };
  identifier?: DetectedIdentifier;
}

export interface CompoundPassagePlan {
  sourceIds: string[];
  query: string;
  explicit: boolean;
}

export function normalizeForSearch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/ß/g, 'ss')
    .toLowerCase();
}

function splitWords(normalized: string): string[] {
  return normalized.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** True when two short normalized strings differ by at most 1 Damerau-Levenshtein edit. */
export function isWithinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a === b) return true;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    if (
      i + 1 < a.length &&
      a[i] === b[i + 1] &&
      a[i + 1] === b[i] &&
      a.slice(i + 2) === b.slice(i + 2)
    ) {
      return true;
    }
    return a.slice(i + 1) === b.slice(i + 1);
  }
  return a.length < b.length
    ? a.slice(i) === b.slice(i + 1)
    : a.slice(i + 1) === b.slice(i);
}

function scoreTerm(term: string, field: string): number {
  if (!term || !field) return -1;
  if (field === term) return 100;
  if (field.startsWith(term))
    return 90 - Math.min(10, (field.length - term.length) * 0.2);

  const words = splitWords(field);
  for (let i = 0; i < words.length; i++) {
    if (words[i] === term) return 84 - Math.min(8, i * 1.5);
  }
  for (let i = 0; i < words.length; i++) {
    if (words[i].startsWith(term)) return 76 - Math.min(10, i * 1.5);
  }
  if (term.length >= 2 && words.length >= term.length) {
    const pos = words
      .map((w) => w[0] ?? '')
      .join('')
      .indexOf(term);
    if (pos === 0) return 72;
    if (pos > 0) return 64;
  }
  const sub = field.indexOf(term);
  if (sub >= 0) return 60 - Math.min(15, sub * 0.3);

  if (term.length >= 4) {
    for (const word of words) {
      if (isWithinOneEdit(term, word)) return 48;
      if (
        word.length > term.length &&
        isWithinOneEdit(term, word.slice(0, term.length))
      ) {
        return 40;
      }
    }
  }
  if (term.length < 2) return -1;
  const f = fuzzy(term, field, Math.min(term.length * 2, 12));
  return f >= 0 ? Math.min(35, f + 10) : -1;
}

export function scoreWeightedFields(
  terms: readonly string[],
  fullQuery: string,
  fields: ReadonlyArray<{ text: string; weight: number }>,
): number {
  if (!terms.length) return 0;
  const normalized = fields
    .filter((f) => f.text)
    .map((f) => ({ text: normalizeForSearch(f.text), weight: f.weight }));
  if (!normalized.length) return -1;

  let total = 0;
  for (const term of terms) {
    let best = -1;
    for (const field of normalized) {
      const s = scoreTerm(term, field.text);
      if (s > 0) best = Math.max(best, s * field.weight);
    }
    if (best <= 0) return -1;
    total += best;
  }

  let score = total / terms.length;
  if (terms.length > 1) {
    const q = normalizeForSearch(fullQuery);
    let bonus = 0;
    for (const field of normalized) {
      if (field.text === q) bonus = Math.max(bonus, 36 * field.weight);
      else if (field.text.startsWith(q))
        bonus = Math.max(bonus, 30 * field.weight);
      else if (field.text.includes(q))
        bonus = Math.max(bonus, 24 * field.weight);
    }
    score += bonus;
  }
  return score;
}

export function detectQueryIdentifier(
  input: string,
): DetectedIdentifier | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  const withoutScheme = trimmed.replace(
    /^(?:doi|arxiv|pmid|pmcid|isbn)\s*:?\s*/i,
    '',
  );
  if (!withoutScheme || /\s/.test(withoutScheme)) return undefined;

  const doi = extractDoi(trimmed);
  if (doi)
    return {
      kind: 'doi',
      label: `DOI ${doi}`,
      value: doi.toLowerCase(),
      lookupInput: doi,
    };

  const arxiv = extractArxivId(trimmed);
  if (arxiv) {
    return {
      kind: 'arxiv',
      label: `arXiv:${arxiv}`,
      value: arxiv.toLowerCase().replace(/v\d+$/, ''),
      lookupInput: `arXiv:${arxiv}`,
    };
  }

  const pmcid = extractPmcid(trimmed);
  if (pmcid && /^(?:https?:\/\/|pmc)/i.test(trimmed)) {
    return {
      kind: 'pmcid',
      label: pmcid,
      value: pmcid.toUpperCase(),
      lookupInput: pmcid,
    };
  }

  const pmid = trimmed.match(
    /^(?:PMID\s*:?\s*|https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/)(\d{1,9})\/?$/i,
  )?.[1];
  if (pmid)
    return {
      kind: 'pmid',
      label: `PMID:${pmid}`,
      value: pmid,
      lookupInput: `PMID:${pmid}`,
    };

  if (/^[\dXx–—−-]+$/.test(withoutScheme)) {
    const isbn = extractIsbn(withoutScheme);
    if (isbn && withoutScheme.replace(/[^0-9xX]/g, '').length >= 10) {
      return {
        kind: 'isbn',
        label: `ISBN ${isbn}`,
        value: isbn,
        lookupInput: isbn,
      };
    }
  }

  if (!/\s/.test(trimmed)) {
    const url = httpUrl(trimmed);
    if (url) {
      return {
        kind: 'url',
        label: url.hostname.replace(/^www\./, ''),
        value: url.href.toLowerCase(),
        lookupInput: url.href,
      };
    }
  }
  return undefined;
}

export function sourceMatchesIdentifier(
  source: SourceItem,
  identifier: DetectedIdentifier,
): boolean {
  const ids = sourceIdentifiers(source);
  switch (identifier.kind) {
    case 'doi': {
      if (ids.DOI === identifier.value) return true;
      const arxiv = extractArxivId(identifier.value)
        ?.toLowerCase()
        .replace(/v\d+$/, '');
      return Boolean(arxiv && ids.arXiv === arxiv);
    }
    case 'arxiv':
      return (
        ids.arXiv === identifier.value || ids.DOI === arxivDoi(identifier.value)
      );
    case 'isbn':
      return ids.ISBN === identifier.value;
    case 'pmid':
      return ids.PMID === identifier.value;
    case 'pmcid':
      return ids.PMCID === identifier.value;
    case 'url':
      return (
        source.url !== undefined &&
        httpUrl(source.url)?.href.toLowerCase() === identifier.value
      );
  }
}

export function parsePaletteQuery(raw: string): ParsedPaletteQuery {
  const trimmed = raw.trim();
  if (!trimmed) return { trimmed, mode: 'all', zones: [], text: '', terms: [] };

  if (trimmed.startsWith('>')) {
    const text = trimmed.slice(1).trim();
    return {
      trimmed,
      mode: 'commands',
      zones: [],
      text,
      terms: normalizeForSearch(text).split(/\s+/).filter(Boolean),
    };
  }

  const identifier = detectQueryIdentifier(trimmed);
  if (identifier) {
    return {
      trimmed,
      mode: 'all',
      zones: [],
      text: trimmed,
      terms: normalizeForSearch(trimmed).split(/\s+/).filter(Boolean),
      identifier,
    };
  }

  let mode: ParsedPaletteQuery['mode'] = 'all';
  let body = trimmed;
  if (body.startsWith('@')) {
    mode = 'sources';
    body = body.slice(1).trimStart();
  }

  const zones: PaletteZoneKey[] = [];
  const free: string[] = [];
  for (const token of body.split(/\s+/).filter(Boolean)) {
    const colon = token.indexOf(':');
    const zone =
      colon > 0 ? zoneAliases[token.slice(0, colon).toLowerCase()] : undefined;
    if (zone) {
      if (!zones.includes(zone)) zones.push(zone);
      const rest = token.slice(colon + 1);
      if (rest) free.push(rest);
    } else {
      free.push(token);
    }
  }

  const atScope =
    mode === 'sources' && free.length >= 2
      ? { sourceQuery: free[0], passageQuery: free.slice(1).join(' ') }
      : undefined;

  const text = free.join(' ');
  return {
    trimmed,
    mode,
    zones,
    primaryZone: zones.length === 1 ? zones[0] : undefined,
    text,
    terms: normalizeForSearch(text).split(/\s+/).filter(Boolean),
    atScope,
  };
}

export function scoreSource(
  source: SourceItem,
  parsed: ParsedPaletteQuery,
  collections: Collection[],
): number {
  if (parsed.identifier && sourceMatchesIdentifier(source, parsed.identifier)) {
    return 165;
  }
  if (!parsed.terms.length) return parsed.mode === 'sources' ? 65 : 0;

  return scoreWeightedFields(parsed.terms, parsed.text, [
    { text: source.title, weight: 1.05 },
    { text: source.citekey, weight: parsed.mode === 'sources' ? 1.18 : 1.08 },
    { text: source.authors.map(authorSortKey).join(' '), weight: 1.02 },
    { text: source.authors.map(formatAuthorName).join(' '), weight: 0.98 },
    { text: source.year ?? '', weight: 0.88 },
    {
      text: [source.doi, source.arxivId, source.isbn, source.pmid, source.pmcid]
        .filter(Boolean)
        .join(' '),
      weight: 1.15,
    },
    { text: source.tags.join(' '), weight: 0.84 },
    {
      text: source.collectionIds
        .map((id) => collectionPath(collections, id))
        .filter(Boolean)
        .join(' '),
      weight: 0.8,
    },
    { text: source.venue ?? '', weight: 0.78 },
    {
      text: [
        source.publisher,
        sourceTypeLabels[source.type],
        ...(source.editors ?? []).map(formatAuthorName),
        ...(source.translators ?? []).map(formatAuthorName),
      ]
        .filter(Boolean)
        .join(' '),
      weight: 0.68,
    },
  ]);
}

export function scoreNote(
  note: NoteSummary,
  parsed: ParsedPaletteQuery,
  noteCollections: Collection[],
): number {
  if (!parsed.terms.length) return 0;
  const rel = note.path
    .replace(/^notes\//, '')
    .replace(/\.(?:md|zcanvas)$/i, '');
  const cols = note.collectionIds
    .map((id) => collectionPath(noteCollections, id))
    .filter(Boolean)
    .join(' ');
  return scoreWeightedFields(parsed.terms, parsed.text, [
    { text: note.title, weight: 1.05 },
    { text: rel, weight: 0.92 },
    { text: cols, weight: 0.78 },
  ]);
}

export function scoreTypstFile(
  file: TypstFileSummary,
  parsed: ParsedPaletteQuery,
): number {
  if (!parsed.terms.length) return 0;
  const rel = file.path.replace(/^typst\//, '');
  const base = rel.split('/').at(-1) ?? rel;
  return scoreWeightedFields(parsed.terms, parsed.text, [
    { text: base.replace(/\.typ$/i, ''), weight: 1.05 },
    { text: base, weight: 1.02 },
    { text: rel, weight: 0.94 },
  ]);
}

export function scoreCommand(
  command: { label: string; keywords?: string },
  parsed: ParsedPaletteQuery,
): number {
  if (!parsed.terms.length) return 0;
  return scoreWeightedFields(parsed.terms, parsed.text, [
    { text: command.label, weight: 1.05 },
    { text: command.keywords ?? '', weight: 0.78 },
  ]);
}

export function scoreWorkspace(
  entry: Pick<WorkspaceRegistryEntry, 'name' | 'path'>,
  parsed: ParsedPaletteQuery,
): number {
  if (!parsed.terms.length) return 0;
  return scoreWeightedFields(parsed.terms, parsed.text, [
    { text: entry.name, weight: 1.0 },
    { text: entry.path, weight: 0.7 },
  ]);
}

function sourceIdentityTokens(source: SourceItem): Set<string> {
  const tokens = new Set<string>();
  const add = (value?: string) => {
    if (!value) return;
    for (const w of splitWords(normalizeForSearch(value))) {
      if (w.length >= 2) tokens.add(w);
    }
  };
  add(source.citekey);
  for (const author of source.authors) {
    add(authorSortKey(author));
    if (author.kind === 'person' && author.first) add(author.first);
  }
  if (source.year) tokens.add(source.year);
  return tokens;
}

function matchesIdentity(term: string, identity: ReadonlySet<string>): boolean {
  if (identity.has(term)) return true;
  if (term.length < 3) return false;
  for (const token of identity) {
    if (token.startsWith(term)) return true;
  }
  return false;
}

/** Detect `@source passage` or natural `author passage` compound queries. */
export function planCompoundPassageSearch(
  sources: readonly SourceItem[],
  parsed: ParsedPaletteQuery,
): CompoundPassagePlan | null {
  if (!sources.length) return null;

  if (parsed.atScope) {
    const scopeTerm = normalizeForSearch(parsed.atScope.sourceQuery);
    const query = parsed.atScope.passageQuery.trim();
    if (!scopeTerm || query.length < 2) return null;
    const sourceIds = sources
      .map((s) => ({
        id: s.id,
        score: scoreWeightedFields([scopeTerm], scopeTerm, [
          { text: s.citekey, weight: 1.2 },
          { text: s.authors.map(authorSortKey).join(' '), weight: 1.1 },
          { text: s.authors.map(formatAuthorName).join(' '), weight: 1.0 },
          { text: s.title, weight: 0.9 },
        ]),
      }))
      .filter((e) => e.score >= 55)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map((e) => e.id);
    return sourceIds.length ? { sourceIds, query, explicit: true } : null;
  }

  if (parsed.mode !== 'all' || parsed.terms.length < 2 || parsed.identifier) {
    return null;
  }

  const buckets = new Map<
    string,
    { matched: number; query: string; sourceIds: string[] }
  >();
  for (const source of sources) {
    const identity = sourceIdentityTokens(source);
    let matched = 0;
    const remaining: string[] = [];
    for (const term of parsed.terms) {
      if (matchesIdentity(term, identity)) matched++;
      else remaining.push(term);
    }
    const query = remaining.join(' ');
    if (!matched || query.length < 2) continue;
    const key = `${matched}\0${query}`;
    const bucket = buckets.get(key) ?? { matched, query, sourceIds: [] };
    bucket.sourceIds.push(source.id);
    buckets.set(key, bucket);
  }

  let best: { matched: number; query: string; sourceIds: string[] } | undefined;
  for (const bucket of buckets.values()) {
    if (bucket.sourceIds.length > 10) continue;
    if (
      !best ||
      bucket.matched > best.matched ||
      (bucket.matched === best.matched &&
        bucket.sourceIds.length < best.sourceIds.length)
    ) {
      best = bucket;
    }
  }
  return best
    ? { sourceIds: best.sourceIds, query: best.query, explicit: false }
    : null;
}

export function mergeAndDiversifyHits(
  generalHits: readonly SearchHit[],
  scopedHits: readonly SearchHit[],
  options: { maxPerSource?: number; limit?: number } = {},
): Array<{ hit: SearchHit; paletteScore: number; scoped: boolean }> {
  const maxPerSource = options.maxPerSource ?? 3;
  const limit = options.limit ?? 24;
  const seen = new Set<string>();
  const combined: Array<{
    hit: SearchHit;
    paletteScore: number;
    scoped: boolean;
  }> = [];

  for (const hit of scopedHits) {
    if (seen.has(hit.id)) continue;
    seen.add(hit.id);
    combined.push({ hit, paletteScore: hit.score * 46 + 24, scoped: true });
  }

  const perSource = new Map<string, number>();
  for (const hit of generalHits) {
    if (seen.has(hit.id)) continue;
    if (hit.sourceId && maxPerSource > 0) {
      const count = perSource.get(hit.sourceId) ?? 0;
      if (count >= maxPerSource) continue;
      perSource.set(hit.sourceId, count + 1);
    }
    seen.add(hit.id);
    combined.push({ hit, paletteScore: hit.score * 46, scoped: false });
  }

  return combined
    .sort((a, b) => b.paletteScore - a.paletteScore)
    .slice(0, limit);
}

// --- Lightweight MRU list (last 12 workspace items + last 8 global commands) ---

const MRU_STORAGE_KEY = 'ziegel:v1:palette-mru';

function readMru(): { global: string[]; workspaces: Record<string, string[]> } {
  const raw = readStorageRecord(MRU_STORAGE_KEY);
  return {
    global: Array.isArray(raw.global)
      ? raw.global.filter((v): v is string => typeof v === 'string')
      : [],
    workspaces:
      raw.workspaces &&
      typeof raw.workspaces === 'object' &&
      !Array.isArray(raw.workspaces)
        ? (raw.workspaces as Record<string, string[]>)
        : {},
  };
}

export function recordPaletteRecent(key: string, workspaceId?: string): void {
  const data = readMru();
  const isGlobal =
    key.startsWith('cmd:') ||
    key.startsWith('workspace:') ||
    key.startsWith('remote-workspace:');
  if (isGlobal || !workspaceId) {
    data.global = [key, ...data.global.filter((k) => k !== key)].slice(0, 8);
  } else {
    const prev = Array.isArray(data.workspaces[workspaceId])
      ? data.workspaces[workspaceId]
      : [];
    data.workspaces = {
      ...data.workspaces,
      [workspaceId]: [key, ...prev.filter((k) => k !== key)].slice(0, 12),
    };
  }
  saveDebounced(MRU_STORAGE_KEY, data, 150);
}

export function loadPaletteRecents(workspaceId?: string): {
  workspace: string[];
  global: string[];
} {
  const data = readMru();
  return {
    workspace:
      workspaceId && Array.isArray(data.workspaces[workspaceId])
        ? data.workspaces[workspaceId]
        : [],
    global: data.global,
  };
}
