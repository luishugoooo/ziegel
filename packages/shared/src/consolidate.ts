import { authorSortKey, stripAuthorAffiliations } from './authors.js';
import { fetchWithRetry as request } from './http-client.js';
import {
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractPmid,
  isArxivDoi,
} from './identifiers.js';
import { record, withoutEmptySourceFields } from './metadata-fields.js';
import { authorSurnameOverlap, meaningfulWords } from './metadata-matching.js';
import { resolveArxiv } from './providers/arxiv.js';
import { lookupDoi, searchCrossrefByTitle } from './providers/crossref.js';
import { resolvePubmed } from './providers/europepmc.js';
import { lookupIsbn } from './providers/isbn.js';
import {
  openAlexMetadata,
  searchOpenAlexByTitle,
} from './providers/openalex.js';
import {
  firstAuthorKey,
  firstAuthorMatches,
  isCorruptedOrPlaceholderTitle,
  subtitleAwareTitleSimilarity,
  supplementaryTitle,
  titleSimilarity,
} from './title-matching.js';
import type {
  MetadataConsolidationResult,
  MetadataLookupResult,
  SourceItem,
} from './types.js';

type Fetch = typeof globalThis.fetch;

function consolidateResult(
  local: MetadataLookupResult['source'],
  metadata: MetadataLookupResult,
  provider: NonNullable<MetadataConsolidationResult['provider']>,
): MetadataConsolidationResult {
  const remote = metadata.source;
  const source = withoutEmptySourceFields({
    ...local,
    ...remote,
    arxivId: local.arxivId ?? remote.arxivId,
    isbn:
      (metadata.resolvedFrom === 'isbn'
        ? extractIsbn(remote.isbn ?? '')
        : undefined) ??
      extractIsbn(local.isbn ?? '') ??
      extractIsbn(remote.isbn ?? '') ??
      local.isbn,
    type:
      remote.type === 'misc'
        ? (local.type ?? remote.type)
        : (remote.type ?? local.type),
    abstract:
      (local.abstract?.length ?? 0) > (remote.abstract?.length ?? 0)
        ? local.abstract
        : remote.abstract,
    tags:
      local.tags || remote.tags
        ? [...new Set([...(local.tags ?? []), ...(remote.tags ?? [])])]
        : undefined,
  });
  return {
    source,
    upgraded: true,
    provider,
    ...(metadata.pdfUrl ? { pdfUrl: metadata.pdfUrl } : {}),
    ...(metadata.pdfUrls?.length ? { pdfUrls: metadata.pdfUrls } : {}),
  };
}

export interface MetadataConsolidationOptions {
  candidateDois?: string[];
  candidateIsbns?: string[];
  trustedIdentifier?: boolean;
  titleIsFallback?: boolean;
}

