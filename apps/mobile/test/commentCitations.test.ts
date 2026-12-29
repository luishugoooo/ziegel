import { describe, expect, test } from 'bun:test';
import type { SourceItem } from '@ziegel/shared';
import {
  activeCommentMention,
  estimateSelectionAfterEdit,
  insertCommentCitation,
  rankCommentSources,
  resolvedCommentSources,
} from '../src/workspace/commentCitations';

function makeSource(
  id: string,
  citekey: string,
  title: string,
  authors: SourceItem['authors'],
  year?: string,
  pdfHash?: string,
  pageLabels?: string[],
): SourceItem {
  return {
    id,
    citekey,
    type: 'article',
    title,
    authors,
    year,
    tags: [],
    collectionIds: [],
    attachments: pdfHash
      ? [
          {
            kind: 'pdf',
            name: `${citekey}.pdf`,
            path: `sources/${citekey}.pdf`,
            sha256: pdfHash,
            ...(pageLabels ? { pageLabels } : {}),
          },
        ]
      : [],
    highlights: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const currentPaper = makeSource(
  's-current',
  'current2026',
  'Current Paper Under Review',
  [{ kind: 'person', first: 'Ada', last: 'Current' }],
  '2026',
  '1'.repeat(64),
);

const smithPaper = makeSource(
  's-smith',
  'smith2021',
  'Situated Cognition and Learning',
  [
    { kind: 'person', first: 'Jane', last: 'Smith' },
    { kind: 'person', first: 'Pat', last: 'Lee' },
  ],
  '2021',
  '2'.repeat(64),
  ['i', 'ii', '1', '2', '3'],
);

const jonesPaper = makeSource(
  's-jones',
  'jones2019',
  'Embodied Memory Systems',
  [{ kind: 'person', first: 'Sam', last: 'Jones' }],
  '2019',
  '3'.repeat(64),
);

const alphaPaper = makeSource(
  's-alpha',
  'alpha2018',
  'Alpha Foundations',
  [{ kind: 'person', first: 'Alex', last: 'Alpha' }],
  '2018',
);

const allSources = [currentPaper, smithPaper, jonesPaper, alphaPaper];

describe('activeCommentMention', () => {
  test('detects standalone, bracketed, and grouped @ mentions', () => {
    const standalone = activeCommentMention('See @smi', { start: 8, end: 8 });
    expect(standalone?.query).toBe('smi');
    expect(standalone?.bracketed).toBe(false);
    expect(standalone?.inGroup).toBe(false);

    const bracketed = activeCommentMention('See [@smi]', { start: 9, end: 9 });
    expect(bracketed?.query).toBe('smi');
    expect(bracketed?.bracketed).toBe(true);
    expect(bracketed?.inGroup).toBe(false);

    const grouped = activeCommentMention('See [@jones2019; @smi]', {
      start: 21,
      end: 21,
    });
    expect(grouped?.query).toBe('smi');
    expect(grouped?.inGroup).toBe(true);
  });

  test('ignores non-collapsed selection, emails, escapes, code, and wikilinks', () => {
    expect(activeCommentMention('See @smi', { start: 4, end: 8 })).toBeNull();
    expect(
      activeCommentMention('mail user@smi', { start: 13, end: 13 }),
    ).toBeNull();
    expect(
      activeCommentMention('literal \\@smi', { start: 13, end: 13 }),
    ).toBeNull();
    expect(
      activeCommentMention('code `@smi`', { start: 10, end: 10 }),
    ).toBeNull();
    expect(
      activeCommentMention('note [[@smi]]', { start: 11, end: 11 }),
    ).toBeNull();
  });
});

describe('rankCommentSources', () => {
  test('sorts other recently read papers first and current paper last when query is empty', () => {
    const ranked = rankCommentSources(allSources, '', {
      currentSourceId: currentPaper.id,
      positions: {
        ['1'.repeat(64)]: { page: 5, at: 5000 },
        ['2'.repeat(64)]: { page: 2, at: 1000 },
        ['3'.repeat(64)]: { page: 1, at: 3000 },
      },
    });
    expect(ranked.map((s) => s.id)).toEqual([
      jonesPaper.id,
      smithPaper.id,
      alphaPaper.id,
      currentPaper.id,
    ]);
  });

  test('fuzzy searches by citekey, author, title, and year including current paper', () => {
    expect(
      rankCommentSources(allSources, 'smith', {
        currentSourceId: currentPaper.id,
      }).map((s) => s.id),
    ).toEqual([smithPaper.id]);

    expect(
      rankCommentSources(allSources, 'current', {
        currentSourceId: currentPaper.id,
      }).map((s) => s.id),
    ).toEqual([currentPaper.id]);

    expect(rankCommentSources(allSources, 'embodied').map((s) => s.id)).toEqual(
      [jonesPaper.id],
    );
  });
});

describe('estimateSelectionAfterEdit', () => {
  test('tracks typing, deletion, and replacing a range accurately', () => {
    expect(
      estimateSelectionAfterEdit('See ', 'See @', { start: 4, end: 4 }),
    ).toEqual({ start: 5, end: 5 });

    expect(
      estimateSelectionAfterEdit('See @s', 'See @', { start: 6, end: 6 }),
    ).toEqual({ start: 5, end: 5 });

    expect(
      estimateSelectionAfterEdit('abCDEFgh', 'abXYgh', { start: 2, end: 6 }),
    ).toEqual({ start: 4, end: 4 });
  });
});

describe('insertCommentCitation', () => {
  test('inserts parenthetical and in-text citations with smart surrounding spacing', () => {
    expect(
      insertCommentCitation(
        '',
        { start: 0, end: 0 },
        'smith2021',
        'parenthetical',
      ),
    ).toEqual({ text: '[@smith2021]', caret: 12 });

    expect(
      insertCommentCitation(
        'Compare with',
        { start: 12, end: 12 },
        'smith2021',
        'parenthetical',
      ),
    ).toEqual({ text: 'Compare with [@smith2021]', caret: 25 });

    expect(
      insertCommentCitation(
        'Compare with ',
        { start: 13, end: 13 },
        'smith2021',
        'intext',
      ),
    ).toEqual({ text: 'Compare with @smith2021', caret: 23 });

    expect(
      insertCommentCitation(
        'Compare this',
        { start: 8, end: 8 },
        'smith2021',
        'parenthetical',
      ),
    ).toEqual({ text: 'Compare [@smith2021] this', caret: 20 });

    expect(
      insertCommentCitation(
        'Compare.',
        { start: 7, end: 7 },
        'smith2021',
        'parenthetical',
      ),
    ).toEqual({ text: 'Compare [@smith2021].', caret: 20 });

    // Never turn `[` or `!` into a wikilink or highlight embed prefix.
    expect(
      insertCommentCitation(
        '!',
        { start: 1, end: 1 },
        'smith2021',
        'parenthetical',
      ),
    ).toEqual({ text: '! [@smith2021]', caret: 14 });
  });

  test('replaces active @ mention ranges cleanly', () => {
    const mention = activeCommentMention('See @smi.', { start: 8, end: 8 });
    expect(
      insertCommentCitation(
        'See @smi.',
        { start: 8, end: 8 },
        'smith2021',
        'parenthetical',
        mention,
      ),
    ).toEqual({ text: 'See [@smith2021].', caret: 16 });

    expect(
      insertCommentCitation(
        'See @smi.',
        { start: 8, end: 8 },
        'smith2021',
        'intext',
        mention,
      ),
    ).toEqual({ text: 'See @smith2021.', caret: 14 });

    const groupMention = activeCommentMention('See [@jones2019; @smi]', {
      start: 21,
      end: 21,
    });
    expect(
      insertCommentCitation(
        'See [@jones2019; @smi]',
        { start: 21, end: 21 },
        'smith2021',
        'intext',
        groupMention,
      ),
    ).toEqual({ text: 'See [@jones2019; @smith2021]', caret: 27 });
  });
});

describe('resolvedCommentSources', () => {
  test('resolves cited workspace papers, locators, and deduplicates repeats', () => {
    const comment =
      'Matches [@smith2021, p. 2], @jones2019, [@smith2021, p. 2], and [@unknown].';
    const resolved = resolvedCommentSources(comment, allSources);
    expect(resolved).toEqual([
      {
        source: smithPaper,
        label: 'Smith and Lee (2021, p. 2)',
        // Page labels are ['i', 'ii', '1', '2', '3'], so label '2' is physical page 4.
        page: 4,
      },
      {
        source: jonesPaper,
        label: 'Jones (2019)',
        page: undefined,
      },
    ]);
  });

  test('returns empty list when comment has no @ citations', () => {
    expect(resolvedCommentSources('Plain comment', allSources)).toEqual([]);
  });
});
