import { describe, expect, it } from 'bun:test';
import { syntaxTree } from '@codemirror/language';
import {
  getSearchQuery,
  SearchQuery,
  search,
  setSearchQuery,
} from '@codemirror/search';
import { EditorSelection, EditorState, StateEffect } from '@codemirror/state';
import type { DecorationSet, EditorView } from '@codemirror/view';
import { formatHighlightBlock, type SourceItem } from '@ziegel/shared';
import { documentSave } from '../src/renderer/src/components/notes/document-save';
import {
  activeHighlightCommentBlockId,
  backspaceInHighlight,
  clampSelectionOutOfProtected,
  configureNote,
  deleteInHighlight,
  deleteWordBackwardInHighlight,
  deleteWordForwardInHighlight,
  enterInHighlight,
  escapeHighlightBlock,
  exitHighlightBlock,
  focusAfterHighlight,
  focusBeforeHighlight,
  indentListItem,
  insertMarkdownLink,
  moveHighlightHorizontally,
  moveHighlightVertically,
  noteEphemeralEdit,
  noteExtensions,
  noteInternalEdit,
  noteState,
  openHighlightComment,
  outdentListItem,
  selectAllInHighlight,
  toggleWrap,
} from '../src/renderer/src/components/notes/note-extensions';
import {
  canonicalizeHighlightComments,
  highlightActions,
  highlightBlocks,
  mergeNote,
  parseMarkdownTable,
  preserveActiveHighlight,
  renderNote,
  toggleTaskInMarkdown,
} from '../src/renderer/src/components/notes/note-markdown';
import {
  createNoteLinkIndex,
  formatNoteLink,
  noteLinkSummary,
  withNoteIdentity,
} from '../src/shared/note-links';
import { noteMarkdown } from '../src/shared/note-math-syntax';

const sampleSources: SourceItem[] = [
  {
    id: 'src-1',
    citekey: 'smith2021',
    type: 'article',
    title: 'Situated Cognition and Learning',
    authors: [{ kind: 'person', first: 'Ada', last: 'Smith' }],
    year: 2021,
    collectionIds: [],
    tags: [],
    highlights: [
      {
        id: 'hl-1',
        sourceId: 'src-1',
        attachmentSha256: 'a'.repeat(64),
        anchor: { kind: 'pdf' as const, page: 12, rects: [] },
        text: 'Knowledge is situated in activity.',
        color: 'amber',
        annotation: 'Key thesis',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  },
];

function createNoteState(doc: string, cursor = 0, livePreview = true) {
  let state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(cursor),
    extensions: [noteMarkdown, noteExtensions],
  });
  // Force full synchronous parse so syntaxTree is complete in tests
  syntaxTree(state);
  state = state.update({
    effects: configureNote.of({
      sources: sampleSources,
      linkedSourceId: 'src-1',
      livePreview,
      jump: () => {},
      openReader: () => {},
      openExternal: () => {},
    }),
  }).state;
  return state;
}

function collectDecorations(set: DecorationSet) {
  const items: {
    from: number;
    to: number;
    kind: 'replace' | 'mark' | 'line' | 'widget';
    className?: string;
    widgetName?: string;
    block?: boolean;
  }[] = [];
  const cursor = set.iter();
  while (cursor.value) {
    const spec = cursor.value.spec as {
      class?: string;
      attributes?: { class?: string };
      widget?: { constructor?: { name?: string } };
      block?: boolean;
    };
    const isLine =
      cursor.from === cursor.to &&
      !spec.widget &&
      Boolean(spec.class || spec.attributes?.class);
    const isWidget = cursor.from === cursor.to && Boolean(spec.widget);
    const isReplace =
      cursor.from < cursor.to &&
      ('widget' in spec ||
        (!spec.class && !spec.attributes && !('tagName' in spec)));
    items.push({
      from: cursor.from,
      to: cursor.to,
      kind: isLine
        ? 'line'
        : isWidget
          ? 'widget'
          : isReplace
            ? 'replace'
            : 'mark',
      className: spec.class ?? spec.attributes?.class,
      widgetName: spec.widget?.constructor?.name,
      block: spec.block,
    });
    cursor.next();
  }
  return items;
}

function runCommand(
  doc: string,
  selection: { anchor: number; head?: number },
  command: (view: EditorView) => boolean,
) {
  let state = EditorState.create({
    doc,
    selection: EditorSelection.range(
      selection.anchor,
      selection.head ?? selection.anchor,
    ),
    extensions: [noteMarkdown, noteExtensions],
  });
  const fakeView = {
    get state() {
      return state;
    },
    dispatch(spec: Parameters<EditorState['update']>[0]) {
      state = state.update(spec).state;
    },
  } as unknown as EditorView;
  const handled = command(fakeView);
  return { handled, state };
}

