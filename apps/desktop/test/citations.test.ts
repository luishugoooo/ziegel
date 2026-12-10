import { describe, expect, test } from 'bun:test';
import { ChangeSet, EditorSelection, EditorState } from '@codemirror/state';
import type { SourceHighlight, SourceItem } from '@ziegel/shared';
import {
  formatApaAuthors,
  formatApaCitation,
  formatApaGroupItem,
  resolveLocatorPage,
} from '../src/renderer/src/components/citations/apa';
import { mapCitationRange } from '../src/renderer/src/components/citations/citation-popover';
import {
  applyMarkdownCitationChoice,
  escapeMarkdownInline,
  findMarkdownCitations,
  formatMarkdownCitation,
  formatMarkdownGroupItem,
  formatMarkdownHighlightCitation,
  formatMarkdownInlineQuote,
  markdownCitationContext,
  markdownNoteExcerpts,
} from '../src/renderer/src/components/citations/markdown-citations';
import {
  configureNote,
  type NoteContext,
  noteContext,
} from '../src/renderer/src/components/notes/note-context';
import { CitationWidget } from '../src/renderer/src/components/notes/note-links-citations';
import {
  decorateVisible,
  noteLivePreview,
} from '../src/renderer/src/components/notes/note-live-preview';
import { renderInlineNote } from '../src/renderer/src/components/notes/note-markdown';
import { extractMarkdownProseSpans } from '../src/renderer/src/lib/prose';
import { noteMarkdown } from '../src/shared/note-math-syntax';

const singleAuthor: SourceItem = {
  id: 'src-1',
  type: 'article',
  title: 'Situated Cognition',
  authors: [{ kind: 'person', first: 'Alice', last: 'Smith' }],
  year: '2021',
  citekey: 'smith2021',
  collections: [],
  tags: [],
  highlights: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  attachment: {
    kind: 'pdf',
    path: 'attachments/smith.pdf',
    sha256: 'sha-smith',
    pageLabels: ['i', 'ii', '1', '2', 'S-[1]'],
  },
};

const twoAuthors: SourceItem = {
  ...singleAuthor,
  id: 'src-2',
  title: 'Paired Reasoning',
  authors: [
    { kind: 'person', first: 'Alice', last: 'Smith' },
    { kind: 'person', first: 'Bob', last: 'Jones' },
  ],
  year: '2022',
  citekey: 'smithjones2022',
  attachment: undefined,
};

const threeAuthors: SourceItem = {
  ...singleAuthor,
  id: 'src-3',
  title: 'Group Dynamics in Research',
  authors: [
    { kind: 'person', first: 'Alice', last: 'Smith' },
    { kind: 'person', first: 'Bob', last: 'Jones' },
    { kind: 'person', first: 'Cara', last: 'Lee' },
  ],
  year: '2023',
  citekey: 'smith2023',
  attachment: undefined,
};

const orgNoYear: SourceItem = {
  ...singleAuthor,
  id: 'src-4',
  title: 'Global Education Standards',
  authors: [{ kind: 'org', name: 'UNESCO' }],
  year: undefined,
  citekey: 'unesco',
  attachment: undefined,
};

const noAuthor: SourceItem = {
  ...singleAuthor,
  id: 'src-5',
  title:
    'A Very Long Anonymous Title About Academic Workspaces and Note Taking',
  authors: [],
  year: '2024',
  citekey: 'anon2024',
  attachment: undefined,
};

const hyphenKeySource: SourceItem = {
  ...singleAuthor,
  id: 'src-6',
  title: 'Hyphenated Key Paper',
  authors: [{ kind: 'person', first: 'Dana', last: 'Hyphen' }],
  year: '2025',
  citekey: 'smith2021-',
  attachment: undefined,
};

const allSources = [
  singleAuthor,
  twoAuthors,
  threeAuthors,
  orgNoYear,
  noAuthor,
  hyphenKeySource,
];

