import {
  abstractSearchChunk,
  noteSearchChunk,
  type SemanticPdfIndex,
  type SemanticSearchChunk,
  type SemanticSearchHit,
  type SemanticSearchNote,
  scoreSemanticSearchChunk,
  searchTokens,
  visitHighlightSearchChunks,
  visitPdfSearchChunks,
} from './nosco.js';
import type { SourceItem } from './types.js';

interface IndexedChunk {
  hit: SemanticSearchChunk;
  text: string;
  unitOrder: number;
  zoneOrder: number;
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

export class SemanticSearchIndex {
  private readonly sources = new Map<string, SourceChunks>();
  private readonly notes = new Map<string, { order: number; chunk?: number }>();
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
    this.chunks.set(id, { hit, text, unitOrder, zoneOrder });
    for (const { word } of tokens) {
      let ids = this.postings.get(word);
      if (!ids) {
        ids = new Set();
        this.postings.set(word, ids);
      }
      ids.add(id);
    }
    return id;
  }

  private removeChunk(id: number | undefined): void {
    if (id === undefined) return;
    const chunk = this.chunks.get(id);
    if (!chunk) return;
    this.chunks.delete(id);
    for (const { word } of searchTokens(chunk.text)) {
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
    for (const id of chunks.highlights) this.removeChunk(id);
    chunks.highlights = [];
    visitHighlightSearchChunks(source, (hit, content) => {
      const id = this.addChunk(hit, content, chunks.order, 2);
      if (id !== undefined) chunks.highlights.push(id);
    });
  }

  setSourcePdfIndex(source: SourceItem, index: SemanticPdfIndex | null): void {
    const chunks = this.sourceChunks(source.id);
    const doc = index?.document;
    const abstract = doc?.header.abstract_text;
    chunks.pdfAbstract = abstract
      ? abstract.replace(/\s+/g, ' ').trim()
      : undefined;
    chunks.abstractPage = doc?.page_count ? 1 : undefined;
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
    for (const id of chunks.highlights) this.removeChunk(id);
    this.sources.delete(sourceId);
  }

  setNote(note: SemanticSearchNote): void {
    const previous = this.notes.get(note.path);
    this.removeChunk(previous?.chunk);
    const order = previous?.order ?? this.nextUnit++;
    const chunk = this.addChunk(noteSearchChunk(note), note.content, order, 0);
    this.notes.set(note.path, { order, chunk });
  }

  removeNote(path: string): void {
    this.removeChunk(this.notes.get(path)?.chunk);
    this.notes.delete(path);
  }

  clear(): void {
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
    const words = searchTokens(query).map(({ word }) => word);
    const terms = new Set(words);
    const zones = options?.zones && new Set(options.zones);
    const candidates = new Set<number>();
    for (const word of terms) {
      for (const id of this.postings.get(word) ?? []) candidates.add(id);
    }
    const hits: Array<{
      hit: SemanticSearchHit;
      chunk: IndexedChunk;
      id: number;
    }> = [];
    for (const id of candidates) {
      const chunk = this.chunks.get(id);
      if (!chunk || (zones && !zones.has(chunk.hit.zone))) continue;
      const hit = scoreSemanticSearchChunk(chunk.hit, chunk.text, words, terms);
      if (hit) hits.push({ hit, chunk, id });
    }
    // Keep the scan's source, zone and document order when scores tie.
    return hits
      .sort(
        (a, b) =>
          b.hit.score - a.hit.score ||
          Number(a.hit.zone === 'note') - Number(b.hit.zone === 'note') ||
          a.chunk.unitOrder - b.chunk.unitOrder ||
          a.chunk.zoneOrder - b.chunk.zoneOrder ||
          a.id - b.id,
      )
      .slice(0, Math.max(0, options?.limit ?? 30))
      .map(({ hit }) => hit);
  }
}