describe('note-markdown helpers', () => {
  it('renders only managed image paths in the reading view', () => {
    const markdown = [
      '![A & B](../assets/plot%20one.png)',
      '![Old clip](notes/assets/clip.png)',
      '![Remote image](https://example.test/figure.png)',
      '![Outside project](../../other/figure.png)',
    ].join('\n\n');
    const html = renderNote(
      markdown,
      [],
      undefined,
      undefined,
      undefined,
      'notes/drafts/chapter.md',
    );
    expect(html).toContain(
      'data-note-image="notes/assets/plot one.png" alt="A &amp; B"',
    );
    expect(html).toContain('data-note-image="notes/assets/clip.png"');
    expect(html.match(/<img /g)).toHaveLength(2);
    expect(html).toContain('Remote image');
    expect(html).toContain('Outside project');
  });

  it('parses highlight blocks with accurate metaEnd and annotations while ignoring fenced code', () => {
    const md = [
      '```md',
      '<!-- ziegel:hl:fake -->',
      '> ignored',
      '<!-- /ziegel:hl:fake -->',
      '```',
      '',
      '<!-- ziegel:hl:hl-1 -->',
      '> Knowledge is situated',
      '> across two lines.',
      '',
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)',
      '',
      'My comment here',
      '<!-- /ziegel:hl:hl-1 -->',
    ].join('\n');

    const blocks = highlightBlocks(md);
    expect(blocks).toHaveLength(1);
    const [block] = blocks;
    expect(block.id).toBe('hl-1');
    expect(block.annotation).toBe('My comment here');
    expect(md.slice(block.bodyStart, block.quoteEnd)).toBe(
      '> Knowledge is situated\n> across two lines.',
    );
    expect(md.slice(block.metaEnd - 1, block.metaEnd)).toBe(')');
    expect(md.slice(block.bodyEnd, block.end)).toBe('<!-- /ziegel:hl:hl-1 -->');
  });

  it('keeps PDF section headers inside highlight metadata and never duplicates them across edits', () => {
    const highlight = {
      id: 'hl-sec',
      sourceId: 'src-1',
      attachmentSha256: 'a'.repeat(64),
      anchor: { kind: 'pdf' as const, page: 4, rects: [] },
      section: '3.2 Evaluation & Results',
      text: 'Latency drops by 40%.',
      color: 'amber' as const,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };

    const initialDoc = formatHighlightBlock(highlight);
    const [initialBlock] = highlightBlocks(initialDoc);
    expect(initialBlock).toBeDefined();
    expect(initialBlock.annotation).toBe('');
    expect(
      initialDoc.slice(initialBlock.quoteEnd, initialBlock.metaEnd),
    ).toContain('· 3.2 Evaluation & Results');

    // Protect the section header suffix from accidental edits
    const state = createNoteState(initialDoc, 0, true);
    const sectionPos = initialDoc.indexOf('Evaluation');
    const blocked = state.update({
      changes: { from: sectionPos, to: sectionPos, insert: 'X' },
    }).state;
    expect(blocked.doc.toString()).toBe(initialDoc);

    // Simulate "Add a note…" + typing + repeated formatHighlightBlock round-trips
    const existingBetween = state.sliceDoc(
      initialBlock.metaEnd,
      initialBlock.bodyEnd,
    );
    const leadingNewlines = existingBetween.match(/^\n*/)?.[0].length ?? 0;
    const withLine = state.update({
      changes: {
        from: initialBlock.metaEnd,
        to: initialBlock.metaEnd,
        insert: '\n'.repeat(3 - leadingNewlines),
      },
      selection: { anchor: initialBlock.metaEnd + 2 },
      annotations: noteInternalEdit.of(true),
    }).state;
    const edited = withLine.update({
      changes: {
        from: withLine.selection.main.head,
        to: withLine.selection.main.head,
        insert: 'Verify sample size',
      },
    }).state;

    const [afterFirstEdit] = highlightBlocks(edited.doc.toString());
    expect(afterFirstEdit.annotation).toBe('Verify sample size');

    // Re-syncing highlight metadata back to markdown must not duplicate the section header
    const resyncedDoc = formatHighlightBlock({
      ...highlight,
      annotation: afterFirstEdit.annotation,
    });
    expect(resyncedDoc.match(/· 3\.2 Evaluation & Results/g)).toHaveLength(1);
    const [afterResync] = highlightBlocks(resyncedDoc);
    expect(afterResync.annotation).toBe('Verify sample size');
  });

  it('parses GFM tables with alignments, escaped pipes, and cell offsets', () => {
    const table = [
      '| Name | Score | Notes |',
      '| :--- | :---: | ---: |',
      '| **Ada** | 95 | `a | b` and c\\|d |',
    ].join('\n');
    const parsed = parseMarkdownTable(table, 10);
    expect(parsed).not.toBeNull();
    expect(parsed?.alignments).toEqual(['left', 'center', 'right']);
    expect(parsed?.headers.map((h) => h.text)).toEqual([
      'Name',
      'Score',
      'Notes',
    ]);
    expect(parsed?.rows[0].map((c) => c.text)).toEqual([
      '**Ada**',
      '95',
      '`a | b` and c|d',
    ]);
    // Verify cell offset points into the exact cell text
    const nameCell = parsed?.headers[0];
    expect(nameCell).toBeDefined();
    if (nameCell) {
      expect(table.slice(nameCell.from - 10, nameCell.to - 10)).toBe('Name');
    }
  });

  it('toggles task checkboxes while skipping fenced code blocks', () => {
    const md = [
      '```md',
      '- [ ] not a real task',
      '```',
      '- [ ] First task',
      '  - [X] Nested done',
    ].join('\n');

    const toggledFirst = toggleTaskInMarkdown(md, 0);
    expect(toggledFirst).toContain('- [x] First task');
    expect(toggledFirst).toContain('- [ ] not a real task');

    const toggledSecond = toggleTaskInMarkdown(toggledFirst ?? '', 1);
    expect(toggledSecond).toContain('  - [ ] Nested done');
  });

  it('renders embedded PDF labels without changing saved page targets', () => {
    const sha = 'a'.repeat(64);
    const sources: SourceItem[] = [
      {
        ...sampleSources[0],
        attachment: { kind: 'pdf', path: 'sources/source.pdf', sha256: sha },
      },
    ];
    const target = 'ziegel://source/src-1?page=12&hl=hl-1';
    const markdown = `[p. 12](${target})`;
    const labels = Array<string>(12).fill('');
    labels[11] = 'xii';
    const html = renderNote(
      markdown,
      sources,
      'src-1',
      undefined,
      new Map([[sha, labels]]),
    );
    expect(html).toContain(
      'data-ziegel="ziegel://source/src-1?page=12&amp;hl=hl-1">p. xii</button>',
    );
    expect(renderNote(markdown, sources, 'src-1')).toContain(
      '>PDF page 12</button>',
    );
  });

  it('renders interactive checkboxes, tables, citations, highlights, and strips raw HTML in preview', () => {
    const md = [
      '# Title',
      '',
      '- [ ] Todo item',
      '- [x] Done item',
      '',
      '| A | B |',
      '| - | - |',
      '| 1 | @smith2021 |',
      '',
      '<script>alert(1)</script>',
      '',
      '[bad](javascript:alert(1)) [good](https://example.com)',
    ].join('\n');

    const html = renderNote(md, sampleSources, 'src-1');
    expect(html).toContain('data-task-index="0"');
    expect(html).toContain('data-task-index="1" checked');
    expect(html).toContain('<div class="note-table-wrap"><table>');
    expect(html).toContain('@smith2021');
    expect(html).toContain('href="https://example.com" data-external');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('javascript:');
  });
});

describe('documentSave concurrency', () => {
  it('marks merged writes as saved when no newer external update arrives during write', async () => {
    const statuses: string[] = [];
    const writes: string[] = [];
    const controller = documentSave(
      async (draft, previous) => {
        const latest = 'external\n\nbase';
        const next = mergeNote(previous, draft, latest);
        if (latest !== previous) controller.accept(latest, mergeNote);
        if (next !== latest) {
          controller.markWriting(next);
          writes.push(next);
        }
        return next;
      },
      (status) => statuses.push(status),
      () => {},
    );

    controller.accept('base', mergeNote);
    controller.edit('base\n\nlocal');
    const ok = await controller.flush();
    expect(ok).toBe(true);
    expect(writes).toEqual(['external\n\nbase\n\nlocal']);
    expect(statuses.at(-1)).toBe('saved');
    controller.close();
  });

  it('starts persisting synchronously on close() so an immediate read sees the flushed edit', async () => {
    const events: string[] = [];
    let disk = '@chen2024ziegel';
    let queue: Promise<unknown> = Promise.resolve();
    const serialize = <T>(task: () => Promise<T>): Promise<T> => {
      const next = queue.then(task);
      queue = next.catch(() => {});
      return next;
    };

    const controller = documentSave(
      (content) =>
        serialize(async () => {
          events.push(`write:${content}`);
          await Promise.resolve();
          disk = content;
        }),
      () => {},
      () => {},
    );

    controller.accept(disk, (_base, _draft, incoming) => incoming);
    controller.edit('@chen2024ziegelx');
    controller.close();
    const readAfterClose = await serialize(async () => {
      events.push(`read:${disk}`);
      return disk;
    });

    expect(readAfterClose).toBe('@chen2024ziegelx');
    expect(events).toEqual(['write:@chen2024ziegelx', 'read:@chen2024ziegelx']);
  });

  it('flushes a corrected draft queued during a rejected write', async () => {
    const firstWrite = Promise.withResolvers<void>();
    const writes: string[] = [];
    const statuses: string[] = [];
    const controller = documentSave(
      async (content) => {
        writes.push(content);
        if (content === 'invalid') await firstWrite.promise;
      },
      (status) => statuses.push(status),
      () => {},
    );

    controller.edit('invalid');
    const rejected = controller.flush();
    controller.edit('corrected');
    const corrected = controller.flush();
    firstWrite.reject(new Error('Invalid edit'));

    expect(await rejected).toBe(false);
    expect(await corrected).toBe(true);
    expect(writes).toEqual(['invalid', 'corrected']);
    expect(statuses.at(-1)).toBe('saved');
    controller.discard();
  });

  it('drains edits made during an in-flight write before allowing unload', async () => {
    const firstWrite = Promise.withResolvers<void>();
    const secondWrite = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const writes: string[] = [];
    const controller = documentSave(
      async (content) => {
        writes.push(content);
        if (content === 'first') await firstWrite.promise;
        else {
          secondStarted.resolve();
          await secondWrite.promise;
        }
      },
      () => {},
      () => {},
    );
    controller.edit('first');
    const writing = controller.flush();
    const saving = controller.flushLatest();
    controller.edit('second');
    firstWrite.resolve();
    await writing;
    await secondStarted.promise;
    expect(writes).toEqual(['first', 'second']);
    secondWrite.resolve();
    expect(await saving).toBe(true);
    controller.discard();
  });

  it('keeps the failed unload draft and can save it on retry', async () => {
    const writes: string[] = [];
    const controller = documentSave(
      async (content) => {
        writes.push(content);
        if (writes.length === 1) throw new Error('disk unavailable');
      },
      () => {},
      () => {},
    );
    controller.edit('draft');
    expect(await controller.flushLatest()).toBe(false);
    expect(await controller.flushLatest()).toBe(true);
    expect(writes).toEqual(['draft', 'draft']);
    controller.discard();
  });

  it('handles re-entrant flush() calls from onStatus without duplicate writes or deadlocks', async () => {
    const writes: string[] = [];
    let reentered = false;
    let reentrantPromise: Promise<boolean> | undefined;
    const controller = documentSave(
      async (content) => {
        await Promise.resolve();
        writes.push(content);
      },
      (status) => {
        if (status === 'saving' && !reentered) {
          reentered = true;
          reentrantPromise = controller.flush();
        }
      },
      () => {},
    );

    controller.accept('v0', (_base, _draft, incoming) => incoming);
    controller.edit('v1');
    const [first, second] = await Promise.all([
      controller.flush(),
      Promise.resolve().then(() => reentrantPromise ?? true),
    ]);

    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(writes).toEqual(['v1']);
    controller.close();
  });
});