function createState(
  doc: string,
  anchor = doc.length,
  overrides: Partial<NoteContext> = {},
) {
  const base = EditorState.create({
    doc,
    selection: EditorSelection.cursor(anchor),
    extensions: [noteMarkdown, noteLivePreview],
  });
  return base.update({
    effects: configureNote.of({
      ...base.field(noteContext),
      sources: allSources,
      livePreview: true,
      pageLabels: new Map([['sha-smith', ['i', 'ii', '1', '2', 'S-[1]']]]),
      ...overrides,
    }),
  }).state;
}

describe('APA citation formatting', () => {
  test('formats parenthetical and in-text citations for 0, 1, 2, 3+ authors and orgs', () => {
    expect(formatApaCitation(singleAuthor, 'parenthetical')).toBe(
      '(Smith, 2021)',
    );
    expect(formatApaCitation(singleAuthor, 'intext')).toBe('Smith (2021)');
    expect(formatApaCitation(singleAuthor, 'parenthetical', 'p. 12')).toBe(
      '(Smith, 2021, p. 12)',
    );
    expect(formatApaCitation(singleAuthor, 'intext', 'p. 12')).toBe(
      'Smith (2021, p. 12)',
    );

    expect(formatApaCitation(twoAuthors, 'parenthetical')).toBe(
      '(Smith & Jones, 2022)',
    );
    expect(formatApaCitation(twoAuthors, 'intext')).toBe(
      'Smith and Jones (2022)',
    );

    expect(formatApaCitation(threeAuthors, 'parenthetical')).toBe(
      '(Smith et al., 2023)',
    );
    expect(formatApaCitation(threeAuthors, 'intext')).toBe(
      'Smith et al. (2023)',
    );

    expect(formatApaCitation(orgNoYear, 'parenthetical')).toBe(
      '(UNESCO, n.d.)',
    );
    expect(formatApaCitation(orgNoYear, 'intext')).toBe('UNESCO (n.d.)');

    expect(formatApaAuthors(noAuthor, 'parenthetical')).toBe(
      'A Very Long Anonymous Title…',
    );
    expect(formatApaGroupItem(twoAuthors, 'pp. 4–6')).toBe(
      'Smith & Jones, 2022, pp. 4–6',
    );
  });

  test('resolves numeric pages, page ranges, and exact hyphenated PDF page labels', () => {
    const labels = ['i', 'ii', '1', '2', '3', 'A-1', 'A-2'];
    expect(resolveLocatorPage('p. ii', labels)).toBe(2);
    expect(resolveLocatorPage('p. 1', labels)).toBe(3);
    expect(resolveLocatorPage('pp. 1–3', labels)).toBe(3);
    expect(resolveLocatorPage('p. A-1', labels)).toBe(6);
    expect(resolveLocatorPage('pp. A-1–A-2', labels)).toBe(6);
    expect(resolveLocatorPage('p. 12')).toBe(12);
    expect(resolveLocatorPage('pp. 12-15')).toBe(12);
    expect(resolveLocatorPage('pp. 12–15')).toBe(12);
    expect(resolveLocatorPage('ch. 3')).toBeUndefined();
  });
});

