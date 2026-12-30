import { describe, expect, test } from 'bun:test';
import type {
  Collection,
  NoteSummary,
  SearchHit,
  SourceItem,
} from '@ziegel/shared';
import {
  detectQueryIdentifier,
  isWithinOneEdit,
  mergeAndDiversifyHits,
  parsePaletteQuery,
  planCompoundPassageSearch,
  scoreCommand,
  scoreNote,
  scoreSource,
  scoreTypstFile,
  sourceMatchesIdentifier,
} from '../src/renderer/src/lib/command-palette';

const collections: Collection[] = [
  { id: 'c1', name: 'Deep Learning', createdAt: '' },
  { id: 'c2', name: 'Transformers', parentId: 'c1', createdAt: '' },
];

const noteCollections: Collection[] = [
  { id: 'nc1', name: 'Literature', createdAt: '' },
];

function makeSource(
  overrides: Partial<SourceItem> & { id: string },
): SourceItem {
  return {
    citekey: 'smith2021',
    type: 'article',
    title: 'Untitled',
    authors: [{ kind: 'person', first: 'Jane', last: 'Smith' }],
    tags: [],
    collectionIds: [],
    attachments: [],
    highlights: [],
    createdAt: '',
    updatedAt: '',
    ...overrides,
  };
}

const vaswani = makeSource({
  id: 'src-vaswani',
  citekey: 'vaswani2017attention',
  title: 'Attention Is All You Need',
  authors: [
    { kind: 'person', first: 'Ashish', last: 'Vaswani' },
    { kind: 'person', first: 'Noam', last: 'Shazeer' },
    { kind: 'person', first: 'Niki', last: 'Parmar' },
  ],
  year: '2017',
  venue: 'NeurIPS',
  doi: '10.48550/arXiv.1706.03762',
  arxivId: '1706.03762',
  tags: ['nlp', 'architecture'],
  collectionIds: ['c2'],
});

const muller = makeSource({
  id: 'src-muller',
  citekey: 'muller2022strasse',
  title: 'Über die Straße der Kognition',
  authors: [{ kind: 'person', first: 'Lukas', last: 'Müller' }],
  year: '2022',
});

