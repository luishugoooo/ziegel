import { scanHighlightEmbeds } from './highlights-markdown.js';
import type {
  NoscoBBox,
  NoscoDocument,
  SemanticPdfIndex,
} from './nosco-contract.js';
import { paragraphs, rootSections } from './reader-semantics.js';
import type { SourceItem } from './types.js';

export interface SearchHit {
  attachmentSha256?: string;
  id: string;
  sourceId?: string;
  notePath?: string;
  highlightId?: string;
  zone: 'abstract' | 'body' | 'caption' | 'reference' | 'highlight' | 'note';
  title: string;
  section?: string;
  page?: number;
  bboxes?: NoscoBBox[];
  snippet: string;
  score: number;
}

function validBBoxes(bboxes?: NoscoBBox[]): NoscoBBox[] | undefined {
  const valid = bboxes?.filter(
    (box) =>
      Number.isFinite(box.page) &&
      box.page >= 1 &&
      Number.isFinite(box.x) &&
      Number.isFinite(box.y) &&
      Number.isFinite(box.width) &&
      Number.isFinite(box.height) &&
      box.width > 0 &&
      box.height > 0,
  );
  return valid?.length ? valid : undefined;
}

export function visitPdfSearchChunks(
  source: SourceItem,
  doc: NoscoDocument,
  search: VisitSearchChunk,
): void {
  const base = { sourceId: source.id, title: source.title };
  let index = 0;
  for (const { paragraph, section } of paragraphs(rootSections(doc))) {
    const bboxes = validBBoxes(paragraph.bboxes);
    search(
      {
        ...base,
        id: `${source.id}:body:${index++}`,
        zone: 'body',
        section,
        page: paragraph.bboxes?.[0]?.page,
        ...(bboxes ? { bboxes } : {}),
      },
      paragraph.text,
    );
  }
  [...(doc.figures ?? []), ...(doc.tables ?? [])].forEach((caption, index) => {
    const bboxes = validBBoxes(caption.bboxes);
    search(
      {
        ...base,
        id: `${source.id}:caption:${index}`,
        zone: 'caption',
        page: caption.bboxes?.[0]?.page,
        ...(bboxes ? { bboxes } : {}),
      },
      caption.caption ?? undefined,
    );
  });
  doc.references?.forEach((bib, index) => {
    const bboxes = validBBoxes(bib.bboxes);
    search(
      {
        ...base,
        id: `${source.id}:reference:${index}`,
        zone: 'reference',
        section: 'References',
        page: bib.bboxes?.[0]?.page,
        ...(bboxes ? { bboxes } : {}),
      },
      bib.raw_citation ||
        [
          bib.title,
          bib.journal,
          bib.book_title,
          ...(bib.authors ?? []).map(
            (author) =>
              author.raw_name ??
              [author.first_name, author.last_name].filter(Boolean).join(' '),
          ),
        ]
          .filter(Boolean)
          .join(' '),
    );
  });
}

export function visitHighlightSearchChunks(
  source: SourceItem,
  search: VisitSearchChunk,
): void {
  const base = { sourceId: source.id, title: source.title };
  for (const highlight of source.highlights) {
    search(
      {
        ...base,
        id: `${source.id}:highlight:${highlight.id}`,
        highlightId: highlight.id,
        zone: 'highlight',
        section: highlight.section,
        page:
          highlight.anchor.kind === 'pdf' ? highlight.anchor.page : undefined,
      },
      [highlight.text, highlight.annotation].filter(Boolean).join(' '),
    );
  }
}

export function abstractSearchChunk(
  source: Pick<SourceItem, 'id' | 'title'>,
  page?: number,
): SearchChunk {
  return {
    sourceId: source.id,
    title: source.title,
    id: `${source.id}:abstract`,
    zone: 'abstract',
    page,
  };
}

export interface SearchNote {
  path: string;
  title: string;
  content: string;
}

export function noteSearchChunk(note: SearchNote): SearchChunk {
  return {
    id: `note:${note.path}`,
    notePath: note.path,
    title: note.title,
    zone: 'note',
  };
}