describe('Markdown citation formatting and parsing', () => {
  test('formats parenthetical, in-text, and inline-quote Markdown insertions', () => {
    const pdfHighlight: SourceHighlight = {
      id: 'hl-1',
      sourceId: 'src-1',
      color: 'amber',
      text: 'Knowledge\nis situated.',
      anchor: { kind: 'pdf', page: 4, rects: [] },
      createdAt: '2026-01-01T00:00:00Z',
    };
    expect(formatMarkdownCitation('smith2021', 'parenthetical')).toBe(
      '[@smith2021]',
    );
    expect(formatMarkdownCitation('smith2021', 'intext')).toBe('@smith2021');
    expect(
      formatMarkdownHighlightCitation(
        singleAuthor,
        pdfHighlight,
        'parenthetical',
        '2',
      ),
    ).toBe('[@smith2021, p. 2]');
    expect(
      formatMarkdownHighlightCitation(
        singleAuthor,
        pdfHighlight,
        'parenthetical',
        'S-[1]',
      ),
    ).toBe(String.raw`[@smith2021, p. S-\[1\]]`);
    expect(formatMarkdownGroupItem('smith2021', '12')).toBe(
      '@smith2021, p. 12',
    );
    expect(
      formatMarkdownHighlightCitation(
        singleAuthor,
        pdfHighlight,
        'intext',
        '2',
        '3',
      ),
    ).toBe('@smith2021 [pp. 2–3]');
    expect(formatMarkdownInlineQuote(singleAuthor, pdfHighlight, '2')).toBe(
      '"Knowledge is situated." [@smith2021, p. 2]',
    );

    // Escapes Markdown formatting and literal `@citekey` tokens inside quoted text
    const trickyHighlight: SourceHighlight = {
      ...pdfHighlight,
      text: 'Keep **literal** ==marks== and @smith2021 verbatim',
    };
    expect(escapeMarkdownInline('**a** @b $c$')).toBe(
      String.raw`\*\*a\*\* \@b \$c\$`,
    );
    expect(formatMarkdownInlineQuote(singleAuthor, trickyHighlight, '2')).toBe(
      String.raw`"Keep \*\*literal\*\* \==marks\== and \@smith2021 verbatim" [@smith2021, p. 2]`,
    );
  });

  test('parses parenthetical, multi-citation, and narrative citations while skipping links, wikilinks, emails, and escapes', () => {
    const line =
      'See [@smith2021], [@smith2021, p. ii], [@smith2021; @smithjones2022, p. 5], @smith2021 [p. 12], @smith2023[p. 4], @unesco, [[@smith2021]], [@smith2021](https://example.com), user@smith2021, \\@smith2021, \\[@smith2021].';
    const parsed = findMarkdownCitations(line);
    expect(
      parsed.map(({ from, to, form, items }) => ({
        raw: line.slice(from, to),
        form,
        items: items.map(({ citekey, locator }) => ({ citekey, locator })),
      })),
    ).toEqual([
      {
        raw: '[@smith2021]',
        form: 'parenthetical',
        items: [{ citekey: 'smith2021', locator: undefined }],
      },
      {
        raw: '[@smith2021, p. ii]',
        form: 'parenthetical',
        items: [{ citekey: 'smith2021', locator: 'p. ii' }],
      },
      {
        raw: '[@smith2021; @smithjones2022, p. 5]',
        form: 'parenthetical',
        items: [
          { citekey: 'smith2021', locator: undefined },
          { citekey: 'smithjones2022', locator: 'p. 5' },
        ],
      },
      {
        raw: '@smith2021 [p. 12]',
        form: 'intext',
        items: [{ citekey: 'smith2021', locator: 'p. 12' }],
      },
      {
        raw: '@smith2023[p. 4]',
        form: 'intext',
        items: [{ citekey: 'smith2023', locator: 'p. 4' }],
      },
      {
        raw: '@unesco',
        form: 'intext',
        items: [{ citekey: 'unesco', locator: undefined }],
      },
    ]);
  });

  test('detects active Markdown citation context for standalone, bracketed, and multi-citation triggers', () => {
    expect(markdownCitationContext(createState('Hello @smi'))).toMatchObject({
      query: 'smi',
      from: 6,
      to: 10,
      bracketed: false,
      inGroup: false,
    });
    expect(
      markdownCitationContext(createState('Hello [@smi]', 11)),
    ).toMatchObject({
      query: 'smi',
      from: 7,
      to: 11,
      bracketed: true,
      quoteFrom: 6,
      quoteTo: 12,
    });
    expect(
      markdownCitationContext(createState('Hello [@smith2021; @jon]', 23)),
    ).toMatchObject({
      query: 'jon',
      from: 19,
      to: 23,
      bracketed: true,
      inGroup: true,
    });

    // Preserves locators and neighboring items when replacing keys inside brackets/groups
    const applyChoice = (
      doc: string,
      anchor: number,
      citekey: string,
      form: 'parenthetical' | 'intext',
    ) => {
      const state = createState(doc, anchor);
      const ctx = markdownCitationContext(state);
      expect(ctx).not.toBeNull();
      const edit = ctx ? applyMarkdownCitationChoice(ctx, citekey, form) : null;
      return edit
        ? doc.slice(0, edit.from) + edit.insert + doc.slice(edit.to)
        : null;
    };

    expect(
      applyChoice('See [@abc, p. 12]', 9, 'new2024', 'parenthetical'),
    ).toBe('See [@new2024, p. 12]');
    expect(applyChoice('See [@abc, p. 12]', 9, 'new2024', 'intext')).toBe(
      'See @new2024 [p. 12]',
    );
    expect(applyChoice('See [@abc; @def]', 9, 'new2024', 'parenthetical')).toBe(
      'See [@new2024; @def]',
    );
    expect(applyChoice('See [@abc; @def]', 9, 'new2024', 'intext')).toBeNull();
    expect(
      applyChoice('See [@abc; @def]', 15, 'new2024', 'parenthetical'),
    ).toBe('See [@abc; @new2024]');
    expect(applyChoice('See [@abc; @def]', 15, 'new2024', 'intext')).toBeNull();
    expect(
      markdownCitationContext(createState('See [@abc, p. 5; @def]', 9)),
    ).toMatchObject({
      from: 5,
      to: 9,
      inGroup: true,
      quoteFrom: 5,
      quoteTo: 15,
    });
    // Escaped `[` in earlier locator does not break group detection for later members
    expect(
      applyChoice(
        String.raw`See [@a, p. S-\[1\]; @b]`,
        23,
        'new2024',
        'parenthetical',
      ),
    ).toBe(String.raw`See [@a, p. S-\[1\]; @new2024]`);
    expect(
      markdownCitationContext(
        createState(String.raw`See [@a, p. S-\[1\]; @b]`, 23),
      ),
    ).toMatchObject({ inGroup: true });
    // Literal `[[` inside inline code does not suppress citations before a later wikilink
    const codeWikiDoc = 'Use `[[` then [@a] then [[Wiki]].';
    expect(
      markdownCitationContext(
        createState(codeWikiDoc, codeWikiDoc.indexOf('@a') + 2),
      ),
    ).toMatchObject({ query: 'a', bracketed: true, inGroup: false });
    expect(applyChoice('See @abc [p. 12]', 8, 'new2024', 'parenthetical')).toBe(
      'See [@new2024, p. 12]',
    );
    expect(applyChoice('See @abc [p. 12]', 8, 'new2024', 'intext')).toBe(
      'See @new2024 [p. 12]',
    );
    for (const ignored of [
      'email user@smith',
      String.raw`escaped \@smith`,
      '`@smith`',
      '$@smith$',
      '[[@smith',
      '[text](https://example.com/@smith',
    ]) {
      expect(
        markdownCitationContext(
          createState(ignored, ignored.indexOf('@smith') + 6),
        ),
      ).toBeNull();
    }
  });

  test('extracts Markdown note excerpts expanding highlight embeds and omitting metadata', () => {
    const highlights = new Map<string, SourceHighlight>([
      [
        'hl-1',
        {
          id: 'hl-1',
          sourceId: 'src-1',
          color: 'amber',
          text: 'Quoted text.',
          annotation: 'My **comment** [@smith2021].',
          anchor: { kind: 'pdf', page: 5, rects: [] },
          createdAt: '2026-01-01T00:00:00Z',
        },
      ],
    ]);
    const excerpts = markdownNoteExcerpts(
      '# Title\n\n![[hl:hl-1]]\n\nOwn paragraph with [@smith2021, p. 2].',
      highlights,
    );
    expect(excerpts).toEqual([
      { text: 'Quoted text.', insertion: '> Quoted text.' },
      {
        text: 'My **comment** [@smith2021].',
        insertion: 'My **comment** [@smith2021].',
      },
      {
        text: 'Own paragraph with [@smith2021, p. 2].',
        insertion: 'Own paragraph with [@smith2021, p. 2].',
      },
    ]);
  });
});