export async function consolidateMetadata(
  local: MetadataLookupResult['source'],
  fetchImpl: Fetch = globalThis.fetch,
  options?: MetadataConsolidationOptions,
): Promise<MetadataConsolidationResult> {
  const meaningful = meaningfulWords(local.title);
  const genericTitle =
    options?.titleIsFallback ||
    isCorruptedOrPlaceholderTitle(local.title) ||
    /^(?:(?:untitled|document|pdf)(?:[ -]?\d+)?$|https?:\/\/)|\.(?:pdf|docx?|tex)$/i.test(
      local.title,
    ) ||
    !local.title.trim().includes(' ');
  const supplement = /_(?:app|supp|suppl|si|appendix)\b.*$/i;
  const localDoi = extractDoi(local.doi ?? '')?.toLowerCase();
  const dois = new Set(
    [localDoi, ...(options?.candidateDois ?? [])]
      .map((value) => extractDoi(value ?? '')?.toLowerCase())
      .filter((doi) => doi !== undefined),
  );
  const localArxivId =
    extractArxivId(local.arxivId ?? '') ?? extractArxivId(localDoi ?? '');
  const arxivDois = [...dois].filter((doi) => isArxivDoi(doi));
  const candidateArxivId = arxivDois.map(extractArxivId).find(Boolean);
  const realTitle = !genericTitle && meaningful.length >= 2;
  const arxivId = localArxivId ?? (realTitle ? candidateArxivId : undefined);
  const checked = new Set<string>();
  const tryDoi = async (doi: string) => {
    const parent = realTitle ? doi.replace(supplement, '') : doi;
    const secondary = doi !== localDoi;
    if (secondary && !realTitle) return;
    if (checked.has(parent)) return;
    checked.add(parent);
    const match = await lookupDoi(parent, fetchImpl).catch(() => undefined);
    if (!match) return;
    const candidate = match.metadata.source;
    const titleScore = subtitleAwareTitleSimilarity(
      local.title,
      candidate.title,
    );
    if (
      realTitle &&
      (supplement.test(candidate.doi ?? '') ||
        supplementaryTitle.test(candidate.title) ||
        (parent !== doi && titleScore < 0.85))
    )
      return;
    const authorOverlap = local.authors?.some((author) =>
      candidate.authors?.some((other) => firstAuthorMatches([author], [other])),
    );
    // Alternative identifiers may come from citations or other editions.
    if (secondary && titleScore < (authorOverlap ? 0.7 : 0.85)) return;
    const venueOverlap =
      local.venue &&
      candidate.venue &&
      subtitleAwareTitleSimilarity(local.venue, candidate.venue) >= 0.5;
    if (
      !(options?.trustedIdentifier && parent === localDoi) &&
      realTitle &&
      titleScore < 0.35 &&
      local.authors?.length &&
      !authorOverlap &&
      !venueOverlap
    )
      return;
    return consolidateResult(local, match.metadata, match.provider);
  };

  if (localDoi && !isArxivDoi(localDoi)) {
    const match = await tryDoi(localDoi);
    if (match) {
      if (localArxivId) match.source.arxivId = localArxivId;
      return match;
    }
  }

  if (arxivId) {
    const metadata = await resolveArxiv(arxivId, fetchImpl).catch(
      () => undefined,
    );
    if (
      metadata &&
      (localArxivId ||
        subtitleAwareTitleSimilarity(local.title, metadata.source.title) >=
          0.85)
    ) {
      const { doi, venue } = metadata.source;
      const unversioned = (id: string) => id.toLowerCase().replace(/v\d+$/, '');
      const preprint = consolidateResult(
        local,
        {
          ...metadata,
          source: {
            ...metadata.source,
            doi:
              doi ??
              arxivDois.find((candidate) => {
                const id = extractArxivId(candidate);
                return id && unversioned(id) === unversioned(arxivId);
              }),
          },
        },
        'arxiv',
      );
      if (!doi || isArxivDoi(doi)) return preprint;
      const publication = await lookupDoi(doi, fetchImpl).catch(
        () => undefined,
      );
      const published = (source?: Partial<SourceItem>) =>
        !!source?.type && !['preprint', 'misc'].includes(source.type);
      const openAlex = !published(publication?.metadata.source)
        ? await request(
            `https://api.openalex.org/works/https://doi.org/${doi.split('/').map(encodeURIComponent).join('/')}`,
            fetchImpl,
            'application/json',
          )
            .then(async (response) =>
              openAlexMetadata(record(await response.json())),
            )
            .catch(() => undefined)
        : undefined;
      const match = published(publication?.metadata.source)
        ? publication
        : openAlex && published(openAlex.source)
          ? { metadata: openAlex, provider: 'openalex' as const }
          : undefined;
      if (!match) return preprint;
      return consolidateResult(
        preprint.source,
        {
          ...match.metadata,
          source: {
            ...match.metadata.source,
            venue: match.metadata.source.venue ?? venue,
          },
          pdfUrl: preprint.pdfUrl ?? match.metadata.pdfUrl,
        },
        match.provider,
      );
    }
  }
  for (const doi of dois) {
    const match = await tryDoi(doi);
    if (match) return match;
  }
  const pmid = local.pmid ?? extractPmid(local.url ?? '');
  if (pmid) {
    const metadata = await resolvePubmed(pmid, fetchImpl).catch(
      () => undefined,
    );
    if (metadata) return consolidateResult(local, metadata, 'europepmc');
  }
  if (local.type === 'book' || local.type === 'misc' || !local.venue) {
    const localIsbn = extractIsbn(local.isbn ?? '');
    for (const isbn of new Set(
      [localIsbn, ...(options?.candidateIsbns ?? [])].map((value) =>
        extractIsbn(value ?? ''),
      ),
    )) {
      if (!isbn || (isbn !== localIsbn && !realTitle)) continue;
      const match = await lookupIsbn(
        isbn,
        fetchImpl,
        ({ source }) =>
          source.type === 'book' &&
          (genericTitle ||
            meaningful.length < 2 ||
            (subtitleAwareTitleSimilarity(local.title, source.title) >= 0.7 &&
              (!local.authors?.length ||
                !source.authors?.length ||
                firstAuthorMatches(local.authors, source.authors)))),
      );
      if (match)
        return consolidateResult(
          { ...local, isbn },
          { ...match.metadata, resolvedFrom: 'isbn' },
          match.provider,
        );
    }
  }
  const last = firstAuthorKey(local.authors)
    ? stripAuthorAffiliations(authorSortKey(local.authors?.[0]))
    : undefined;
  if (
    !genericTitle &&
    (meaningful.length >= 3 || (meaningful.length === 2 && last))
  ) {
    const providers = [
      { provider: 'crossref', search: searchCrossrefByTitle },
      { provider: 'openalex', search: searchOpenAlexByTitle },
    ] as const;
    const responses = await Promise.allSettled(
      providers.map(async ({ provider, search }) =>
        (await search(local.title, last, fetchImpl)).map((metadata) => ({
          metadata,
          provider,
          score: subtitleAwareTitleSimilarity(
            local.title,
            metadata.source.title,
          ),
        })),
      ),
    );
    const candidates = responses.flatMap((response) =>
      response.status === 'fulfilled' ? response.value : [],
    );
    const accepted = candidates.filter(({ metadata: { source }, score }) => {
      const authorMatch = firstAuthorMatches(local.authors, source.authors);
      const overlapCount = authorSurnameOverlap(local.authors, source.authors);
      const yearClose =
        !local.year ||
        !source.year ||
        Math.abs(Number(local.year) - Number(source.year)) <= 2;
      const prefixDotIndex = local.title.lastIndexOf('. ');
      const titleBeforeVenue =
        prefixDotIndex > 0 ? local.title.slice(0, prefixDotIndex).trim() : '';
      const leakedVenueMatch =
        Boolean(titleBeforeVenue) &&
        meaningfulWords(titleBeforeVenue).length >= 3 &&
        subtitleAwareTitleSimilarity(titleBeforeVenue, source.title) >= 0.95 &&
        authorMatch &&
        yearClose;
      const strongMultiAuthorMatch =
        score >= 0.95 &&
        meaningful.length >= 4 &&
        yearClose &&
        overlapCount >= 2;
      const unambiguous =
        (score >= 0.92 &&
          authorMatch &&
          (yearClose || meaningful.length >= 4)) ||
        (score >= 0.96 && !local.authors?.length && meaningful.length >= 6) ||
        strongMultiAuthorMatch ||
        leakedVenueMatch;
      return (
        !supplementaryTitle.test(source.title) &&
        !supplement.test(source.doi ?? '') &&
        (unambiguous ||
          (meaningful.length > 2 &&
            score >= 0.85 &&
            yearClose &&
            (!local.authors?.length || !source.authors?.length || authorMatch)))
      );
    });
    const topScore = Math.max(...accepted.map(({ score }) => score));
    const published = (source: Partial<SourceItem>) =>
      Number(
        [
          'article',
          'inproceedings',
          'book',
          'incollection',
          'techreport',
        ].includes(source.type ?? ''),
      );
    const yearDistance = (source: Partial<SourceItem>) =>
      local.year
        ? source.year
          ? Math.abs(Number(local.year) - Number(source.year))
          : 1000
        : 0;
    const completeness = (source: Partial<SourceItem>) =>
      Number(!!source.authors?.length) + Number(!!source.venue);
    const fullSimilarity = (source: Partial<SourceItem>) =>
      titleSimilarity(local.title, source.title ?? '');
    const best = accepted
      .filter(({ score }) => topScore - score <= 0.05)
      .sort((a, b) => {
        const left = a.metadata.source;
        const right = b.metadata.source;
        const fullDelta = fullSimilarity(right) - fullSimilarity(left);
        return (
          published(right) - published(left) ||
          (Math.abs(fullDelta) >= 0.15 ? Math.sign(fullDelta) : 0) ||
          (left.type === 'preprint' &&
          right.type === 'preprint' &&
          left.year &&
          right.year
            ? Number(left.year) - Number(right.year)
            : 0) ||
          yearDistance(left) - yearDistance(right) ||
          completeness(right) - completeness(left) ||
          b.score - a.score
        );
      })[0];
    if (best) return consolidateResult(local, best.metadata, best.provider);
  }
  return { source: local, upgraded: false };
}