describe('Obsidian-style Live Preview decorations', () => {
  it('hides markdown markers when cursor is away and reveals them when cursor touches the construct', () => {
    const doc = [
      '# Heading One',
      '',
      'Some **bold**, *italic*, ~~strike~~, `code`, and [link](https://example.com).',
      '',
      '- Bullet item',
      '- [ ] Open task',
      '- [x] Done task',
      '',
      '> Blockquote line',
      '',
      '---',
      '',
      '| Col 1 | Col 2 |',
      '| --- | --- |',
      '| A | B |',
      '',
      'Footer line',
    ].join('\n');

    // Cursor on the very last line (away from all formatted constructs)
    const awayState = createNoteState(doc, doc.length, true);
    const awayDecos = collectDecorations(
      awayState.field(noteState).decorations,
    );

    // Heading mark "# " is hidden via replace
    expect(
      awayDecos.some((d) => d.kind === 'replace' && d.from === 0 && d.to === 2),
    ).toBe(true);
    // Bold/italic/strike/code marks hidden, content styled
    expect(
      awayDecos.some((d) => d.kind === 'mark' && d.className === 'note-strong'),
    ).toBe(true);
    expect(
      awayDecos.some((d) => d.kind === 'mark' && d.className === 'note-em'),
    ).toBe(true);
    expect(
      awayDecos.some((d) => d.kind === 'mark' && d.className === 'note-strike'),
    ).toBe(true);
    expect(
      awayDecos.some(
        (d) => d.kind === 'mark' && d.className === 'note-inline-code',
      ),
    ).toBe(true);
    expect(
      awayDecos.some((d) => d.kind === 'mark' && d.className === 'note-link'),
    ).toBe(true);
    // Widgets rendered for bullet, task checkboxes, horizontal rule, and table
    expect(awayDecos.some((d) => d.widgetName === 'BulletWidget')).toBe(true);
    expect(
      awayDecos.filter((d) => d.widgetName === 'TaskCheckboxWidget'),
    ).toHaveLength(2);
    expect(awayDecos.some((d) => d.widgetName === 'HorizontalRuleWidget')).toBe(
      true,
    );
    expect(
      awayDecos.some((d) => d.widgetName === 'TableWidget' && d.block),
    ).toBe(true);

    // Move cursor onto the heading line -> "# " should NOT be hidden, should have .note-heading-mark
    const onHeading = awayState.update({
      selection: EditorSelection.cursor(4),
    }).state;
    const headingDecos = collectDecorations(
      onHeading.field(noteState).decorations,
    );
    expect(
      headingDecos.some(
        (d) => d.kind === 'replace' && d.from === 0 && d.to === 2,
      ),
    ).toBe(false);
    expect(
      headingDecos.some(
        (d) => d.kind === 'mark' && d.className === 'note-heading-mark',
      ),
    ).toBe(true);

    // Move cursor inside **bold** -> ** markers should reveal while text remains .note-strong
    const boldPos = doc.indexOf('bold') + 1;
    const onBold = awayState.update({
      selection: EditorSelection.cursor(boldPos),
    }).state;
    const boldDecos = collectDecorations(onBold.field(noteState).decorations);
    const openStar = doc.indexOf('**bold**');
    expect(
      boldDecos.some((d) => d.kind === 'replace' && d.from === openStar),
    ).toBe(false);
    expect(
      boldDecos.some((d) => d.kind === 'mark' && d.className === 'note-strong'),
    ).toBe(true);
    expect(
      boldDecos.some(
        (d) =>
          d.kind === 'mark' &&
          d.className === 'note-syntax' &&
          d.from === openStar,
      ),
    ).toBe(true);

    // Move cursor inside the table -> TableWidget disappears and raw table lines get .note-table-source
    const tablePos = doc.indexOf('| A | B |') + 2;
    const onTable = awayState.update({
      selection: EditorSelection.cursor(tablePos),
    }).state;
    const tableDecos = collectDecorations(onTable.field(noteState).decorations);
    expect(tableDecos.some((d) => d.widgetName === 'TableWidget')).toBe(false);
    expect(
      tableDecos.some(
        (d) => d.kind === 'line' && d.className?.includes('note-table-source'),
      ),
    ).toBe(true);
  });

  it('shows raw syntax in Source mode (livePreview: false)', () => {
    const doc =
      '# Heading\n\n**bold** and [link](https://example.com)\n\n| A | B |\n| - | - |\n| 1 | 2 |';
    const sourceState = createNoteState(doc, doc.length, false);
    const decos = collectDecorations(sourceState.field(noteState).decorations);
    expect(decos.filter((d) => d.kind === 'replace')).toHaveLength(0);
    expect(
      decos.some(
        (d) => d.kind === 'mark' && d.className === 'note-heading-mark',
      ),
    ).toBe(true);
    expect(
      decos.some((d) => d.kind === 'mark' && d.className === 'note-strong'),
    ).toBe(true);
  });

  it('never emits overlapping replace decorations and preserves full live preview alongside highlight blocks', () => {
    const doc = [
      '# Title with \\*escape\\* and **bold**',
      '',
      'Link with [**bold *italic* `code`**](https://example.com) and ***triple*** and @smith2021',
      '',
      '- [ ] Open task',
      '',
      '<!-- ziegel:hl:hl-1 -->',
      '> **Quoted** passage with [link](https://example.com) and @smith2021',
      '',
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)',
      '',
      'Annotation with *emphasis* and `code`',
      '<!-- /ziegel:hl:hl-1 -->',
      '',
      '> Plain blockquote line',
      '> > Nested quote with **bold** and `code`',
      '',
      '```ts',
      'const x = "**not bold** @smith2021";',
      '```',
      '',
      '| **Header** | `Code` |',
      '| --- | --- |',
      '| [link](https://example.com) | @smith2021 |',
      '',
      'End',
    ].join('\n');

    for (const pos of [
      0,
      15,
      doc.indexOf('Quoted'),
      doc.indexOf('Annotation'),
      doc.length,
    ]) {
      const state = createNoteState(doc, pos, true);
      const decos = collectDecorations(state.field(noteState).decorations);
      const replaces = decos
        .filter((d) => d.kind === 'replace')
        .sort((a, b) => a.from - b.from || a.to - b.to);
      for (let i = 1; i < replaces.length; i++) {
        expect(replaces[i].from).toBeGreaterThanOrEqual(replaces[i - 1].to);
      }
      if (pos === doc.length) {
        // Verify full live preview works EVEN when highlight blocks are present
        expect(
          decos.some((d) => d.kind === 'replace' && d.from === 0 && d.to === 2),
        ).toBe(true);
        expect(decos.some((d) => d.widgetName === 'TaskCheckboxWidget')).toBe(
          true,
        );
        expect(
          decos.some((d) => d.widgetName === 'TableWidget' && d.block),
        ).toBe(true);
        expect(decos.some((d) => d.widgetName === 'HighlightCapWidget')).toBe(
          true,
        );
        expect(
          decos.some((d) => d.widgetName === 'HighlightFooterWidget'),
        ).toBe(true);
        expect(decos.some((d) => d.widgetName === 'PageLinkWidget')).toBe(true);
        expect(
          decos.some(
            (d) =>
              d.kind === 'line' && d.className?.includes('note-blockquote'),
          ),
        ).toBe(true);
        expect(
          decos.some((d) => d.kind === 'mark' && d.className === 'note-strong'),
        ).toBe(true);
      }
    }
  });
});

