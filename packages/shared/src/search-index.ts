import { scanHighlightEmbeds } from './highlights-markdown.js';
import type { SemanticPdfIndex } from './nosco-contract.js';
import {
  abstractSearchChunk,
  noteSearchChunk,
  type SemanticSearchChunk,
  type SemanticSearchHit,
  type SemanticSearchNote,
  visitHighlightSearchChunks,
  visitPdfSearchChunks,
} from './reader-semantics.js';
import type { SourceItem } from './types.js';

export const zoneWeights: Record<SemanticSearchHit['zone'], number> = {
  abstract: 1.4,
  body: 1.25,
  caption: 1.15,
  highlight: 1.2,
  note: 1.05,
  reference: 0.65,
};

export function searchTokens(text: string) {
  return [...text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu)].map(
    ({ 0: word, index }) => ({
      word: word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(),
      index,
      length: word.length,
    }),
  );
}

export function centeredSnippet(
  text: string,
  index: number,
  length: number,
): string {
  const size = 160;
  if (text.length <= size) return text;
  const start = Math.max(
    0,
    Math.min(
      text.length - size,
      index - Math.floor((size - Math.min(length, size)) / 2),
    ),
  );
  const end = start + size;
  return `${start ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
}

export function computeSearchTermIdf(
  totalChunks: number,
  docFreq: number,
): number {
  const n = Math.max(totalChunks, docFreq);
  return Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5));
}

export function normalizeSearchLimit(limit?: number): number {
  if (limit === undefined) return 30;
  if (Number.isNaN(limit) || limit <= 0) return 0;
  return Number.isFinite(limit) ? Math.trunc(limit) : Number.MAX_SAFE_INTEGER;
}

export function hasSearchPhrase(
  text: string,
  words: readonly string[],
): boolean {
  if (words.length <= 1) return false;
  const tokens = searchTokens(text);
  for (let i = 0; i <= tokens.length - words.length; i++) {
    if (tokens[i].word !== words[0]) continue;
    let matched = true;
    for (let j = 1; j < words.length; j++) {
      if (tokens[i + j].word !== words[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

export function scoreSemanticSearchChunk(
  hit: SemanticSearchChunk,
  text: string,
  words: string[],
  terms: ReadonlySet<string>,
  termWeights?: ReadonlyMap<string, number>,
  totalWeight?: number,
): SemanticSearchHit | undefined {
  const tokens = searchTokens(text);
  const matched = tokens.filter(({ word }) => terms.has(word));
  if (!matched.length) return undefined;
  const matchedTerms = new Set(matched.map(({ word }) => word));
  const allTermsMatched = matchedTerms.size === terms.size;
  const phrase =
    words.length > 1 && allTermsMatched
      ? tokens.findIndex(
          ({ word }, index) =>
            word === words[0] &&
            words.every(
              (part, offset) => tokens[index + offset]?.word === part,
            ),
        )
      : -1;
  let coverage: number;
  if (allTermsMatched) {
    coverage = 1;
  } else if (termWeights) {
    // Accumulate in termWeights insertion order so scores are independent of document word order.
    let matchedWeight = 0;
    let denom = totalWeight ?? 0;
    const computeDenom = denom <= 0;
    for (const [word, weight] of termWeights) {
      if (computeDenom && terms.has(word)) denom += weight;
      if (matchedTerms.has(word)) matchedWeight += weight;
    }
    for (const word of terms) {
      if (termWeights.has(word)) continue;
      if (computeDenom) denom += 1;
      if (matchedTerms.has(word)) matchedWeight += 1;
    }
    coverage = denom > 0 ? matchedWeight / denom : 0;
  } else {
    coverage = matchedTerms.size / terms.size;
  }
  const score = zoneWeights[hit.zone] * (coverage + (phrase >= 0 ? 0.75 : 0));
  let anchor = matched[0];
  let end = anchor;
  if (phrase >= 0) {
    anchor = tokens[phrase];
    end = tokens[phrase + words.length - 1];
  } else if (termWeights) {
    let bestWeight = termWeights.get(anchor.word) ?? 1;
    for (let i = 1; i < matched.length; i++) {
      const weight = termWeights.get(matched[i].word) ?? 1;
      if (weight > bestWeight) {
        bestWeight = weight;
        anchor = matched[i];
      }
    }
    end = anchor;
  }
  return {
    ...hit,
    score,
    fullCoverage: allTermsMatched,
    snippet: centeredSnippet(
      text,
      anchor.index,
      end.index + end.length - anchor.index,
    ),
  };
}

interface IndexedChunk {
  hit: SemanticSearchChunk;
  text: string;
  words: string[];
  unitOrder: number;
  zoneOrder: number;
}

interface Candidate {
  id: number;
  chunk: IndexedChunk;
  zoneWeight: number;
  weight: number;
  count: number;
}

interface RankedCandidate {
  id: number;
  chunk: IndexedChunk;
  zoneWeight: number;
  score: number;
}

function compareRanked(a: RankedCandidate, b: RankedCandidate): number {
  return (
    b.score - a.score ||
    Number(a.chunk.hit.zone === 'note') - Number(b.chunk.hit.zone === 'note') ||
    a.chunk.unitOrder - b.chunk.unitOrder ||
    a.chunk.zoneOrder - b.chunk.zoneOrder ||
    a.id - b.id
  );
}

function insertTopK(
  top: RankedCandidate[],
  candidate: RankedCandidate,
  limit: number,
): void {
  if (top.length === limit && compareRanked(candidate, top[limit - 1]) >= 0) {
    return;
  }
  let pos = top.length;
  while (pos > 0 && compareRanked(candidate, top[pos - 1]) < 0) {
    pos--;
  }
  top.splice(pos, 0, candidate);
  if (top.length > limit) top.pop();
}

interface SourceChunks {
  order: number;
  abstract?: number;
  pdfAbstract?: string;
  pdfTitle?: string;
  abstractPage?: number;
  pdf: number[];
  highlights: number[];
}

interface NoteChunks {
  order: number;
  title: string;
  chunk?: number;
  embeds: Map<string, number | undefined>;
}

export class SemanticSearchIndex {
  private readonly sources = new Map<string, SourceChunks>();
  private readonly notes = new Map<string, NoteChunks>();
  private readonly uses = new Map<string, Set<string>>();
  private readonly passages = new Map<
    string,
    { sourceId: string; text: string }
  >();
  private readonly chunks = new Map<number, IndexedChunk>();
  private readonly postings = new Map<string, Set<number>>();
  private nextChunk = 0;
  private nextUnit = 0;

  private sourceChunks(sourceId: string): SourceChunks {
    let chunks = this.sources.get(sourceId);
    if (!chunks) {
      chunks = { order: this.nextUnit++, pdf: [], highlights: [] };
      this.sources.set(sourceId, chunks);
    }
    return chunks;
  }

  private addChunk(
    hit: SemanticSearchChunk,
    content: string | undefined,
    unitOrder: number,
    zoneOrder: number,
  ): number | undefined {
    const text = content?.replace(/\s+/g, ' ').trim();
    if (!text) return undefined;
    const tokens = searchTokens(text);
    if (!tokens.length) return undefined;
    const id = this.nextChunk++;
    const uniqueWords = new Set<string>();
    for (const { word } of tokens) {
      uniqueWords.add(word);
      let ids = this.postings.get(word);
      if (!ids) {
        ids = new Set();
        this.postings.set(word, ids);
      }
      ids.add(id);
    }
    this.chunks.set(id, {
      hit,
      text,
      words: [...uniqueWords],
      unitOrder,
      zoneOrder,
    });
    return id;
  }

  private removeChunk(id: number | undefined): void {
    if (id === undefined) return;
    const chunk = this.chunks.get(id);
    if (!chunk) return;
    this.chunks.delete(id);
    for (const word of chunk.words) {
      const ids = this.postings.get(word);
      if (ids?.delete(id) && !ids.size) this.postings.delete(word);
    }
  }

  private replaceAbstract(source: SourceItem, chunks: SourceChunks): void {
    this.removeChunk(chunks.abstract);
    chunks.abstract = this.addChunk(
      abstractSearchChunk(source, chunks.abstractPage),
      chunks.pdfAbstract ?? source.abstract,
      chunks.order,
      0,
    );
  }

  private indexEmbed(path: string, note: NoteChunks, id: string) {
    this.removeChunk(note.embeds.get(id));
    const hit = {
      id: JSON.stringify(['embed', path, id]),
      notePath: path,
      title: note.title,
      highlightId: id,
      zone: 'note' as const,
    };
    note.embeds.set(
      id,
      this.addChunk(hit, this.passages.get(id)?.text, note.order, 1),
    );
  }

  private updatePassage(id: string, sourceId: string, text?: string) {
    const current = this.passages.get(id);
    if (text === undefined) {
      if (current?.sourceId !== sourceId) return;
      this.passages.delete(id);
    } else {
      this.passages.set(id, { sourceId, text });
      if (current?.text === text) return;
    }
    for (const path of this.uses.get(id) ?? []) {
      const note = this.notes.get(path);
      if (note) this.indexEmbed(path, note, id);
    }
  }

  private clearHighlights(
    chunks: SourceChunks,
    sourceId: string,
    retained?: Set<string>,
  ) {
    for (const id of chunks.highlights) {
      const highlightId = this.chunks.get(id)?.hit.highlightId;
      if (highlightId && !retained?.has(highlightId))
        this.updatePassage(highlightId, sourceId);
      this.removeChunk(id);
    }
    chunks.highlights = [];
  }

  setSourceMetadata(source: SourceItem): void {
    const chunks = this.sourceChunks(source.id);
    this.replaceAbstract(source, chunks);
    if (chunks.pdfTitle !== source.title) {
      for (const id of chunks.pdf) {
        const chunk = this.chunks.get(id);
        if (chunk) chunk.hit.title = source.title;
      }
      chunks.pdfTitle = source.title;
    }
    this.clearHighlights(
      chunks,
      source.id,
      new Set(source.highlights.map((h) => h.id)),
    );
    visitHighlightSearchChunks(source, (hit, content) => {
      if (hit.highlightId)
        this.updatePassage(hit.highlightId, source.id, content || undefined);
      const id = this.addChunk(hit, content, chunks.order, 2);
      if (id !== undefined) chunks.highlights.push(id);
    });
  }

  setSourcePdfIndex(
    source: SourceItem,
    index: Pick<SemanticPdfIndex, 'document'> | null,
  ): void {
    const chunks = this.sourceChunks(source.id);
    const doc = index?.document;
    const abstract = doc?.header.abstract_text;
    chunks.pdfAbstract = abstract
      ? abstract.replace(/\s+/g, ' ').trim()
      : undefined;
    chunks.abstractPage = doc?.physical_page_count ? 1 : undefined;
    this.replaceAbstract(source, chunks);
    for (const id of chunks.pdf) this.removeChunk(id);
    chunks.pdf = [];
    chunks.pdfTitle = source.title;
    if (doc) {
      visitPdfSearchChunks(source, doc, (hit, content) => {
        const id = this.addChunk(hit, content, chunks.order, 1);
        if (id !== undefined) chunks.pdf.push(id);
      });
    }
  }

  setSource(source: SourceItem, index?: SemanticPdfIndex | null): void {
    this.setSourceMetadata(source);
    if (index !== undefined) this.setSourcePdfIndex(source, index);
  }

  removeSource(sourceId: string): void {
    const chunks = this.sources.get(sourceId);
    if (!chunks) return;
    this.removeChunk(chunks.abstract);
    for (const id of chunks.pdf) this.removeChunk(id);
    this.clearHighlights(chunks, sourceId);
    this.sources.delete(sourceId);
  }

  setNote(note: SemanticSearchNote): void {
    const order = this.notes.get(note.path)?.order ?? this.nextUnit++;
    this.removeNote(note.path);
    const chunks: NoteChunks = { order, title: note.title, embeds: new Map() };
    this.notes.set(note.path, chunks);
    let start = 0;
    let prose = '';
    for (const embed of scanHighlightEmbeds(note.content)) {
      prose += note.content.slice(start, embed.start);
      start = embed.end;
      if (chunks.embeds.has(embed.id)) continue;
      const paths = this.uses.get(embed.id) ?? new Set<string>();
      paths.add(note.path);
      this.uses.set(embed.id, paths);
      this.indexEmbed(note.path, chunks, embed.id);
    }
    chunks.chunk = this.addChunk(
      noteSearchChunk(note),
      prose + note.content.slice(start),
      order,
      0,
    );
  }

  removeNote(path: string): void {
    const note = this.notes.get(path);
    if (!note) return;
    for (const [id, chunk] of note.embeds) {
      this.removeChunk(chunk);
      const paths = this.uses.get(id);
      paths?.delete(path);
      if (!paths?.size) this.uses.delete(id);
    }
    this.removeChunk(note.chunk);
    this.notes.delete(path);
  }

  clear(): void {
    this.uses.clear();
    this.passages.clear();
    this.sources.clear();
    this.notes.clear();
    this.chunks.clear();
    this.postings.clear();
    this.nextChunk = 0;
    this.nextUnit = 0;
  }

  search(
    query: string,
    options?: { zones?: SemanticSearchHit['zone'][]; limit?: number },
  ): SemanticSearchHit[] {
    const limit = normalizeSearchLimit(options?.limit);
    if (limit === 0 || this.chunks.size === 0) return [];
    const words = searchTokens(query).map(({ word }) => word);
    if (!words.length) return [];
    const terms = new Set(words);
    const zones = options?.zones ? new Set(options.zones) : undefined;
    if (zones && zones.size === 0) return [];

    let maxZoneWeight = 0;
    for (const [zone, weight] of Object.entries(zoneWeights)) {
      if (
        (!zones || zones.has(zone as SemanticSearchHit['zone'])) &&
        weight > maxZoneWeight
      ) {
        maxZoneWeight = weight;
      }
    }
    if (maxZoneWeight <= 0) return [];

    const totalChunks = this.chunks.size;
    // Order terms deterministically by (df ASC, word ASC) so posting accumulation and
    // scoreSemanticSearchChunk sum IDF weights in the exact same floating-point order.
    const orderedTerms = [...terms]
      .map((word) => {
        const ids = this.postings.get(word);
        return { word, ids, df: ids?.size ?? 0 };
      })
      .sort((a, b) => a.df - b.df || (a.word < b.word ? -1 : 1));

    const termWeights = new Map<string, number>();
    const termPostings: Array<{
      word: string;
      weight: number;
      ids: Set<number>;
    }> = [];
    let totalWeight = 0;
    for (const { word, ids, df } of orderedTerms) {
      const weight = computeSearchTermIdf(totalChunks, df);
      termWeights.set(word, weight);
      totalWeight += weight;
      if (ids && df > 0) {
        termPostings.push({ word, weight, ids });
      }
    }
    if (!termPostings.length || totalWeight <= 0) return [];

    const termCount = termPostings.length;
    const suffixWeight = new Float64Array(termCount + 1);
    for (let i = termCount - 1; i >= 0; i--) {
      suffixWeight[i] = suffixWeight[i + 1] + termPostings[i].weight;
    }

    const candidates = new Map<number, Candidate>();
    let skipNewCandidates = false;

    for (let i = 0; i < termCount; i++) {
      const { weight, ids } = termPostings[i];
      if (
        !skipNewCandidates &&
        i > 0 &&
        candidates.size >= limit &&
        ids.size > candidates.size
      ) {
        // Any unseen chunk missed termPostings[0], so it cannot earn the +0.75 phrase bonus.
        const cutoff = maxZoneWeight * (suffixWeight[i] / totalWeight) + 1e-12;
        let betterCount = 0;
        for (const candidate of candidates.values()) {
          const lowerBound =
            candidate.zoneWeight * (candidate.weight / totalWeight);
          if (lowerBound > cutoff && ++betterCount >= limit) {
            skipNewCandidates = true;
            break;
          }
        }
      }

      if (skipNewCandidates) {
        for (const candidate of candidates.values()) {
          if (ids.has(candidate.id)) {
            candidate.weight += weight;
            candidate.count += 1;
          }
        }
        continue;
      }

      for (const id of ids) {
        const existing = candidates.get(id);
        if (existing) {
          existing.weight += weight;
          existing.count += 1;
          continue;
        }
        const chunk = this.chunks.get(id);
        if (!chunk || (zones && !zones.has(chunk.hit.zone))) continue;
        candidates.set(id, {
          id,
          chunk,
          zoneWeight: zoneWeights[chunk.hit.zone],
          weight,
          count: 1,
        });
      }
    }

    const canCheckPhrase = words.length > 1 && termCount === terms.size;
    const topConfirmed: RankedCandidate[] = [];
    const phraseCandidates: RankedCandidate[] = [];

    for (const candidate of candidates.values()) {
      const allTermsMatched = candidate.count === terms.size;
      const coverage = allTermsMatched ? 1 : candidate.weight / totalWeight;
      if (canCheckPhrase && allTermsMatched) {
        phraseCandidates.push({
          id: candidate.id,
          chunk: candidate.chunk,
          zoneWeight: candidate.zoneWeight,
          score: candidate.zoneWeight * (coverage + 0.75),
        });
      } else {
        insertTopK(
          topConfirmed,
          {
            id: candidate.id,
            chunk: candidate.chunk,
            zoneWeight: candidate.zoneWeight,
            score: candidate.zoneWeight * coverage,
          },
          limit,
        );
      }
    }

    if (phraseCandidates.length) {
      phraseCandidates.sort(compareRanked);
      for (const candidate of phraseCandidates) {
        if (
          topConfirmed.length === limit &&
          compareRanked(candidate, topConfirmed[limit - 1]) >= 0
        ) {
          break;
        }
        const confirmedScore =
          candidate.zoneWeight *
          (hasSearchPhrase(candidate.chunk.text, words) ? 1.75 : 1);
        insertTopK(
          topConfirmed,
          {
            id: candidate.id,
            chunk: candidate.chunk,
            zoneWeight: candidate.zoneWeight,
            score: confirmedScore,
          },
          limit,
        );
      }
    }

    // Keep the scan's source, zone and document order when scores tie.
    // Materialize snippets only for the final top-K winners.
    const results: SemanticSearchHit[] = [];
    for (const entry of topConfirmed) {
      const hit = scoreSemanticSearchChunk(
        entry.chunk.hit,
        entry.chunk.text,
        words,
        terms,
        termWeights,
        totalWeight,
      );
      if (hit) results.push(hit);
    }
    return results;
  }
}