describe('Markdown Live Preview APA citations', () => {
  function citationWidgets(state: EditorState) {
    const { decorations } = decorateVisible(state, [
      { from: 0, to: state.doc.length },
    ]);
    const widgets: {
      from: number;
      to: number;
      sourceId: string;
      label: string;
      page: number | undefined;
    }[] = [];
    decorations.between(0, state.doc.length, (from, to, value) => {
      const widget = value.spec.widget;
      if (widget instanceof CitationWidget) {
        widgets.push({
          from,
          to,
          sourceId: widget.entry.sourceId,
          label: widget.entry.label,
          page: widget.entry.page,
        });
      }
    });
    return widgets;
  }

  test('renders clickable APA widgets in Edit mode and reveals raw syntax while editing or in Source mode', () => {
    const doc =
      'First [@smith2021, p. ii], second @smithjones2022, third [@smith2021; @smith2023], and @unknown.';
    const away = createState(doc, 0);
    expect(citationWidgets(away)).toEqual([
      {
        from: doc.indexOf('[@smith2021, p. ii]'),
        to: doc.indexOf('[@smith2021, p. ii]') + '[@smith2021, p. ii]'.length,
        sourceId: 'src-1',
        label: '(Smith, 2021, p. ii)',
        page: 2,
      },
      {
        from: doc.indexOf('@smithjones2022'),
        to: doc.indexOf('@smithjones2022') + '@smithjones2022'.length,
        sourceId: 'src-2',
        label: 'Smith and Jones (2022)',
        page: undefined,
      },
      {
        from: doc.indexOf('@smith2021;'),
        to: doc.indexOf('@smith2021;') + '@smith2021'.length,
        sourceId: 'src-1',
        label: 'Smith, 2021',
        page: undefined,
      },
      {
        from: doc.indexOf('@smith2023]'),
        to: doc.indexOf('@smith2023]') + '@smith2023'.length,
        sourceId: 'src-3',
        label: 'Smith et al., 2023',
        page: undefined,
      },
    ]);

    // Cursor immediately after inserted citation renders as APA immediately
    const rightAfterFirst = createState(
      doc,
      doc.indexOf('[@smith2021, p. ii]') + '[@smith2021, p. ii]'.length,
    );
    expect(citationWidgets(rightAfterFirst)).toHaveLength(4);

    // Cursor inside first citation reveals its raw syntax while others remain APA
    const insideFirst = createState(
      doc,
      doc.indexOf('[@smith2021, p. ii]') + 2,
    );
    expect(citationWidgets(insideFirst)).toHaveLength(3);

    // Active citation menu keeps that token raw until dismissed
    const activeMenu = createState(
      doc,
      doc.indexOf('@smithjones2022') + '@smithjones2022'.length,
      { activeCitationFrom: doc.indexOf('@smithjones2022') },
    );
    expect(citationWidgets(activeMenu)).toHaveLength(3);

    // Source mode reveals all raw citations
    const sourceMode = createState(doc, 0, { livePreview: false });
    expect(citationWidgets(sourceMode)).toHaveLength(0);

    // Trailing-hyphen citekey (both bracketed and in-text), bracketed PDF page label,
    // and inline code `[[` before a later wikilink all render cleanly
    const specialDoc =
      String.raw`Hyphen [@smith2021-] and @smith2021-, bracketed [@smith2021, p. S-\[1\]], and ` +
      '`[[`' +
      ' then [@smith2021] then [[Wiki]].';
    const special = createState(specialDoc, 0);
    expect(citationWidgets(special)).toEqual([
      {
        from: specialDoc.indexOf('[@smith2021-]'),
        to: specialDoc.indexOf('[@smith2021-]') + '[@smith2021-]'.length,
        sourceId: 'src-6',
        label: '(Hyphen, 2025)',
        page: undefined,
      },
      {
        from: specialDoc.indexOf('@smith2021-,'),
        to: specialDoc.indexOf('@smith2021-,') + '@smith2021-'.length,
        sourceId: 'src-6',
        label: 'Hyphen (2025)',
        page: undefined,
      },
      {
        from: specialDoc.indexOf(String.raw`[@smith2021, p. S-\[1\]]`),
        to:
          specialDoc.indexOf(String.raw`[@smith2021, p. S-\[1\]]`) +
          String.raw`[@smith2021, p. S-\[1\]]`.length,
        sourceId: 'src-1',
        label: '(Smith, 2021, p. S-[1])',
        page: 5,
      },
      {
        from: specialDoc.indexOf('[@smith2021]'),
        to: specialDoc.indexOf('[@smith2021]') + '[@smith2021]'.length,
        sourceId: 'src-1',
        label: '(Smith, 2021)',
        page: undefined,
      },
    ]);
  });

  test('renders clickable APA buttons in inline table HTML and excludes full citations from prose spans', () => {
    const html = renderInlineNote(
      'See [@smith2021, p. ii] and @smithjones2022 and [@smith2021; @smith2023]',
      allSources,
      undefined,
      undefined,
      new Map([['sha-smith', ['i', 'ii', '1', '2', '3']]]),
    );
    expect(html).toContain(
      '<button type="button" class="note-citation" data-source="src-1" data-page="2">(Smith, 2021, p. ii)</button>',
    );
    expect(html).toContain(
      '<button type="button" class="note-citation" data-source="src-2">Smith and Jones (2022)</button>',
    );
    expect(html).toContain(
      '<span class="note-citation-group">(<button type="button" class="note-citation" data-source="src-1">Smith, 2021</button>; <button type="button" class="note-citation" data-source="src-3">Smith et al., 2023</button>)</span>',
    );

    // Table inline rendering does not hijack Markdown links or email-like tokens
    const safeHtml = renderInlineNote(
      'Link [@smith2021](https://example.com) and user@smith2021 stay plain',
      allSources,
    );
    expect(safeHtml).toContain(
      '<a href="https://example.com" data-external>@smith2021</a>',
    );
    expect(safeHtml).not.toContain('class="note-citation"');
    expect(safeHtml).toContain('user@smith2021');

    const prose = extractMarkdownProseSpans(
      'Claim [@smith2021, p. ii] and @smith2023 [p. 12] end.',
    )
      .map((s) => s.text)
      .join(' ');
    expect(prose).toContain('Claim');
    expect(prose).toContain('end.');
    expect(prose).not.toContain('smith2021');
    expect(prose).not.toContain('p. ii');
    expect(prose).not.toContain('p. 12');
  });

  test('maps pending Cite-from-note ranges around collaborator edits without swallowing adjacent text', () => {
    // Empty caret at offset 4 stays empty after collaborator inserts at offset 4
    const empty = mapCitationRange(
      { from: 4, to: 4 },
      ChangeSet.of({ from: 4, insert: 'collab ' }, 10),
    );
    expect(empty).toEqual({ from: 11, to: 11 });

    // Non-empty range `[@a]` (4..8) excludes insertions immediately before or after
    const afterInsert = mapCitationRange(
      { from: 4, to: 8 },
      ChangeSet.of({ from: 8, insert: ' (draft)' }, 10),
    );
    expect(afterInsert).toEqual({ from: 4, to: 8 });

    const beforeInsert = mapCitationRange(
      { from: 4, to: 8 },
      ChangeSet.of({ from: 4, insert: 'prefix ' }, 10),
    );
    expect(beforeInsert).toEqual({ from: 11, to: 15 });

    // Deleting the entire target collapses cleanly to an empty caret
    const deleted = mapCitationRange(
      { from: 4, to: 8 },
      ChangeSet.of({ from: 4, to: 8, insert: '' }, 10),
    );
    expect(deleted).toEqual({ from: 4, to: 4 });
  });
});