describe('highlight quote protection & formatting commands', () => {
  it('finds visible highlight text and skips hidden Markdown in live preview', () => {
    const doc = [
      '<!-- ziegel:hl:war -->',
      '> War and movements',
      '',
      '[p. 12](ziegel://source/src-1?page=12&hl=war)',
      '',
      'Germany is adjacent to war',
      '<!-- /ziegel:hl:war -->',
    ].join('\n');
    const quote = doc.indexOf('War');
    const comment = doc.indexOf('war\n');

    for (const regexp of [false, true]) {
      for (const livePreview of [true, false]) {
        const state = createNoteState(doc, comment, livePreview).update({
          effects: [
            StateEffect.appendConfig.of(search()),
            setSearchQuery.of(new SearchQuery({ search: 'war', regexp })),
          ],
        }).state;
        const cursor = getSearchQuery(state).getCursor(state);
        const positions = [];
        for (let match = cursor.next(); !match.done; match = cursor.next()) {
          positions.push(match.value.from);
        }
        expect(positions).toEqual(
          livePreview
            ? [quote, comment]
            : Array.from(doc.matchAll(/war/gi), (match) => match.index),
        );

        const result = state.update({
          selection: EditorSelection.range(quote, quote + 3),
          userEvent: 'select.search',
        }).state;
        expect(result.selection.main.from).toBe(quote);
        expect(result.selection.main.to).toBe(quote + 3);
      }
    }
  });

  it('inserts an editable comment line strictly before the closing highlight marker', () => {
    const doc = [
      '<!-- ziegel:hl:hl-1 -->',
      '> Quoted text',
      '',
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)',
      '<!-- /ziegel:hl:hl-1 -->',
    ].join('\n');

    const state = createNoteState(doc, 0, true);
    const [block] = state.field(noteState).blocks;
    expect(block.annotation).toBe('');
    const existingBetween = state.sliceDoc(block.metaEnd, block.bodyEnd);
    const leadingNewlines = existingBetween.match(/^\n*/)?.[0].length ?? 0;
    const needed = '\n'.repeat(3 - leadingNewlines);
    const withLine = state.update({
      changes: { from: block.metaEnd, to: block.metaEnd, insert: needed },
      selection: { anchor: block.metaEnd + 2 },
      annotations: noteInternalEdit.of(true),
    }).state;
    const typed = withLine.update({
      changes: {
        from: withLine.selection.main.head,
        to: withLine.selection.main.head,
        insert: 'QA annotation',
      },
    }).state;
    const [updatedBlock] = highlightBlocks(typed.doc.toString());
    expect(updatedBlock.annotation).toBe('QA annotation');
  });
  it('protects highlight markers and quotes while allowing edits before, after, and in annotations', () => {
    const doc = [
      'Before',
      '',
      '<!-- ziegel:hl:hl-1 -->',
      '> Quoted text',
      '',
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)',
      '',
      'My note',
      '<!-- /ziegel:hl:hl-1 -->',
      '',
      'After',
    ].join('\n');

    const state = createNoteState(doc, 0, true);
    const [block] = state.field(noteState).blocks;

    // Blocked: typing inside quote
    const inQuote = doc.indexOf('Quoted') + 2;
    const blockedQuote = state.update({
      changes: { from: inQuote, to: inQuote, insert: 'X' },
    }).state;
    expect(blockedQuote.doc.toString()).toBe(doc);

    // Blocked: deleting page link
    const linkPos = doc.indexOf('[p. 12]');
    const blockedLink = state.update({
      changes: { from: linkPos, to: linkPos + 4, insert: '' },
    }).state;
    expect(blockedLink.doc.toString()).toBe(doc);

    // Blocked: forward-deleting the newline immediately before <!-- /ziegel:hl:hl-1 -->
    const blockedNewline = state.update({
      changes: { from: block.bodyEnd - 1, to: block.bodyEnd, insert: '' },
    }).state;
    expect(blockedNewline.doc.toString()).toBe(doc);

    // Allowed: editing the annotation
    const notePos = doc.indexOf('My note') + 7;
    const editedNote = state.update({
      changes: { from: notePos, to: notePos, insert: ' updated' },
    }).state;
    expect(editedNote.doc.toString()).toContain('My note updated');

    // Allowed: pressing Enter at metaEnd (to start a new comment)
    const enterAfterLink = state.update({
      changes: { from: block.metaEnd, to: block.metaEnd, insert: '\n' },
    }).state;
    expect(enterAfterLink.doc.toString()).not.toBe(doc);

    // Allowed: editing before and after the block
    const editedBefore = state.update({
      changes: { from: 6, to: 6, insert: '!' },
    }).state;
    expect(editedBefore.doc.toString().startsWith('Before!')).toBe(true);

    // Allowed: internal edit (e.g. Unlink)
    const unlinked = state.update({
      changes: { from: block.start, to: block.end, insert: '> Quoted text' },
      annotations: noteInternalEdit.of(true),
    }).state;
    expect(unlinked.doc.toString()).not.toContain('ziegel:hl:hl-1');
  });

  it('toggles bold/italic wrapping, inserts links, and indents/outdents list items', () => {
    const bolded = runCommand(
      'hello world',
      { anchor: 0, head: 5 },
      toggleWrap('**'),
    );
    expect(bolded.handled).toBe(true);
    expect(bolded.state.doc.toString()).toBe('**hello** world');
    expect(bolded.state.selection.main.from).toBe(2);
    expect(bolded.state.selection.main.to).toBe(7);

    const unbolded = runCommand(
      '**hello** world',
      { anchor: 2, head: 7 },
      toggleWrap('**'),
    );
    expect(unbolded.state.doc.toString()).toBe('hello world');

    const linked = runCommand(
      'click here',
      { anchor: 0, head: 10 },
      insertMarkdownLink,
    );
    expect(linked.state.doc.toString()).toBe('[click here](https://)');

    const indented = runCommand('- item', { anchor: 4 }, indentListItem);
    expect(indented.handled).toBe(true);
    expect(indented.state.doc.toString()).toBe('  - item');

    const outdented = runCommand('  - item', { anchor: 6 }, outdentListItem);
    expect(outdented.handled).toBe(true);
    expect(outdented.state.doc.toString()).toBe('- item');
  });

  it('navigates cleanly into, inside, and out of highlight blocks with arrow keys', () => {
    const annotatedDoc = [
      'Before line',
      '<!-- ziegel:hl:hl-1 -->',
      '> Quoted text',
      '',
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1) · 2 Methods',
      '',
      'First note line',
      'Second note line',
      '<!-- /ziegel:hl:hl-1 -->',
      'After line',
    ].join('\n');

    const runOnState = (
      state: EditorState,
      command: (view: EditorView) => boolean,
    ) => {
      let current = state;
      const fakeView = {
        get state() {
          return current;
        },
        dispatch(spec: Parameters<EditorState['update']>[0]) {
          current = current.update(spec).state;
        },
      } as unknown as EditorView;
      const handled = command(fakeView);
      return { handled, state: current };
    };

    // ArrowDown from line above annotated highlight jumps straight to first note line (skipping cap, quote, meta, separator)
    let state = createNoteState(annotatedDoc, 2, true);
    let step = runOnState(state, moveHighlightVertically(true));
    expect(step.handled).toBe(true);
    expect(step.state.doc.lineAt(step.state.selection.main.head).text).toBe(
      'First note line',
    );

    // ArrowDown inside multi-line annotation delegates to native CodeMirror line movement
    step = runOnState(step.state, moveHighlightVertically(true));
    expect(step.handled).toBe(false);

    // ArrowDown from last note line skips closing footer widget and lands on "After line"
    state = createNoteState(
      annotatedDoc,
      annotatedDoc.indexOf('Second note line') + 3,
      true,
    );
    step = runOnState(state, moveHighlightVertically(true));
    expect(step.handled).toBe(true);
    expect(step.state.doc.lineAt(step.state.selection.main.head).text).toBe(
      'After line',
    );

    // ArrowUp from "After line" skips closing footer and lands on "Second note line"
    step = runOnState(step.state, moveHighlightVertically(false));
    expect(step.handled).toBe(true);
    expect(step.state.doc.lineAt(step.state.selection.main.head).text).toBe(
      'Second note line',
    );

    // ArrowUp from "First note line" skips separator, meta, quote, and cap to "Before line"
    state = createNoteState(
      annotatedDoc,
      annotatedDoc.indexOf('First note line') + 2,
      true,
    );
    step = runOnState(state, moveHighlightVertically(false));
    expect(step.handled).toBe(true);
    expect(step.state.doc.lineAt(step.state.selection.main.head).text).toBe(
      'Before line',
    );

    // ArrowRight from end of "Before line" enters start of "First note line" in one keypress
    state = createNoteState(annotatedDoc, 'Before line'.length, true);
    step = runOnState(state, moveHighlightHorizontally(true));
    expect(step.handled).toBe(true);
    expect(step.state.selection.main.head).toBe(
      annotatedDoc.indexOf('First note line'),
    );

    // ArrowRight from end of "Second note line" exits to start of "After line" in one keypress
    state = createNoteState(
      annotatedDoc,
      annotatedDoc.indexOf('Second note line') + 'Second note line'.length,
      true,
    );
    step = runOnState(state, moveHighlightHorizontally(true));
    expect(step.handled).toBe(true);
    expect(step.state.selection.main.head).toBe(
      annotatedDoc.indexOf('After line'),
    );

    // ArrowLeft from start of "After line" enters end of "Second note line" in one keypress
    step = runOnState(step.state, moveHighlightHorizontally(false));
    expect(step.handled).toBe(true);
    expect(step.state.selection.main.head).toBe(
      annotatedDoc.indexOf('Second note line') + 'Second note line'.length,
    );

    // Structural blank separator line between meta and annotation is styled as hl-spacer in Live Preview
    const decos = collectDecorations(
      createNoteState(annotatedDoc, 0, true).field(noteState).decorations,
    );
    const sepLine = createNoteState(annotatedDoc, 0, true).doc.line(6);
    expect(
      decos.some(
        (d) =>
          d.kind === 'line' &&
          d.from === sepLine.from &&
          d.className?.includes('hl-spacer'),
      ),
    ).toBe(true);

    // Annotation-less highlight is skipped completely in a single ArrowDown or ArrowUp
    const plainDoc = [
      'Before line',
      '<!-- ziegel:hl:hl-1 -->',
      '> Quoted text',
      '',
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)',
      '<!-- /ziegel:hl:hl-1 -->',
      'After line',
    ].join('\n');

    state = createNoteState(plainDoc, 0, true);
    step = runOnState(state, moveHighlightVertically(true));
    expect(step.handled).toBe(true);
    expect(step.state.doc.lineAt(step.state.selection.main.head).text).toBe(
      'After line',
    );
    step = runOnState(step.state, moveHighlightVertically(false));
    expect(step.handled).toBe(true);
    expect(step.state.doc.lineAt(step.state.selection.main.head).text).toBe(
      'Before line',
    );
  });

  it('collapses empty comment lines on exit/Escape/Backspace and prevents marker corruption on boundary edits', () => {
    const emptyCommentDoc = [
      'Before',
      '<!-- ziegel:hl:hl-1 -->',
      '> Quoted text',
      '',
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)',
      '',
      '',
      '<!-- /ziegel:hl:hl-1 -->',
      'After',
    ].join('\n');

    const runOnState = (
      state: EditorState,
      command: (view: EditorView) => boolean,
    ) => {
      let current = state;
      const fakeView = {
        get state() {
          return current;
        },
        dispatch(spec: Parameters<EditorState['update']>[0]) {
          current = current.update(spec).state;
        },
      } as unknown as EditorView;
      const handled = command(fakeView);
      return { handled, state: current };
    };

    // Cursor on the empty comment line (line 7)
    const emptyLinePos = createNoteState(emptyCommentDoc, 0, true).doc.line(
      7,
    ).from;

    // Backspace collapses empty comment lines and moves cursor to "After"
    const afterBackspace = runOnState(
      createNoteState(emptyCommentDoc, emptyLinePos, true),
      backspaceInHighlight,
    );
    expect(afterBackspace.handled).toBe(true);
    expect(afterBackspace.state.doc.toString()).toContain(
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)\n<!-- /ziegel:hl:hl-1 -->',
    );
    expect(
      afterBackspace.state.doc.lineAt(afterBackspace.state.selection.main.head)
        .text,
    ).toBe('After');

    // Escape also collapses empty comment lines cleanly
    const afterEscape = runOnState(
      createNoteState(emptyCommentDoc, emptyLinePos, true),
      escapeHighlightBlock,
    );
    expect(afterEscape.handled).toBe(true);
    expect(afterEscape.state.doc.toString()).toContain(
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)\n<!-- /ziegel:hl:hl-1 -->',
    );

    // Backspace right after <!-- /ziegel:hl:hl-1 --> cannot merge "After" onto the closing marker
    const afterPos = emptyCommentDoc.indexOf('After');
    const stateAtAfter = createNoteState(emptyCommentDoc, afterPos, true);
    expect(runOnState(stateAtAfter, backspaceInHighlight).handled).toBe(true);
    const blockedMergeAfter = stateAtAfter.update({
      changes: { from: afterPos - 1, to: afterPos, insert: '' },
    }).state;
    expect(blockedMergeAfter.doc.toString()).toBe(emptyCommentDoc);

    // Forward Delete at end of "Before" cannot merge "Before" onto <!-- ziegel:hl:hl-1 -->
    const beforeEnd = 'Before'.length;
    const stateAtBefore = createNoteState(emptyCommentDoc, beforeEnd, true);
    expect(runOnState(stateAtBefore, deleteInHighlight).handled).toBe(true);
    const blockedMergeBefore = stateAtBefore.update({
      changes: { from: beforeEnd, to: beforeEnd + 1, insert: '' },
    }).state;
    expect(blockedMergeBefore.doc.toString()).toBe(emptyCommentDoc);

    // Highlight at EOF: Mod-Enter creates a line below and exits cleanly; highlight at start: Enter opens a line above
    const soleBlockDoc = [
      '<!-- ziegel:hl:hl-1 -->',
      '> Quoted text',
      '',
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)',
      '',
      'A note',
      '<!-- /ziegel:hl:hl-1 -->',
    ].join('\n');

    const enteredAbove = runOnState(
      createNoteState(soleBlockDoc, 0, true),
      enterInHighlight,
    );
    expect(enteredAbove.handled).toBe(true);
    expect(
      enteredAbove.state.doc.toString().startsWith('\n<!-- ziegel:hl:'),
    ).toBe(true);
    expect(enteredAbove.state.selection.main.head).toBe(0);

    const exitedBelow = runOnState(
      createNoteState(soleBlockDoc, soleBlockDoc.indexOf('A note'), true),
      exitHighlightBlock,
    );
    expect(exitedBelow.handled).toBe(true);
    expect(
      exitedBelow.state.doc.toString().endsWith('<!-- /ziegel:hl:hl-1 -->\n\n'),
    ).toBe(true);
    expect(exitedBelow.state.selection.main.head).toBe(
      exitedBelow.state.doc.length,
    );

    // Keyboard select filter keeps collapsed keyboard moves out of protected regions in Live Preview,
    // while allowing Source mode and non-empty Shift-selections
    const guarded = createNoteState(soleBlockDoc, 0, true).update({
      selection: EditorSelection.cursor(soleBlockDoc.indexOf('Quoted')),
      userEvent: 'select',
    }).state;
    expect(guarded.doc.lineAt(guarded.selection.main.head).text).toBe('A note');

    const sourceMode = createNoteState(soleBlockDoc, 0, false).update({
      selection: EditorSelection.cursor(soleBlockDoc.indexOf('Quoted')),
      userEvent: 'select',
    }).state;
    expect(sourceMode.selection.main.head).toBe(soleBlockDoc.indexOf('Quoted'));
  });

  it('delegates ArrowUp inside multi-line annotations and avoids vertical margins on CM6 block widgets', async () => {
    const annotatedDoc = [
      'Before line',
      '<!-- ziegel:hl:hl-1 -->',
      '> Quoted text',
      '',
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)',
      '',
      'First note line',
      'Second note line',
      '<!-- /ziegel:hl:hl-1 -->',
      'After line',
    ].join('\n');

    let current = createNoteState(
      annotatedDoc,
      annotatedDoc.indexOf('Second note line') + 3,
      true,
    );
    const fakeView = {
      get state() {
        return current;
      },
      dispatch(spec: Parameters<EditorState['update']>[0]) {
        current = current.update(spec).state;
      },
    } as unknown as EditorView;

    // ArrowUp on line 2 of an annotation must delegate to native movement (moving to line 1), not jump out the top
    expect(moveHighlightVertically(false)(fakeView)).toBe(false);

    // Ensure CM6 block widgets never declare vertical margins (which desync CM6 HeightMap from DOM coordinates
    // and break lower-half click hit-testing, ArrowUp, and Cmd+Left/Right line-boundary navigation)
    const fs = await import('node:fs');
    const path = await import('node:path');
    const editorCss = fs.readFileSync(
      path.resolve(
        import.meta.dirname,
        '../src/renderer/src/components/notes/NoteEditor.svelte',
      ),
      'utf8',
    );
    for (const selector of [
      '.hl-cap-wrap',
      '.hl-foot-wrap',
      '.hl-cap',
      '.hl-foot',
      '.note-table-widget',
    ]) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const blockRegex = new RegExp(
        `\\.note-editor\\s+:global\\(${escaped}\\)\\s*\\{([^}]*)\\}`,
        'g',
      );
      const matches = [...editorCss.matchAll(blockRegex)];
      expect(matches.length).toBeGreaterThan(0);
      for (const match of matches) {
        for (const decl of match[1].split(';')) {
          const [rawProp, rawVal] = decl.split(':');
          const prop = rawProp?.trim();
          const val = rawVal?.trim();
          if (!prop || !val) continue;
          if (prop === 'margin-top' || prop === 'margin-bottom') {
            expect(val).toBe('0');
          }
          if (prop === 'margin') {
            expect(val).toBe('0');
          }
        }
      }
    }
  });

  it('canonicalizes highlight comments for disk writes while preserving active editor drafts', () => {
    const withTrailingSpace = [
      '<!-- ziegel:hl:hl-1 -->',
      '> Quoted text',
      '',
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)',
      '',
      'Hello   ',
      '<!-- /ziegel:hl:hl-1 -->',
    ].join('\n');

    const canonical = canonicalizeHighlightComments(withTrailingSpace);
    expect(canonical).toContain('\n\nHello\n<!-- /ziegel:hl:hl-1 -->');

    // Empty open comment padding is stripped before persisting
    const withOpenEmpty = [
      '<!-- ziegel:hl:hl-1 -->',
      '> Quoted text',
      '',
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)',
      '',
      '',
      '<!-- /ziegel:hl:hl-1 -->',
    ].join('\n');
    expect(canonicalizeHighlightComments(withOpenEmpty)).toBe(
      [
        '<!-- ziegel:hl:hl-1 -->',
        '> Quoted text',
        '',
        '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)',
        '<!-- /ziegel:hl:hl-1 -->',
      ].join('\n'),
    );

    // Preserves trailing whitespace on active highlight when canonical round-trip returns
    expect(preserveActiveHighlight(withTrailingSpace, 'hl-1', canonical)).toBe(
      withTrailingSpace,
    );

    // Preserves open empty comment line while user is editing it
    const collapsed = canonicalizeHighlightComments(withOpenEmpty);
    expect(preserveActiveHighlight(withOpenEmpty, 'hl-1', collapsed)).toBe(
      withOpenEmpty,
    );

    // Accepts genuine remote annotation changes on the active highlight
    const remoteChanged = canonical.replace('Hello', 'Updated in PDF');
    expect(
      preserveActiveHighlight(withTrailingSpace, 'hl-1', remoteChanged),
    ).toBe(remoteChanged);

    // Preserves active draft while still applying external edits outside the active block
    const externalProse = `${canonical}\n\nExternal paragraph`;
    expect(
      preserveActiveHighlight(withTrailingSpace, 'hl-1', externalProse),
    ).toBe(`${withTrailingSpace}\n\nExternal paragraph`);
  });

  it('renders active color swatches, destructive actions, and single inline orphan labels with actions', () => {
    const activeMenu = highlightActions('hl-1', 'amber');
    expect(activeMenu).toContain(
      'data-action="amber" data-block="hl-1" aria-label="Change to amber" aria-pressed="true" data-active',
    );
    expect(activeMenu).toContain(
      'class="note-block-action-destructive" data-action="delete"',
    );

    const orphanMenu = highlightActions('hl-missing');
    expect(orphanMenu).not.toContain('Change color');
    expect(orphanMenu).toContain(
      'data-action="unlink" data-block="hl-missing"',
    );
    expect(orphanMenu).toContain(
      'class="note-block-action-destructive" data-action="remove" data-block="hl-missing"',
    );

    const orphanDoc = [
      '<!-- ziegel:hl:hl-missing -->',
      '> Removed quote',
      '',
      '[p. 14](ziegel://source/src-1?page=14&hl=hl-missing) · 2.3 Discussion',
      '',
      'Still editable comment',
      '<!-- /ziegel:hl:hl-missing -->',
    ].join('\n');

    const html = renderNote(orphanDoc, sampleSources, 'src-1');
    expect(html.match(/Highlight removed/g)).toHaveLength(1);
    expect(html).toContain(
      '<span class="note-orphan-label">Highlight removed</span> · 2.3 Discussion',
    );
    expect(html).toContain('data-action="remove" data-block="hl-missing"');
    expect(html).toContain('data-action="unlink" data-block="hl-missing"');
  });

  it('opens highlight comments ephemerally, collapses other empty comments, and inserts lines between adjacent highlights', () => {
    const adjacentDoc = [
      '<!-- ziegel:hl:hl-1 -->',
      '> First quote',
      '',
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)',
      '<!-- /ziegel:hl:hl-1 -->',
      '<!-- ziegel:hl:hl-2 -->',
      '> Second quote',
      '',
      '[p. 14](ziegel://source/src-1?page=14&hl=hl-2)',
      '<!-- /ziegel:hl:hl-2 -->',
    ].join('\n');

    let state = createNoteState(adjacentDoc, 0, true);
    let lastEphemeral = false;
    const view = {
      get state() {
        return state;
      },
      dispatch(spec: Parameters<EditorState['update']>[0]) {
        const tr = state.update(spec);
        lastEphemeral = Boolean(tr.annotation(noteEphemeralEdit));
        state = tr.state;
      },
      focus() {},
    } as unknown as EditorView;

    // Opening hl-1 comment is ephemeral and marks hl-1 as active comment block
    openHighlightComment(view, 'hl-1');
    expect(lastEphemeral).toBe(true);
    expect(activeHighlightCommentBlockId(state)).toBe('hl-1');

    // Opening hl-2 comment atomically collapses hl-1's empty open comment ephemerally
    openHighlightComment(view, 'hl-2');
    expect(lastEphemeral).toBe(true);
    expect(activeHighlightCommentBlockId(state)).toBe('hl-2');
    expect(state.doc.toString()).toContain(
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)\n<!-- /ziegel:hl:hl-1 -->',
    );

    // Clicking gap before hl-2 (or after hl-1) inserts an editable blank line between the adjacent blocks
    focusBeforeHighlight(view, 'hl-2');
    const afterBefore = state.doc.toString();
    expect(afterBefore).toContain(
      '<!-- /ziegel:hl:hl-1 -->\n\n<!-- ziegel:hl:hl-2 -->',
    );
    expect(state.doc.lineAt(state.selection.main.head).text).toBe('');

    // focusAfterHighlight on a fresh adjacent doc also inserts a line between blocks
    state = createNoteState(adjacentDoc, 0, true);
    focusAfterHighlight(view, 'hl-1');
    expect(state.doc.toString()).toContain(
      '<!-- /ziegel:hl:hl-1 -->\n\n<!-- ziegel:hl:hl-2 -->',
    );
    expect(state.doc.lineAt(state.selection.main.head).text).toBe('');
  });

  it('protects structural separators, blocks pasted highlight markers, clamps Shift-selections, and supports comment-scoped Mod-a and word deletes', () => {
    const doc = [
      'Before',
      '<!-- ziegel:hl:hl-1 -->',
      '> Quoted text',
      '',
      '[p. 12](ziegel://source/src-1?page=12&hl=hl-1)',
      '',
      '  First line',
      'Second line  ',
      '<!-- /ziegel:hl:hl-1 -->',
      'After',
    ].join('\n');

    const runOnState = (
      initial: EditorState,
      command: (view: EditorView) => boolean,
    ) => {
      let current = initial;
      const fakeView = {
        get state() {
          return current;
        },
        dispatch(spec: Parameters<EditorState['update']>[0]) {
          current = current.update(spec).state;
        },
        focus() {},
      } as unknown as EditorView;
      const handled = command(fakeView);
      return { handled, state: current };
    };

    const firstStart = doc.indexOf('  First line');
    const secondEnd = doc.indexOf('Second line  ') + 'Second line  '.length;
    const sepLineStart = doc.indexOf('[p. 12]');

    // Blocked: deleting across structural separator (e.g. Alt+ArrowUp / Ctrl+Backspace / range delete)
    const state = createNoteState(doc, firstStart, true);
    const blockedSeparatorDelete = state.update({
      changes: { from: firstStart - 1, to: firstStart, insert: '' },
    }).state;
    expect(blockedSeparatorDelete.doc.toString()).toBe(doc);

    // Blocked: pasting highlight marker inside comment
    const blockedPaste = state.update({
      changes: {
        from: firstStart,
        to: firstStart,
        insert: 'bad <!-- /ziegel:hl:hl-1 --> paste',
      },
    }).state;
    expect(blockedPaste.doc.toString()).toBe(doc);

    // deleteWordBackwardInHighlight trims leading whitespace to active.from without crossing into separator
    const wordBack = runOnState(
      createNoteState(doc, firstStart + 2, true),
      deleteWordBackwardInHighlight,
    );
    expect(wordBack.handled).toBe(true);
    expect(wordBack.state.doc.toString()).toContain('\n\nFirst line\n');
    expect(wordBack.state.selection.main.head).toBe(firstStart);

    // deleteWordForwardInHighlight trims trailing whitespace to active.to without crossing into closing marker
    const wordFwd = runOnState(
      createNoteState(doc, secondEnd - 2, true),
      deleteWordForwardInHighlight,
    );
    expect(wordFwd.handled).toBe(true);
    expect(wordFwd.state.doc.toString()).toContain(
      '\nSecond line\n<!-- /ziegel:hl:hl-1 -->',
    );

    // Keyboard Shift-selection starting inside comment clamps strictly to [active.from, active.to]
    const shiftUp = createNoteState(doc, firstStart + 5, true).update({
      selection: EditorSelection.range(firstStart + 5, sepLineStart),
      userEvent: 'select',
    }).state;
    expect(shiftUp.selection.main.anchor).toBe(firstStart + 5);
    expect(shiftUp.selection.main.head).toBe(firstStart);

    // Mouse drag selection on quote text remains allowed
    const quoteStart = doc.indexOf('Quoted');
    const mouseDrag = createNoteState(doc, 0, true).update({
      selection: EditorSelection.range(quoteStart, quoteStart + 6),
      userEvent: 'select.pointer',
    }).state;
    expect(mouseDrag.selection.main.from).toBe(quoteStart);
    expect(mouseDrag.selection.main.to).toBe(quoteStart + 6);

    // selectAllInHighlight selects active comment first, then returns false on second press
    const firstSelectAll = runOnState(
      createNoteState(doc, firstStart + 3, true),
      selectAllInHighlight,
    );
    expect(firstSelectAll.handled).toBe(true);
    expect(
      firstSelectAll.state.sliceDoc(
        firstSelectAll.state.selection.main.from,
        firstSelectAll.state.selection.main.to,
      ),
    ).toBe('  First line\nSecond line  ');
    const secondSelectAll = runOnState(
      firstSelectAll.state,
      selectAllInHighlight,
    );
    expect(secondSelectAll.handled).toBe(false);

    // clampSelectionOutOfProtected rescues a cursor trapped on a closing marker
    const closingPos = doc.indexOf('<!-- /ziegel:hl:hl-1 -->');
    const trapped = createNoteState(doc, closingPos, true);
    const rescued = clampSelectionOutOfProtected(trapped);
    expect(rescued).toBe(doc.indexOf('After'));
  });

  it('renders data-source on preview @citekey buttons for click and modifier-click routing', () => {
    const html = renderNote(
      'See @smith2021 and [p. 12](ziegel://source/src-1?page=12&hl=hl-1).',
      sampleSources,
      'src-1',
    );
    expect(html).toContain(
      'class="note-citation" data-source="src-1" aria-label="Citation: smith2021"',
    );
    expect(html).toContain(
      'data-ziegel="ziegel://source/src-1?page=12&amp;hl=hl-1"',
    );
  });
});