describe('parsePaletteQuery', () => {
  test('parses commands, @sources, @source passage, and zone filters', () => {
    const cmd = parsePaletteQuery('> split right');
    expect(cmd.mode).toBe('commands');
    expect(cmd.terms).toEqual(['split', 'right']);

    const atSource = parsePaletteQuery('@vaswani');
    expect(atSource.mode).toBe('sources');
    expect(atSource.atScope).toBeUndefined();
    expect(atSource.terms).toEqual(['vaswani']);

    const atScoped = parsePaletteQuery('@vaswani2017 scaled dot');
    expect(atScoped.mode).toBe('sources');
    expect(atScoped.atScope).toEqual({
      sourceQuery: 'vaswani2017',
      passageQuery: 'scaled dot',
    });

    const atScopedWithZone = parsePaletteQuery('@vaswani2017 hl: scaled dot');
    expect(atScopedWithZone.mode).toBe('sources');
    expect(atScopedWithZone.zones).toEqual(['hl']);
    expect(atScopedWithZone.atScope).toEqual({
      sourceQuery: 'vaswani2017',
      passageQuery: 'scaled dot',
    });

    const atSourceTrailingZone = parsePaletteQuery('@vaswani2017 hl:');
    expect(atSourceTrailingZone.zones).toEqual(['hl']);
    expect(atSourceTrailingZone.atScope).toBeUndefined();

    const zonesAnywhere = parsePaletteQuery('travel time cap: hl:');
    expect(zonesAnywhere.zones).toEqual(['cap', 'hl']);
    expect(zonesAnywhere.primaryZone).toBeUndefined();
    expect(zonesAnywhere.text).toBe('travel time');

    const singleZoneAlias = parsePaletteQuery('highlight: convergence');
    expect(singleZoneAlias.zones).toEqual(['hl']);
    expect(singleZoneAlias.primaryZone).toBe('hl');
    expect(singleZoneAlias.text).toBe('convergence');
  });

  test('detects academic identifiers without misclassifying bare years as PMIDs', () => {
    expect(detectQueryIdentifier('2021')).toBeUndefined();
    expect(detectQueryIdentifier('10.1145/3292500.3330701')).toMatchObject({
      kind: 'doi',
      value: '10.1145/3292500.3330701',
    });
    expect(detectQueryIdentifier('doi: 10.1145/3292500.3330701')).toMatchObject(
      {
        kind: 'doi',
        value: '10.1145/3292500.3330701',
      },
    );
    expect(detectQueryIdentifier('arXiv:1706.03762v5')).toMatchObject({
      kind: 'arxiv',
      value: '1706.03762',
    });
    expect(detectQueryIdentifier('arXiv: 1706.03762')).toMatchObject({
      kind: 'arxiv',
      value: '1706.03762',
    });
    expect(detectQueryIdentifier('1706.03762')).toMatchObject({
      kind: 'arxiv',
      value: '1706.03762',
    });
    expect(detectQueryIdentifier('ISBN 978-0-262-03384-8')).toMatchObject({
      kind: 'isbn',
      value: '9780262033848',
    });
    expect(detectQueryIdentifier('PMID: 12345678')).toMatchObject({
      kind: 'pmid',
      value: '12345678',
    });
    expect(detectQueryIdentifier('PMC7654321')).toMatchObject({
      kind: 'pmcid',
      value: 'PMC7654321',
    });
    expect(detectQueryIdentifier('https://example.org/paper')).toMatchObject({
      kind: 'url',
      label: 'example.org',
    });
    expect(
      detectQueryIdentifier('10.1145/3292500.3330701 attention'),
    ).toBeUndefined();

    const arxivOnly = makeSource({
      id: 'src-arxiv-only',
      title: 'Arxiv Only',
      arxivId: '1706.03762',
    });
    const doiOnly = makeSource({
      id: 'src-doi-only',
      title: 'Arxiv DOI Only',
      doi: '10.48550/arXiv.1706.03762',
    });
    const arxivDoiId = detectQueryIdentifier('10.48550/arXiv.1706.03762');
    const bareArxivId = detectQueryIdentifier('1706.03762');
    expect(
      arxivDoiId ? sourceMatchesIdentifier(arxivOnly, arxivDoiId) : false,
    ).toBe(true);
    expect(
      bareArxivId ? sourceMatchesIdentifier(doiOnly, bareArxivId) : false,
    ).toBe(true);

    const parsed = parsePaletteQuery('1706.03762');
    expect(parsed.identifier?.kind).toBe('arxiv');
    expect(
      parsed.identifier
        ? sourceMatchesIdentifier(vaswani, parsed.identifier)
        : false,
    ).toBe(true);
  });
});