type VisitSearchChunk = (hit: SearchChunk, content?: string) => void;

export type SearchChunk = Omit<SearchHit, 'snippet' | 'score'>;

export const zoneWeights: Record<SearchHit['zone'], number> = {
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

const SNIPPET_SIZE = 160;

function centeredSnippet(text: string, index: number, length: number): string {
  const start = Math.max(
    0,
    Math.min(
      text.length - SNIPPET_SIZE,
      index - Math.floor((SNIPPET_SIZE - Math.min(length, SNIPPET_SIZE)) / 2),
    ),
  );
  const end = start + SNIPPET_SIZE;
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

function phraseIndex(
  tokens: ReturnType<typeof searchTokens>,
  words: readonly string[],
): number {
  if (words.length <= 1) return -1;
  return tokens.findIndex(
    ({ word }, index) =>
      word === words[0] &&
      words.every((part, offset) => tokens[index + offset]?.word === part),
  );
}

export function searchSnippet(
  text: string,
  words: readonly string[],
  termWeights: ReadonlyMap<string, number>,
): string {
  if (text.length <= SNIPPET_SIZE) return text;
  const tokens = searchTokens(text);
  if (!tokens.length) return centeredSnippet(text, 0, 0);
  const phrase = phraseIndex(tokens, words);
  if (phrase >= 0) {
    const start = tokens[phrase].index;
    const end = tokens[phrase + words.length - 1];
    return centeredSnippet(text, start, end.index + end.length - start);
  }
  let anchor = tokens[0];
  let bestWeight = 0;
  for (const token of tokens) {
    const weight = termWeights.get(token.word) ?? 0;
    if (weight > bestWeight) {
      bestWeight = weight;
      anchor = token;
    }
  }
  return centeredSnippet(text, anchor.index, anchor.length);
}

interface IndexedChunk {
  hit: SearchChunk;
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

export class WorkspaceSearchIndex {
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
    hit: SearchChunk,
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

  setNote(note: SearchNote): void {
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
    options?: { zones?: SearchHit['zone'][]; limit?: number },
  ): SearchHit[] {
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
        (!zones || zones.has(zone as SearchHit['zone'])) &&
        weight > maxZoneWeight
      ) {
        maxZoneWeight = weight;
      }
    }
    if (maxZoneWeight <= 0) return [];

    const totalChunks = this.chunks.size;
    // Sum weights in a stable order so ties are independent of document word order.
    const orderedTerms = [...terms]
      .map((word) => {
        const ids = this.postings.get(word);
        return { word, ids, df: ids?.size ?? 0 };
      })
      .sort((a, b) => a.df - b.df || (a.word < b.word ? -1 : 1));

    const termWeights = new Map<string, number>();
    const termPostings: Array<{
      weight: number;
      ids: Set<number>;
    }> = [];
    let totalWeight = 0;
    for (const { word, ids, df } of orderedTerms) {
      const weight = computeSearchTermIdf(totalChunks, df);
      termWeights.set(word, weight);
      totalWeight += weight;
      if (ids && df > 0) {
        termPostings.push({ weight, ids });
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

    const topConfirmed: RankedCandidate[] = [];
    const phraseCandidates: RankedCandidate[] = [];

    for (const candidate of candidates.values()) {
      const allTermsMatched = candidate.count === terms.size;
      const coverage = allTermsMatched ? 1 : candidate.weight / totalWeight;
      if (words.length > 1 && allTermsMatched) {
        phraseCandidates.push({
          id: candidate.id,
          chunk: candidate.chunk,
          zoneWeight: candidate.zoneWeight,
          score: candidate.zoneWeight * 1.75,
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
        if (phraseIndex(searchTokens(candidate.chunk.text), words) < 0) {
          candidate.score = candidate.zoneWeight;
        }
        insertTopK(topConfirmed, candidate, limit);
      }
    }

    // Only the final matches need snippets. Ranking already computed their scores.
    return topConfirmed.map(({ chunk, score }) => ({
      ...chunk.hit,
      score,
      snippet: searchSnippet(chunk.text, words, termWeights),
    }));
  }
}