describe('note links', () => {
  const target = {
    path: 'notes/fieldwork.md',
    name: 'fieldwork',
    title: 'Fieldwork [draft] | 2026',
    collectionIds: [],
    updatedAt: '2026-01-01T00:00:00Z',
  };

  it('binds a typed link to its target and preserves the caret and live rendering', () => {
    const note = { ...target, title: 'Fieldwork' };
    const initial = 'See [[Fieldwork]';
    let state = createNoteState(initial, initial.length);
    state = state.update({
      effects: configureNote.of({
        ...state.field(noteState).context,
        noteLinks: createNoteLinkIndex([note]),
      }),
    }).state;
    state = state.update({
      changes: { from: initial.length, insert: ']' },
      selection: { anchor: initial.length + 1 },
      userEvent: 'input.type',
    }).state;
    expect(state.doc.toString()).toBe(`See ${formatNoteLink(note)}`);
    expect(state.selection.main.head).toBe(state.doc.length);
    state = state.update({ selection: { anchor: 0 } }).state;
    expect(
      collectDecorations(state.field(noteState).decorations),
    ).toContainEqual(
      expect.objectContaining({
        kind: 'replace',
        widgetName: 'NoteLinkWidget',
      }),
    );
  });

  it('preserves the hidden link identity when replacing the entire note body', () => {
    const original = withNoteIdentity('# Original', target.path);
    const state = createNoteState(original);
    const text = '# Replacement';
    const next = state.update({
      changes: { from: 0, to: original.length, insert: text },
      selection: { anchor: text.length },
      userEvent: 'input.paste',
    }).state;
    expect(next.doc.toString()).toBe(withNoteIdentity(text, target.path));
    expect(next.selection.main.head).toBe(next.doc.length);
    const inserted = state.update({
      changes: { from: 0, insert: 'Intro\n\n' },
      userEvent: 'input.type',
    }).state;
    expect(inserted.doc.toString()).toBe(
      withNoteIdentity('Intro\n\n# Original', target.path),
    );
  });

  it('renders stable links in tables and indexes only Markdown links outside literal content', () => {
    const renamed = {
      ...target,
      path: 'notes/renamed.md',
      title: 'Fieldwork & results',
      linkId: target.path,
    };
    const text = [
      `See ${formatNoteLink(target)} for the observations.`,
      '',
      '| Topic |',
      '| --- |',
      `| ${formatNoteLink(target)} |`,
      '',
      '`[[Fieldwork & results]]`',
      '<!-- [[Fieldwork & results]] -->',
      '',
      '```md',
      '[[Fieldwork & results]]',
      '```',
      '',
      '\\[[Fieldwork & results]] then [[Unknown]]',
    ].join('\n');
    const referring = {
      ...target,
      path: 'notes/methods.md',
      title: 'Methods',
      ...noteLinkSummary(text),
    };
    const index = createNoteLinkIndex([referring, renamed]);
    expect(referring.links).toHaveLength(3);
    expect(index.backlinks.get(renamed.path)).toEqual([
      {
        note: referring,
        excerpt: 'See Fieldwork [draft] | 2026 for the observations.',
      },
    ]);
    const html = renderNote(
      withNoteIdentity(text, referring.path),
      [],
      undefined,
      index,
    );
    expect(html.match(/data-note-path="notes\/renamed\.md"/g)).toHaveLength(2);
    expect(html).toContain('Fieldwork &amp; results</button>');
    expect(html).toContain('[[Unknown]]');
    expect(html).not.toContain('ziegel:note-id');
    expect(
      createNoteLinkIndex([
        renamed,
        { ...target, title: renamed.title },
      ]).resolve({
        title: renamed.title,
      }),
    ).toBeNull();
  });
});