describe('fuzzy, diacritic, acronym, and typo scoring', () => {
  test('isWithinOneEdit handles transposition, substitution, insertion, deletion', () => {
    expect(isWithinOneEdit('transfromer', 'transformer')).toBe(true);
    expect(isWithinOneEdit('setings', 'settings')).toBe(true);
    expect(isWithinOneEdit('settingss', 'settings')).toBe(true);
    expect(isWithinOneEdit('sattings', 'settings')).toBe(true);
    expect(isWithinOneEdit('completely', 'different')).toBe(false);
  });

  test('ranks commands with acronyms, keywords, and typo tolerance', () => {
    const newNote = { label: 'New note', keywords: 'create markdown document' };
    const citationGraph = {
      label: 'Open citation graph',
      keywords: 'network references map',
    };
    const settings = { label: 'Settings', keywords: 'preferences options' };

    expect(scoreCommand(newNote, parsePaletteQuery('nn'))).toBeGreaterThan(0);
    expect(
      scoreCommand(citationGraph, parsePaletteQuery('ocg')),
    ).toBeGreaterThan(0);
    expect(
      scoreCommand(settings, parsePaletteQuery('setings')),
    ).toBeGreaterThan(0);
    expect(
      scoreCommand(settings, parsePaletteQuery('preferences')),
    ).toBeGreaterThan(0);
    expect(
      scoreCommand(newNote, parsePaletteQuery('new note')),
    ).toBeGreaterThan(scoreCommand(newNote, parsePaletteQuery('create')));
  });

  test('matches sources by co-authors, diacritics, tags, collections, and venues', () => {
    expect(
      scoreSource(vaswani, parsePaletteQuery('shazeer'), collections),
    ).toBeGreaterThan(0);
    expect(
      scoreSource(vaswani, parsePaletteQuery('parmar neurips'), collections),
    ).toBeGreaterThan(0);
    expect(
      scoreSource(vaswani, parsePaletteQuery('deep learning nlp'), collections),
    ).toBeGreaterThan(0);
    expect(
      scoreSource(muller, parsePaletteQuery('muller strasse'), collections),
    ).toBeGreaterThan(0);
  });

  test('scores notes including note collections and scores Typst basenames above paths', () => {
    const note: NoteSummary = {
      path: 'notes/ideas.md',
      title: 'Attention Notes',
      collectionIds: ['nc1'],
      updatedAt: '',
    };
    expect(
      scoreNote(
        note,
        parsePaletteQuery('literature attention'),
        noteCollections,
      ),
    ).toBeGreaterThan(0);

    const exactMain = scoreTypstFile(
      { path: 'typst/main.typ', updatedAt: '' },
      parsePaletteQuery('main'),
    );
    const substringMatch = scoreTypstFile(
      { path: 'typst/appendix/remainder.typ', updatedAt: '' },
      parsePaletteQuery('main'),
    );
    expect(exactMain).toBeGreaterThan(substringMatch);
  });
});

describe('compound passage search and hit diversification', () => {
  test('plans scoped passage search for natural author+passage and @source+passage queries', () => {
    const sources = [vaswani, muller];

    expect(
      planCompoundPassageSearch(
        sources,
        parsePaletteQuery('vaswani scaled dot'),
      ),
    ).toEqual({
      sourceIds: ['src-vaswani'],
      query: 'scaled dot',
      explicit: false,
    });

    expect(
      planCompoundPassageSearch(
        sources,
        parsePaletteQuery('shazeer 2017 positional'),
      ),
    ).toEqual({
      sourceIds: ['src-vaswani'],
      query: 'positional',
      explicit: false,
    });

    expect(
      planCompoundPassageSearch(
        sources,
        parsePaletteQuery('@vaswani2017 attention'),
      ),
    ).toEqual({
      sourceIds: ['src-vaswani'],
      query: 'attention',
      explicit: true,
    });

    expect(
      planCompoundPassageSearch(
        sources,
        parsePaletteQuery('scaled dot product'),
      ),
    ).toBeNull();
  });

  test('merges scoped hits ahead of general hits and caps per-source hits when unscoped', () => {
    const makeHit = (
      id: string,
      sourceId: string,
      score: number,
    ): SearchHit => ({
      id,
      sourceId,
      zone: 'body',
      title: sourceId,
      snippet: 'text',
      score,
    });
    const general = [
      makeHit('g1', 's1', 1.2),
      makeHit('g2', 's1', 1.15),
      makeHit('g3', 's1', 1.1),
      makeHit('g4', 's1', 1.05),
      makeHit('g5', 's2', 1.0),
    ];
    const scoped = [makeHit('g3', 's1', 1.1)];

    const merged = mergeAndDiversifyHits(general, scoped, { maxPerSource: 2 });
    expect(merged[0].hit.id).toBe('g3');
    expect(merged[0].scoped).toBe(true);
    expect(merged.map((m) => m.hit.id)).toEqual(['g3', 'g1', 'g2', 'g5']);
  });
});