describe('note math', () => {
  it('renders inline and display math while keeping code, currency and escapes literal', () => {
    const doc = [
      'The mean is $\\bar{x}$. It costs $5 and $10.',
      '',
      '$$',
      '\\bar{x} = \\frac{1}{n} \\sum_{i=1}^n x_i',
      '$$',
      '',
      'Literal \\$z$, inline code `$q$`, and unfinished $x.',
      '',
      '```',
      '$$',
      'y^2',
      '$$',
      '```',
    ].join('\n');
    const html = renderNote(doc, []);
    expect(html.match(/class="katex"/g)).toHaveLength(2);
    expect(html).toContain('class="katex-display"');
    expect(html).toContain('<math');
    expect(html).toContain('$5 and $10');
    expect(html).toContain('Literal $z$');
    expect(html).toContain('<code>$q$</code>');
    expect(html).toContain('unfinished $x.');
    expect(html).toContain('<code>$$\ny^2\n$$');
  });

  it('reveals the original equation when selected and in Source mode', () => {
    const doc = 'Start\n\nMean $x_i$\n\n> $$\n> y^2\n> $$\n\nEnd';
    const widgets = (state: EditorState) =>
      collectDecorations(state.field(noteState).decorations)
        .filter(({ widgetName }) => widgetName === 'MathWidget')
        .map(({ block }) => Boolean(block));
    const state = createNoteState(doc);
    expect(widgets(state)).toEqual([false, true]);
    expect(
      widgets(
        state.update({ selection: { anchor: doc.indexOf('x_i') } }).state,
      ),
    ).toEqual([true]);
    expect(
      widgets(
        state.update({ selection: { anchor: doc.indexOf('y^2') } }).state,
      ),
    ).toEqual([false]);
    expect(widgets(createNoteState(doc, 0, false))).toEqual([]);
  });

  it('preserves invalid math and ignores note links inside equations', () => {
    const doc = 'Math $\\text{[[Other]]}$ and invalid $\\frac{$.\n\n$$\nx';
    expect(noteLinkSummary(doc).links).toEqual([]);
    const html = renderNote(doc, []);
    expect(html).toContain('$\\frac{$');
    expect(html).toContain('$$\nx');
    expect(html.match(/class="katex"/g)).toHaveLength(1);
  });
});
