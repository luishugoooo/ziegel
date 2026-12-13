import { describe, expect, it, spyOn } from 'bun:test';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import {
  getSearchQuery,
  SearchQuery,
  search,
  setSearchQuery,
} from '@codemirror/search';
import { EditorSelection, EditorState, StateEffect } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  type EditorView,
} from '@codemirror/view';
import {
  expandHighlightEmbedsForExport,
  formatHighlightEmbed,
  type SourceItem,
} from '@ziegel/shared';
import {
  annotationParts,
  annotationText,
} from '../src/renderer/src/components/notes/comment-references';
import {
  emptyBlock,
  highlightInsertion,
  transferredMarkdown,
} from '../src/renderer/src/components/notes/highlight-transfer';
import { commentSuggestions } from '../src/renderer/src/components/notes/note-comment-completion';
import {
  configureNote,
  noteContext,
} from '../src/renderer/src/components/notes/note-context';
import {
  continueArrowList,
  indentListItem,
  insertMarkdownLink,
  noteFormattingKeymap,
  outdentListItem,
  toggleWrap,
} from '../src/renderer/src/components/notes/note-formatting';
import {
  copyHighlightEmbeds,
  createHighlightCommentSession,
  highlightIndex,
} from '../src/renderer/src/components/notes/note-highlights';
import {
  decorateVisible,
  noteBlocks,
  noteLivePreview,
} from '../src/renderer/src/components/notes/note-live-preview';
import {
  parseMarkdownTable,
  renderInlineNote,
  replaceMarkdownArrows,
  sourcePageLabel,
} from '../src/renderer/src/components/notes/note-markdown';
import { renderNoteMath } from '../src/renderer/src/components/notes/note-math';
import {
  documentSave,
  mergeDocumentText,
} from '../src/renderer/src/lib/document-save';
import {
  annotationBacklinks,
  createNoteLinkIndex,
  formatNoteLink,
  highlightUses,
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
    year: '2021',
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

it('names only secondary attachments in page and highlight references', () => {
  const item = sampleSources[0];
  if (!item) throw new Error('Missing fixture source');
  const highlight = item.highlights[0];
  if (!highlight) throw new Error('Missing fixture highlight');
  const primary = {
    kind: 'pdf' as const,
    sha256: highlight.attachmentSha256,
    path: 'sources/main.pdf',
    name: 'Paper.pdf',
  };
  const extra = {
    kind: 'pdf' as const,
    sha256: 'b'.repeat(64),
    path: 'sources/appendix.pdf',
  };
  const source = {
    ...item,
    attachment: primary,
    additionalAttachments: [extra],
  };
  const labels = new Map([[primary.sha256, ['ii']]]);
  expect(sourcePageLabel(1, labels, source, highlight)).toBe(
    'Smith 2021, p. ii',
  );
  expect(
    sourcePageLabel(undefined, labels, source, undefined, primary.sha256),
  ).toBe('Smith 2021');
  expect(sourcePageLabel(3, labels, source, undefined, extra.sha256)).toBe(
    'Smith 2021, appendix.pdf, PDF page 3',
  );
  const switched = {
    ...item,
    attachment: extra,
    additionalAttachments: [primary],
  };
  expect(sourcePageLabel(1, labels, switched, highlight)).toBe(
    'Smith 2021, Paper.pdf, p. ii',
  );
});

function createNoteState(doc: string, cursor = 0, livePreview = true) {
  let state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(cursor),
    extensions: [noteMarkdown, noteLivePreview],
  });
  // There is no EditorView to finish an interrupted background parse here.
  if (!ensureSyntaxTree(state, state.doc.length, 1000))
    throw new Error('Could not parse the note fixture');
  state = state.update({
    effects: configureNote.of({
      sources: sampleSources,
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
    style?: string;
    widgetName?: string;
    widgetGlyph?: string;
    widgetRole?: string;
    block?: boolean;
  }[] = [];
  const cursor = set.iter();
  while (cursor.value) {
    const spec = cursor.value.spec as {
      class?: string;
      attributes?: { class?: string; style?: string };
      widget?: {
        constructor?: { name?: string };
        glyph?: string;
        role?: string;
      };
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
      style: spec.attributes?.style,
      widgetName: spec.widget?.constructor?.name,
      widgetGlyph: spec.widget?.glyph,
      widgetRole: spec.widget?.role,
      block: spec.block,
    });
    cursor.next();
  }
  return items;
}

function testDecorations(state: EditorState) {
  const block = state.field(noteBlocks).decorations;
  const inline = decorateVisible(state, [
    { from: 0, to: state.doc.length },
  ]).decorations;
  const ranges = [];
  for (const decorations of [block, inline]) {
    const cursor = decorations.iter();
    while (cursor.value) {
      ranges.push(cursor.value.range(cursor.from, cursor.to));
      cursor.next();
    }
  }
  return Decoration.set(ranges, true);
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
    extensions: [noteMarkdown, noteLivePreview],
  });
  syntaxTree(state);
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
});

describe('documentSave concurrency', () => {
  it('preserves an external embed between disjoint edits in a local draft', () => {
    const base = '📓 Intro.\n\nMiddle paragraph.\n\nEnd.\n';
    const draft = '📓 Revised intro.\n\nMiddle paragraph.\n\nNew ending.\n';
    const incoming = base.replace(
      'Middle paragraph.',
      'Middle paragraph.\n\n![[hl:one]]',
    );
    expect(mergeDocumentText(base, draft, incoming)).toBe(
      draft.replace('Middle paragraph.', 'Middle paragraph.\n\n![[hl:one]]'),
    );
  });

  it('marks merged writes as saved when no newer external update arrives during write', async () => {
    const statuses: string[] = [];
    const writes: string[] = [];
    const controller = documentSave(
      async (draft, previous) => {
        const latest = 'external\n\nbase';
        const next = mergeDocumentText(previous, draft, latest);
        if (latest !== previous) controller.accept(latest, mergeDocumentText);
        if (next !== latest) {
          controller.markWriting(next);
          writes.push(next);
        }
        return next;
      },
      (status) => statuses.push(status),
      () => {},
    );

    controller.accept('base', mergeDocumentText);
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
    const awayDecos = collectDecorations(testDecorations(awayState));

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
    const headingDecos = collectDecorations(testDecorations(onHeading));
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
    const boldDecos = collectDecorations(testDecorations(onBold));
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

    // Move cursor onto the table -> TableWidget stays mounted for visual editing in Live Preview
    const tablePos = doc.indexOf('| A | B |') + 2;
    const onTable = awayState.update({
      selection: EditorSelection.cursor(tablePos),
    }).state;
    const tableDecos = collectDecorations(testDecorations(onTable));
    expect(
      tableDecos.some((d) => d.widgetName === 'TableWidget' && d.block),
    ).toBe(true);
  });

  it('shows raw syntax in Source mode (livePreview: false)', () => {
    const doc =
      '# Heading\n\n**bold** and [link](https://example.com)\n\n| A | B |\n| - | - |\n| 1 | 2 |';
    const sourceState = createNoteState(doc, doc.length, false);
    const decos = collectDecorations(testDecorations(sourceState));
    expect(decos.filter((d) => d.kind === 'replace')).toHaveLength(0);
    expect(
      decos.some(
        (d) => d.kind === 'mark' && d.className === 'note-heading-mark',
      ),
    ).toBe(true);
    expect(
      decos.some((d) => d.kind === 'mark' && d.className === 'note-strong'),
    ).toBe(true);
    expect(
      decos.some(
        (d) => d.kind === 'line' && d.className?.includes('note-table-source'),
      ),
    ).toBe(true);
  });

  it('bolds from an unclosed marker and reveals it while editing', () => {
    const doc = 'Intro\n**A line with *italic* text\nPlain **another line\nEnd';
    const state = createNoteState(doc);
    const first = state.doc.line(2);
    const second = state.doc.line(3);
    const decos = collectDecorations(testDecorations(state));
    expect(decos.filter((d) => d.className === 'note-strong')).toEqual([
      expect.objectContaining({ from: first.from + 2, to: first.to }),
      expect.objectContaining({
        from: second.from + 'Plain **'.length,
        to: second.to,
      }),
    ]);
    expect(decos).toContainEqual(
      expect.objectContaining({ kind: 'mark', className: 'note-em' }),
    );

    for (const [editorState, kind] of [
      [state, 'replace'],
      [state.update({ selection: { anchor: first.to } }).state, 'mark'],
      [createNoteState(doc, 0, false), 'mark'],
    ] as const) {
      expect(collectDecorations(testDecorations(editorState))).toContainEqual(
        expect.objectContaining({ kind, from: first.from, to: first.from + 2 }),
      );
      expect(editorState.doc.toString()).toBe(doc);
    }
  });

  it.each([
    ['**', 'note-strong'],
    ['*', 'note-em'],
    ['_', 'note-em'],
    ['__', 'note-strong'],
    ['***', 'note-strong note-em'],
    ['___', 'note-strong note-em'],
    ['~~', 'note-strike'],
    ['==', 'note-highlight'],
    ['`', 'note-inline-code'],
    ['``', 'note-inline-code'],
  ])(
    'formats to the end of the line after %s directly before text',
    (marker, className) => {
      const text = 'Formatted line';
      const prefix = marker === '**' ? 'Prefix' : 'Prefix ';
      const doc = `Intro\n${prefix}${marker}${text}\nPlain text`;
      const state = createNoteState(doc);
      const { from: lineStart, to } = state.doc.line(2);
      const from = lineStart + prefix.length;
      const markerEnd = from + marker.length;
      const marks = collectDecorations(testDecorations(state));
      expect(marks).toContainEqual(
        expect.objectContaining({
          kind: 'mark',
          className,
          from: markerEnd,
          to,
        }),
      );
      expect(marks).toContainEqual(
        expect.objectContaining({ kind: 'replace', from, to: markerEnd }),
      );

      const closing = `${marker} and plain`;
      const paired = state.update({
        changes: { from: to, insert: closing },
      }).state;
      const pairedMarks = collectDecorations(testDecorations(paired));
      for (const style of className.split(' ')) {
        expect(pairedMarks).toContainEqual(
          expect.objectContaining({ kind: 'mark', className: style }),
        );
      }
      expect(pairedMarks.every((mark) => mark.to <= to + marker.length)).toBe(
        true,
      );

      const spaced = state.update({
        changes: { from: markerEnd, insert: ' ' },
      }).state;
      expect(collectDecorations(testDecorations(spaced))).toEqual([]);
    },
  );

  it('finds shorthand after paired text and skips markers in literal spans', () => {
    const doc = [
      'A **paired** span, `**code`, $x**y$, and [link](https://example.com/x**y).',
      'Then **bold and _also italic',
      'Plain',
    ].join('\n');
    const decos = collectDecorations(testDecorations(createNoteState(doc)));
    expect(
      decos
        .filter(
          (d) => d.className === 'note-strong' || d.className === 'note-em',
        )
        .map(({ from, to }) => doc.slice(from, to)),
    ).toEqual(['paired', 'bold and _also italic', 'also italic']);
  });

  it('keeps the contents of shorthand code literal', () => {
    const code = '*literal* [[Missing]] @smith2021 -> $x$';
    const prefix = 'Run ';
    const line = `${prefix}\`${code}`;
    const state = createNoteState(`${line}\nPlain`, line.length + 1);
    const decos = collectDecorations(testDecorations(state));
    expect(decos).toEqual([
      expect.objectContaining({
        kind: 'replace',
        from: prefix.length,
        to: prefix.length + 1,
      }),
      expect.objectContaining({
        kind: 'mark',
        className: 'note-inline-code',
        from: prefix.length + 1,
        to: line.length,
      }),
    ]);
  });

  it('keeps a lone closing star from extending formatting onto the next line', () => {
    const doc = 'Text **Shorthand\nPlain*';
    const state = createNoteState(doc, doc.length);
    const decos = collectDecorations(testDecorations(state));
    expect(
      decos
        .filter(
          (d) => d.className === 'note-strong' || d.className === 'note-em',
        )
        .map(({ from, to }) => doc.slice(from, to)),
    ).toEqual(['Shorthand']);
    const secondLine = state.doc.line(2);
    const visible = decorateVisible(state, [secondLine]).decorations;
    expect(visible.size).toBe(0);
  });

  it('preserves paired emphasis, literal markers, and thematic breaks', () => {
    const doc = [
      '**Paired** and plain',
      '',
      '**Multiline',
      'bold** and plain',
      '',
      'Midline ** literal',
      '\\**Escaped',
      '**',
      '',
      '```md',
      '**Code',
      '```',
      '',
      '** **',
      '',
      '___',
      '',
      '* Bullet',
      '',
      '==> Arrow',
      '',
      'a==b and c==d with snake_case',
      '',
      '# Heading with a literal ` backtick',
    ].join('\n');
    const decos = collectDecorations(testDecorations(createNoteState(doc)));
    expect(
      decos
        .filter((d) => d.className === 'note-strong')
        .map(({ from, to }) => doc.slice(from, to)),
    ).toEqual(['Paired', 'Multiline\nbold']);
    expect(decos.some((d) => d.widgetName === 'HorizontalRuleWidget')).toBe(
      true,
    );
    expect(decos.some((d) => d.widgetName === 'BulletWidget')).toBe(true);
    expect(decos.some((d) => d.widgetGlyph === '⟹')).toBe(true);
    expect(decos.some((d) => d.className === 'note-highlight')).toBe(false);
    expect(decos.some((d) => d.className === 'note-inline-code')).toBe(false);
  });

  it('decorates inline syntax only for visible lines and keeps embeds atomic in live preview', () => {
    const embed = formatHighlightEmbed('hl-1');
    const doc = [
      embed,
      '',
      '**offscreen**',
      '',
      '~~~md',
      embed,
      '~~~',
      '',
      '**visible**',
      '',
    ].join('\n');
    const state = createNoteState(doc, doc.length);
    const blocks = collectDecorations(state.field(noteBlocks).decorations);
    expect(blocks).toEqual([
      expect.objectContaining({
        from: 0,
        to: embed.length,
        widgetName: 'HighlightCardWidget',
        block: true,
      }),
    ]);
    const visible = doc.lastIndexOf('**visible**');
    const inline = collectDecorations(
      decorateVisible(state, [{ from: visible, to: doc.length }]).decorations,
    );
    expect(inline.some(({ className }) => className === 'note-strong')).toBe(
      true,
    );
    expect(inline.every(({ from }) => from >= visible)).toBe(true);
    expect(
      collectDecorations(
        createNoteState(doc, 0, false).field(noteBlocks).decorations,
      ),
    ).toEqual([]);
  });

  it('expands recognized embeds for Markdown copy and leaves fenced examples literal', () => {
    const [highlight] = sampleSources[0].highlights;
    const token = formatHighlightEmbed(highlight.id);
    const fenced = `~~~markdown\n${token}\n~~~`;
    const doc = `${fenced}\n\n${token}`;
    const expanded = expandHighlightEmbedsForExport(
      doc,
      new Map([[highlight.id, highlight]]),
    );
    expect(expanded).toStartWith(fenced);
    expect(expanded).toContain(
      `> ${highlight.text}\n\n[p. 12](ziegel://source/src-1?hl=hl-1)\n\n${highlight.annotation}`,
    );
  });

  it('does not expand a copied line inside a fence when the fence itself is outside the selection', () => {
    const token = formatHighlightEmbed('hl-1');
    const doc = `~~~markdown\n${token}\n~~~\n\n${token}`;
    const state = createNoteState(doc, doc.indexOf(token));
    const fenceExample = state.update({
      selection: {
        anchor: doc.indexOf(token),
        head: doc.indexOf(token) + token.length,
      },
    }).state;
    const activeEmbed = state.update({
      selection: { anchor: doc.lastIndexOf(token), head: doc.length },
    }).state;
    const { embeds } = state.field(noteBlocks);
    expect(
      copyHighlightEmbeds(fenceExample, embeds, sampleSources),
    ).toBeUndefined();
    expect(copyHighlightEmbeds(activeEmbed, embeds, sampleSources)).toContain(
      '> Knowledge is situated in activity.',
    );
  });

  it('skips hidden embed IDs in search and makes them visible in Source mode', () => {
    const token = formatHighlightEmbed('hl-1');
    for (const livePreview of [true, false]) {
      const initial = createNoteState(token, token.length, livePreview);
      const state = initial
        .update({ effects: StateEffect.appendConfig.of(search()) })
        .state.update({
          effects: setSearchQuery.of(new SearchQuery({ search: 'hl-1' })),
        }).state;
      const cursor = getSearchQuery(state).getCursor(state);
      expect(cursor.next().done).toBe(livePreview);
    }
  });

  it('applies stronger list and tab indentation in Live Preview only', () => {
    const doc = [
      '- Top bullet',
      '  continuation line',
      '  - Nested two spaces',
      '    - Nested four spaces',
      '\t- Nested tab',
      '- [ ] Top task',
      '  - [x] Nested task',
      '> - Quoted top',
      '>   - Quoted nested',
      'Footer',
    ].join('\n');

    const awayState = createNoteState(doc, doc.length, true);
    const awayDecos = collectDecorations(testDecorations(awayState));
    const listLineByLine = (lineNumber: number) => {
      const line = awayState.doc.line(lineNumber);
      return awayDecos.find(
        (d) =>
          d.kind === 'line' &&
          d.from === line.from &&
          d.className === 'note-list-item',
      );
    };

    expect(listLineByLine(1)?.style).toBe(
      '--note-list-pad: 1.35em; --note-list-hang: -1.1em;',
    );
    expect(listLineByLine(2)?.style).toBe(
      '--note-list-pad: 1.35em; --note-list-hang: -0.5em;',
    );
    expect(listLineByLine(3)?.style).toBe(
      '--note-list-pad: 3.1em; --note-list-hang: -1.6em;',
    );
    expect(listLineByLine(4)?.style).toBe(
      '--note-list-pad: 4.85em; --note-list-hang: -2.1em;',
    );
    // Tab-indented bullet aligns identically to 2-space nested bullet when cursor is away
    expect(listLineByLine(5)?.style).toBe(
      '--note-list-pad: 3.1em; --note-list-hang: -1.1em;',
    );
    const tabLine = awayState.doc.line(5);
    expect(
      awayDecos.some(
        (d) =>
          d.kind === 'replace' &&
          d.from === tabLine.from &&
          d.to === tabLine.from + 1,
      ),
    ).toBe(true);
    // Task items account for checkbox width
    expect(listLineByLine(6)?.style).toBe(
      '--note-list-pad: 1.7em; --note-list-hang: -1.45em;',
    );
    expect(listLineByLine(7)?.style).toBe(
      '--note-list-pad: 3.45em; --note-list-hang: -1.95em;',
    );
    // Quoted lists ignore the "> " prefix when measuring list indentation
    expect(listLineByLine(8)?.style).toBe(
      '--note-list-pad: 1.35em; --note-list-hang: -1.1em;',
    );
    expect(listLineByLine(9)?.style).toBe(
      '--note-list-pad: 3.1em; --note-list-hang: -1.6em;',
    );

    // Moving cursor onto the leading tab reveals the tab with non-negative hang
    const onTabState = awayState.update({
      selection: EditorSelection.cursor(tabLine.from),
    }).state;
    const onTabDecos = collectDecorations(testDecorations(onTabState));
    expect(
      onTabDecos.some(
        (d) =>
          d.kind === 'replace' &&
          d.from === tabLine.from &&
          d.to === tabLine.from + 1,
      ),
    ).toBe(false);
    expect(
      onTabDecos.find(
        (d) =>
          d.kind === 'line' &&
          d.from === tabLine.from &&
          d.className === 'note-list-item',
      )?.style,
    ).toBe('--note-list-pad: 0.25em; --note-list-hang: 0em;');

    // Source mode does not add list-item line decorations or replace leading tabs
    const sourceDecos = collectDecorations(
      testDecorations(createNoteState(doc, doc.length, false)),
    );
    expect(sourceDecos.some((d) => d.className === 'note-list-item')).toBe(
      false,
    );
    expect(sourceDecos.filter((d) => d.kind === 'replace')).toHaveLength(0);
  });

  it('renders empty continued bullets immediately and only reveals raw dashes when touched', () => {
    const doc = '- eine liste\n- ';
    // Cursor at end of empty continued bullet ("- |") stays a rendered dot
    const atEmptyEnd = createNoteState(doc, doc.length, true);
    const emptyEndDecos = collectDecorations(testDecorations(atEmptyEnd));
    expect(
      emptyEndDecos.filter((d) => d.widgetName === 'BulletWidget'),
    ).toHaveLength(2);

    // Cursor touching first letter after space ("- |eine liste") stays a rendered dot
    const atFirstLetter = atEmptyEnd.update({
      selection: EditorSelection.cursor(2),
    }).state;
    const firstLetterDecos = collectDecorations(testDecorations(atFirstLetter));
    expect(
      firstLetterDecos.filter((d) => d.widgetName === 'BulletWidget'),
    ).toHaveLength(2);

    // Cursor directly touching "-" (pos 0 or pos 1) reveals aligned bullet mark
    for (const pos of [0, 1]) {
      const touchingDash = atEmptyEnd.update({
        selection: EditorSelection.cursor(pos),
      }).state;
      const touchingDecos = collectDecorations(testDecorations(touchingDash));
      expect(
        touchingDecos.some(
          (d) =>
            d.kind === 'mark' &&
            d.className === 'note-list-mark note-list-mark-bullet' &&
            d.from === 0 &&
            d.to === 1,
        ),
      ).toBe(true);
      expect(
        touchingDecos.some(
          (d) => d.widgetName === 'BulletWidget' && d.from === 0,
        ),
      ).toBe(false);
    }

    // Source mode uses plain note-list-mark without live-preview bullet box class
    const sourceDecos = collectDecorations(
      testDecorations(createNoteState(doc, 0, false)),
    );
    expect(
      sourceDecos.some(
        (d) => d.kind === 'mark' && d.className === 'note-list-mark',
      ),
    ).toBe(true);
    expect(
      sourceDecos.some((d) => d.className?.includes('note-list-mark-bullet')),
    ).toBe(false);
  });
});

describe('note formatting', () => {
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

  it('uses conventional formatting shortcuts and toggles empty wrappers cleanly', () => {
    const bindings = new Map<string, ((view: EditorView) => boolean)[]>();
    for (const binding of noteFormattingKeymap) {
      if (!binding.key || !binding.run) continue;
      const list = bindings.get(binding.key) ?? [];
      list.push(binding.run);
      bindings.set(binding.key, list);
    }

    expect(bindings.has('Mod-b')).toBe(true);
    expect(bindings.has('Mod-Shift-b')).toBe(false);
    expect(bindings.has('Mod-i')).toBe(true);
    expect(bindings.has('Mod-Shift-x')).toBe(true);
    expect(bindings.has('Mod-e')).toBe(true);
    expect(bindings.has('Mod-`')).toBe(true);
    expect(bindings.has('Mod-k')).toBe(true);
    expect(bindings.has('Mod-Shift-k')).toBe(false);

    const boldEmpty = runCommand('', { anchor: 0 }, toggleWrap('**'));
    expect(boldEmpty.state.doc.toString()).toBe('****');
    expect(boldEmpty.state.selection.main.head).toBe(2);

    const unboldEmpty = runCommand('****', { anchor: 2 }, toggleWrap('**'));
    expect(unboldEmpty.state.doc.toString()).toBe('');
    expect(unboldEmpty.state.selection.main.head).toBe(0);

    const codeViaModE = runCommand(
      'value',
      { anchor: 0, head: 5 },
      bindings.get('Mod-e')?.[0] as (view: EditorView) => boolean,
    );
    expect(codeViaModE.state.doc.toString()).toBe('`value`');

    const linkViaModK = runCommand(
      'https://example.com',
      { anchor: 0, head: 19 },
      bindings.get('Mod-k')?.[0] as (view: EditorView) => boolean,
    );
    expect(linkViaModK.state.doc.toString()).toBe('[](https://example.com)');

    let roState = EditorState.create({
      doc: 'readonly',
      selection: EditorSelection.range(0, 8),
      extensions: [EditorState.readOnly.of(true)],
    });
    const roView = {
      get state() {
        return roState;
      },
      dispatch(spec: Parameters<EditorState['update']>[0]) {
        roState = roState.update(spec).state;
      },
    } as unknown as EditorView;
    expect(toggleWrap('**')(roView)).toBe(false);
    expect(insertMarkdownLink(roView)).toBe(false);
    expect(roState.doc.toString()).toBe('readonly');
  });

  it('handles multi-cursor word expansion, multi-cursor links, and nested bold/italic emphasis', () => {
    const runMulti = (
      initial: EditorState,
      command: (view: EditorView) => boolean,
    ) => {
      let state = initial;
      const view = {
        get state() {
          return state;
        },
        dispatch(spec: Parameters<EditorState['update']>[0]) {
          state = state.update(spec).state;
        },
      } as unknown as EditorView;
      const handled = command(view);
      return { handled, state };
    };

    // Two carets in one word format once and map both carets cleanly.
    const twoCarets = EditorState.create({
      doc: 'hello',
      selection: EditorSelection.create([
        EditorSelection.cursor(1),
        EditorSelection.cursor(4),
      ]),
      extensions: [EditorState.allowMultipleSelections.of(true)],
    });
    const boldOnce = runMulti(twoCarets, toggleWrap('**'));
    expect(boldOnce.state.doc.toString()).toBe('**hello**');
    expect(
      boldOnce.state.selection.ranges.map((r) => [r.anchor, r.head]),
    ).toEqual([
      [3, 3],
      [6, 6],
    ]);
    const unboldOnce = runMulti(boldOnce.state, toggleWrap('**'));
    expect(unboldOnce.state.doc.toString()).toBe('hello');
    expect(
      unboldOnce.state.selection.ranges.map((r) => [r.anchor, r.head]),
    ).toEqual([
      [1, 1],
      [4, 4],
    ]);

    // Multi-cursor Mod+K links every selection rather than dropping secondary ranges.
    const twoWords = EditorState.create({
      doc: 'foo and bar',
      selection: EditorSelection.create([
        EditorSelection.range(0, 3),
        EditorSelection.range(8, 11),
      ]),
      extensions: [EditorState.allowMultipleSelections.of(true)],
    });
    const linkedBoth = runMulti(twoWords, insertMarkdownLink);
    expect(linkedBoth.state.doc.toString()).toBe(
      '[foo](https://) and [bar](https://)',
    );
    expect(
      linkedBoth.state.selection.ranges.map((r) =>
        linkedBoth.state.sliceDoc(r.from, r.to),
      ),
    ).toEqual(['https://', 'https://']);

    // Mod+I inside **hello** nests italic instead of stripping bold.
    const boldToBoldItalic = runCommand(
      '**hello**',
      { anchor: 4 },
      toggleWrap('*'),
    );
    expect(boldToBoldItalic.state.doc.toString()).toBe('***hello***');
    expect(boldToBoldItalic.state.selection.main.head).toBe(5);

    const boldItalicRemoveItalic = runCommand(
      '***hello***',
      { anchor: 5 },
      toggleWrap('*'),
    );
    expect(boldItalicRemoveItalic.state.doc.toString()).toBe('**hello**');
    expect(boldItalicRemoveItalic.state.selection.main.head).toBe(4);

    const boldItalicRemoveBold = runCommand(
      '***hello***',
      { anchor: 5 },
      toggleWrap('**'),
    );
    expect(boldItalicRemoveBold.state.doc.toString()).toBe('*hello*');
    expect(boldItalicRemoveBold.state.selection.main.head).toBe(3);

    const selectedBoldItalic = runCommand(
      '**hello**',
      { anchor: 0, head: 9 },
      toggleWrap('*'),
    );
    expect(selectedBoldItalic.state.doc.toString()).toBe('***hello***');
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
        ...state.field(noteContext),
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
    expect(collectDecorations(testDecorations(state))).toContainEqual(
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
    const html = renderInlineNote(formatNoteLink(target), [], index);
    expect(html).toContain('data-note-path="notes/renamed.md"');
    expect(html).toContain('Fieldwork &amp; results</button>');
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
    const widgets = collectDecorations(
      testDecorations(createNoteState(doc)),
    ).filter(({ widgetName }) => widgetName === 'MathWidget');
    expect(widgets.map(({ block }) => Boolean(block))).toEqual([false, true]);
  });

  it('reveals the original equation when selected and in Source mode', () => {
    const doc = 'Start\n\nMean $x_i$\n\n> $$\n> y^2\n> $$\n\nEnd';
    const widgets = (state: EditorState) =>
      collectDecorations(testDecorations(state))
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
    const widgets = collectDecorations(
      testDecorations(createNoteState(doc)),
    ).filter(({ widgetName }) => widgetName === 'MathWidget');
    expect(widgets).toHaveLength(1);
  });

  it('caches repeated valid and invalid renderNoteMath calls identically', () => {
    const first = renderNoteMath('E = mc^2', false);
    const second = renderNoteMath('E = mc^2', false);
    expect(first).toBeDefined();
    expect(second).toBe(first);
    expect(renderNoteMath('\\frac{', false)).toBeUndefined();
    expect(renderNoteMath('\\frac{', false)).toBeUndefined();
  });

  it('skips rebuilding noteBlocks on cursor moves that do not enter or leave blocks', () => {
    const doc = 'Line one\nLine two\n\n$$\nx^2 + y^2\n$$\n\nTail';
    const state0 = createNoteState(doc, 0);
    const blocks0 = state0.field(noteBlocks);
    const state1 = state0.update({
      selection: EditorSelection.cursor(5),
    }).state;
    expect(state1.field(noteBlocks)).toBe(blocks0);
    const stateInside = state1.update({
      selection: EditorSelection.cursor(doc.indexOf('x^2')),
    }).state;
    expect(stateInside.field(noteBlocks)).not.toBe(blocks0);
  });

  it('renders inline citations and ziegel links via reusable parser', () => {
    const byId = new Map(sampleSources.map((s) => [s.id, s]));
    const html = renderInlineNote(
      'See @smith2021 and [p](ziegel://source/src-1?hl=hl-1)',
      sampleSources,
      undefined,
      undefined,
      byId,
    );
    expect(html).toContain('data-source="src-1"');
    expect(html).toContain('data-ziegel="ziegel://source/src-1?hl=hl-1"');
  });
});

describe('markdown arrows', () => {
  it('renders ASCII arrows in Live Preview and reveals them when touched or in Source mode', () => {
    const doc = [
      'A -> B, B <- A, A <-> B',
      'A --> B, B <-- A, A <--> B',
      'A => B, A <=> B, A ==> B, B <== A, A <==> B',
      'x |-> x',
      'Footer',
    ].join('\n');

    const away = createNoteState(doc, doc.length, true);
    const arrowDecos = (state: EditorState) =>
      collectDecorations(testDecorations(state))
        .filter((d) => d.widgetName === 'ArrowWidget')
        .map((d) => ({
          raw: state.sliceDoc(d.from, d.to),
          glyph: d.widgetGlyph,
        }));

    expect(arrowDecos(away)).toEqual([
      { raw: '->', glyph: '→' },
      { raw: '<-', glyph: '←' },
      { raw: '<->', glyph: '↔' },
      { raw: '-->', glyph: '⟶' },
      { raw: '<--', glyph: '⟵' },
      { raw: '<-->', glyph: '⟷' },
      { raw: '=>', glyph: '⇒' },
      { raw: '<=>', glyph: '⇔' },
      { raw: '==>', glyph: '⟹' },
      { raw: '<==', glyph: '⟸' },
      { raw: '<==>', glyph: '⟺' },
      { raw: '|->', glyph: '↦' },
    ]);

    // Cursor touching start, middle, or end of "->" reveals only that arrow
    const firstArrow = doc.indexOf('->');
    for (const pos of [firstArrow, firstArrow + 1, firstArrow + 2]) {
      const active = away.update({
        selection: EditorSelection.cursor(pos),
      }).state;
      const items = arrowDecos(active);
      expect(items).toHaveLength(11);
      expect(items[0]).toEqual({ raw: '<-', glyph: '←' });
    }

    // Source mode renders no arrow replacement widgets
    expect(arrowDecos(createNoteState(doc, doc.length, false))).toEqual([]);
  });

  it('skips code, math, HTML, URLs, escapes, wikilinks, inequalities, and partial runs', () => {
    const doc = [
      '# Heading A -> B',
      '',
      '**bold -> text** and *em <- text* and ~~strike <=> text~~',
      '[link -> label](https://example.com/a->b) and <https://example.com/c->d>',
      'Bare URL https://example.com/e->f and [[Note -> Title]]',
      'Inline `a -> b` and math $x -> y$ and escape \\-> \\<- \\|-> and literal \\\\->',
      '<!-- block -> comment -->',
      'Inline <!-- comment -> ignored --> and <span data-x="a->b">inner -> ok</span>',
      'Inequalities: p <= 0.05, n >= 10, runs: ---> <--- <---> ===> <=== <<- ->> <<-> <->>',
      '',
      '```ts',
      'const f = (x: number) => x -> y;',
      '```',
      '',
      '    indented -> code',
      '',
      '>-> quoted arrow',
      '',
      '|-> cell | b |',
      '| --- | --- |',
      '| x | y |',
      '',
      'End',
    ].join('\n');

    // Cursor at end (table rendered as TableWidget)
    const state = createNoteState(doc, doc.length, true);
    const arrows = collectDecorations(testDecorations(state))
      .filter((d) => d.widgetName === 'ArrowWidget')
      .map((d) => ({
        raw: state.sliceDoc(d.from, d.to),
        glyph: d.widgetGlyph,
        context: state.sliceDoc(Math.max(0, d.from - 6), d.to + 6),
      }));

    expect(arrows.map(({ raw, glyph }) => [raw, glyph])).toEqual([
      ['->', '→'], // Heading
      ['->', '→'], // bold
      ['<-', '←'], // em
      ['<=>', '⇔'], // strike
      ['->', '→'], // link label (NOT URL)
      ['->', '→'], // after \\ (escaped backslash + arrow)
      ['->', '→'], // inner -> ok (NOT HTML attribute or comment)
      ['->', '→'], // >-> quoted arrow
    ]);

    // Moving selection onto the table keeps the visual TableWidget mounted;
    // "|-> cell |" keeps its leading "|" delimiter and renders "->" as "→" inside the header cell.
    const inTable = state.update({
      selection: EditorSelection.cursor(doc.indexOf('| x | y |') + 2),
    }).state;
    const inTableDecos = collectDecorations(testDecorations(inTable));
    expect(
      inTableDecos.some((d) => d.widgetName === 'TableWidget' && d.block),
    ).toBe(true);
    const parsedArrowTable = parseMarkdownTable(
      doc.slice(doc.indexOf('|-> cell | b |'), doc.indexOf('\n\nEnd')),
    );
    expect(parsedArrowTable?.headers[0].text).toBe('-> cell');
    expect(
      renderInlineNote(parsedArrowTable?.headers[0].text ?? '', sampleSources),
    ).toBe('→ cell');
  });

  it('renders arrows inside table cells via renderInlineNote while preserving code, links, and escapes', () => {
    expect(replaceMarkdownArrows('A -> B <- C <-> D => E <=> F |-> G')).toBe(
      'A → B ← C ↔ D ⇒ E ⇔ F ↦ G',
    );
    expect(
      replaceMarkdownArrows('p <= 0.05 and ---> <--- ===> <=== <<- ->>'),
    ).toBe('p <= 0.05 and ---> <--- ===> <=== <<- ->>');

    const html = renderInlineNote(
      'A -> B, **C <=> D**, `e -> f`, \\-> raw, p <= 5, [x -> y](https://example.com/a->b), https://example.com/c->d',
      sampleSources,
    );
    expect(html).toContain('A → B');
    expect(html).toContain('<strong>C ⇔ D</strong>');
    expect(html).toContain('<code>e -&gt; f</code>');
    expect(html).toContain('-&gt; raw');
    expect(html).toContain('p &lt;= 5');
    expect(html).toContain(
      '<a href="https://example.com/a-&gt;b" data-external>x → y</a>',
    );
    expect(html).toContain(
      '<a href="https://example.com/c-&gt;d" data-external>https://example.com/c-&gt;d</a>',
    );
  });

  it('aligns arrow-led lines as list and sub-bullet markers in Live Preview', () => {
    const doc = [
      '- Parent bullet',
      '  -> Sub-bullet arrow',
      '    continued line under arrow',
      '    => Deeper double arrow',
      '\t--> Tab long arrow',
      '-> Top-level arrow',
      '> -> Quoted arrow',
      '>   -> Nested quoted arrow',
      '- -> Bullet starting with inline arrow',
      'Footer',
    ].join('\n');

    const away = createNoteState(doc, doc.length, true);
    const decos = collectDecorations(testDecorations(away));
    const listLine = (lineNumber: number) => {
      const line = away.doc.line(lineNumber);
      return decos.find(
        (d) =>
          d.kind === 'line' &&
          d.from === line.from &&
          d.className === 'note-list-item',
      );
    };
    const arrowOnLine = (lineNumber: number) => {
      const line = away.doc.line(lineNumber);
      return decos.find(
        (d) =>
          d.widgetName === 'ArrowWidget' &&
          d.from >= line.from &&
          d.to <= line.to,
      );
    };

    // Parent bullet (level 0) and top-level arrow share identical text column (1.35em)
    expect(listLine(1)?.style).toBe(
      '--note-list-pad: 1.35em; --note-list-hang: -1.1em;',
    );
    // 2-space nested arrow aligns marker at 2em (same level 1 as "  - "), text at 3.1em
    expect(listLine(2)?.style).toBe(
      '--note-list-pad: 3.1em; --note-list-hang: -1.6em;',
    );
    expect(arrowOnLine(2)).toMatchObject({
      widgetGlyph: '→',
      widgetRole: 'list',
    });
    // Hard-wrapped continuation aligns under arrow's textStart (3.1em)
    expect(listLine(3)?.style).toBe(
      '--note-list-pad: 3.1em; --note-list-hang: -1em;',
    );
    // 4-space nested double arrow aligns marker at 3.75em (level 2), text at 4.85em
    expect(listLine(4)?.style).toBe(
      '--note-list-pad: 4.85em; --note-list-hang: -2.1em;',
    );
    expect(arrowOnLine(4)).toMatchObject({
      widgetGlyph: '⇒',
      widgetRole: 'list',
    });
    // Tab-indented long arrow hides tab and reserves 1.75em marker width (textStart 3.75em)
    expect(listLine(5)?.style).toBe(
      '--note-list-pad: 3.75em; --note-list-hang: -1.75em;',
    );
    expect(arrowOnLine(5)).toMatchObject({
      widgetGlyph: '⟶',
      widgetRole: 'list',
    });
    // Top-level arrow aligns marker at 0.25em, text at 1.35em (matching top-level bullet)
    expect(listLine(6)?.style).toBe(
      '--note-list-pad: 1.35em; --note-list-hang: -1.1em;',
    );
    // Quoted arrow items ignore "> " prefix
    expect(listLine(7)?.style).toBe(
      '--note-list-pad: 1.35em; --note-list-hang: -1.1em;',
    );
    expect(listLine(8)?.style).toBe(
      '--note-list-pad: 3.1em; --note-list-hang: -1.6em;',
    );
    // "- -> ..." keeps standard bullet and treats "->" as an inline arrow
    expect(listLine(9)?.style).toBe(
      '--note-list-pad: 1.35em; --note-list-hang: -1.1em;',
    );
    expect(arrowOnLine(9)).toMatchObject({
      widgetGlyph: '→',
      widgetRole: 'inline',
    });

    // Touching an arrow list marker reveals raw syntax with .note-list-mark
    const arrowPos = doc.indexOf('  -> Sub-bullet') + 3;
    const active = away.update({
      selection: EditorSelection.cursor(arrowPos),
    }).state;
    const activeDecos = collectDecorations(testDecorations(active));
    expect(
      activeDecos.some(
        (d) =>
          d.kind === 'mark' &&
          d.className === 'note-list-mark' &&
          d.from === arrowPos - 1 &&
          d.to === arrowPos + 1,
      ),
    ).toBe(true);

    // Source mode adds no list-item decorations
    const sourceDecos = collectDecorations(
      testDecorations(createNoteState(doc, doc.length, false)),
    );
    expect(sourceDecos.some((d) => d.className === 'note-list-item')).toBe(
      false,
    );
  });

  it('continues, exits, indents, and outdents arrow list items with Enter and Tab', () => {
    // Enter at end of arrow sub-bullet continues with matching indent and marker
    const continued = runCommand(
      '- Parent\n  -> First point',
      { anchor: '- Parent\n  -> First point'.length },
      continueArrowList,
    );
    expect(continued.handled).toBe(true);
    expect(continued.state.doc.toString()).toBe(
      '- Parent\n  -> First point\n  -> ',
    );
    expect(continued.state.selection.main.head).toBe(
      continued.state.doc.length,
    );

    // Enter mid-line splits content onto the new arrow item
    const split = runCommand(
      '  => Hello world',
      { anchor: '  => Hello'.length },
      continueArrowList,
    );
    expect(split.handled).toBe(true);
    expect(split.state.doc.toString()).toBe('  => Hello\n  =>  world');

    // Enter on an empty arrow item exits the arrow list cleanly
    const exited = runCommand(
      '- Parent\n  -> ',
      { anchor: '- Parent\n  -> '.length },
      continueArrowList,
    );
    expect(exited.handled).toBe(true);
    expect(exited.state.doc.toString()).toBe('- Parent\n');

    // Enter on an empty quoted arrow item preserves the blockquote prefix
    const exitedQuote = runCommand(
      '>   -> ',
      { anchor: '>   -> '.length },
      continueArrowList,
    );
    expect(exitedQuote.handled).toBe(true);
    expect(exitedQuote.state.doc.toString()).toBe('> ');

    // Enter does not fire on normal bullets, before the marker, or inside code blocks
    expect(
      runCommand('- Bullet', { anchor: '- Bullet'.length }, continueArrowList)
        .handled,
    ).toBe(false);
    expect(
      runCommand('-> Item', { anchor: 1 }, continueArrowList).handled,
    ).toBe(false);
    expect(
      runCommand(
        '```\n-> code\n```',
        { anchor: '```\n-> code'.length },
        continueArrowList,
      ).handled,
    ).toBe(false);

    // Tab / Shift-Tab indent and outdent arrow items (including quoted ones)
    const indented = runCommand('-> Item', { anchor: 4 }, indentListItem);
    expect(indented.handled).toBe(true);
    expect(indented.state.doc.toString()).toBe('  -> Item');

    const outdented = runCommand('  -> Item', { anchor: 6 }, outdentListItem);
    expect(outdented.handled).toBe(true);
    expect(outdented.state.doc.toString()).toBe('-> Item');

    const indentedQuote = runCommand(
      '> -> Quoted',
      { anchor: 6 },
      indentListItem,
    );
    expect(indentedQuote.handled).toBe(true);
    expect(indentedQuote.state.doc.toString()).toBe('>   -> Quoted');

    const outdentedQuote = runCommand(
      '>   -> Quoted',
      { anchor: 8 },
      outdentListItem,
    );
    expect(outdentedQuote.handled).toBe(true);
    expect(outdentedQuote.state.doc.toString()).toBe('> -> Quoted');
  });

  it('contracts ">" typed after an empty bullet dot into a rendered arrow list item', () => {
    const typeGt = (
      doc: string,
      cursor = doc.length,
      livePreview = true,
      userEvent = 'input.type',
    ) => {
      const initial = createNoteState(doc, cursor, livePreview);
      const next = initial.update({
        changes: { from: cursor, to: cursor, insert: '>' },
        selection: { anchor: cursor + 1 },
        userEvent,
      }).state;
      syntaxTree(next);
      return next;
    };

    // Empty top-level, continued, indented, tab-indented, quoted, and * / + bullets contract to "-> "
    const cases: [string, string][] = [
      ['- ', '-> '],
      ['* ', '-> '],
      ['+ ', '-> '],
      ['- eine liste\n- ', '- eine liste\n-> '],
      ['- eine liste\n  - ', '- eine liste\n  -> '],
      ['- eine liste\n\t- ', '- eine liste\n\t-> '],
      ['> - ', '> -> '],
      ['>   - ', '>   -> '],
    ];
    for (const [before, expected] of cases) {
      const next = typeGt(before);
      expect(next.doc.toString()).toBe(expected);
      expect(next.selection.main.head).toBe(expected.length);
      const decos = collectDecorations(testDecorations(next));
      const lastLine = next.doc.line(next.doc.lines);
      expect(
        decos.some(
          (d) =>
            d.widgetName === 'ArrowWidget' &&
            d.widgetGlyph === '→' &&
            d.widgetRole === 'list' &&
            d.from >= lastLine.from &&
            d.to <= lastLine.to,
        ),
      ).toBe(true);
    }

    // Non-empty bullets, ordered lists, code blocks, Source mode, and paste do NOT contract
    expect(typeGt('- hello', 2).doc.toString()).toBe('- >hello');
    expect(typeGt('1. ').doc.toString()).toBe('1. >');
    expect(typeGt('```\n- \n```', 6).doc.toString()).toBe('```\n- >\n```');
    expect(typeGt('- ', 2, false).doc.toString()).toBe('- >');
    expect(typeGt('- ', 2, true, 'input.paste').doc.toString()).toBe('- >');

    // Empty bullet right after a paragraph (parsed as short SetextHeading2) still contracts
    expect(typeGt('Paragraph\n- ').doc.toString()).toBe('Paragraph\n-> ');
  });
});

describe('markdown layout stability and highlight comment sync', () => {
  it('does not inflate paragraphs or arrow lists into Setext headings on short underlines while keeping === / --- headings', () => {
    for (const doc of [
      'Paragraph\n-',
      'Paragraph\n- ',
      'Paragraph\n--',
      'Paragraph\n=',
      'Paragraph\n==',
    ]) {
      const state = createNoteState(doc, doc.length);
      const decos = collectDecorations(testDecorations(state));
      expect(decos.some((d) => d.className?.includes('note-heading'))).toBe(
        false,
      );
    }

    // Arrow list items stay styled when starting a bullet on the following line
    const arrowThenBullet = createNoteState(
      '-> First\n- ',
      '-> First\n- '.length,
    );
    const arrowDecos = collectDecorations(testDecorations(arrowThenBullet));
    expect(arrowDecos.some((d) => d.className?.includes('note-heading'))).toBe(
      false,
    );
    expect(
      arrowDecos.some(
        (d) =>
          d.widgetName === 'ArrowWidget' &&
          d.widgetGlyph === '→' &&
          d.widgetRole === 'list' &&
          d.from === 0,
      ),
    ).toBe(true);
    const secondLine = arrowThenBullet.doc.line(2);
    expect(
      arrowDecos.some(
        (d) =>
          d.kind === 'line' &&
          d.className === 'note-list-item' &&
          d.from === secondLine.from,
      ),
    ).toBe(false);

    // Explicit 3+ character Setext underlines still render as headings
    for (const [doc, cls] of [
      ['Heading\n---', 'note-heading note-h2'],
      ['Heading\n===', 'note-heading note-h1'],
    ] as const) {
      const state = createNoteState(doc, doc.length);
      const decos = collectDecorations(testDecorations(state));
      expect(decos.some((d) => d.kind === 'line' && d.className === cls)).toBe(
        true,
      );
    }
  });

  it('keeps HighlightCardWidget, TableWidget, and MathWidget equal across unrelated edits and context refreshes', () => {
    const secondHighlight = {
      ...sampleSources[0].highlights[0],
      id: 'hl-2',
      text: 'Second quote.',
      annotation: 'Second note',
    };
    const twoHighlightsSource: SourceItem = {
      ...sampleSources[0],
      highlights: [sampleSources[0].highlights[0], secondHighlight],
    };
    const doc = [
      '![[hl:hl-1]]',
      '',
      'Intro text',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '$$',
      'x^2 + y^2 = z^2',
      '$$',
    ].join('\n');

    const getBlockWidget = (state: EditorState, name: string) => {
      const cursor = state.field(noteBlocks).decorations.iter();
      while (cursor.value) {
        const widget = (
          cursor.value.spec as {
            widget?: {
              eq(other: unknown): boolean;
              constructor?: { name?: string };
            };
          }
        ).widget;
        if (widget?.constructor?.name === name) return widget;
        cursor.next();
      }
      return undefined;
    };

    const noteA = {
      path: 'notes/a.md',
      name: 'a.md',
      title: 'A',
      collectionIds: [],
      updatedAt: '2026-01-01T00:00:00Z',
    };

    let state = EditorState.create({
      doc,
      selection: EditorSelection.cursor(doc.indexOf('Intro text')),
      extensions: [noteMarkdown, noteLivePreview],
    });
    syntaxTree(state);
    state = state.update({
      effects: configureNote.of({
        sources: [twoHighlightsSource],
        livePreview: true,
        noteLinks: createNoteLinkIndex([noteA]),
        noteOptions: [{ note: noteA, detail: '' }],
        jump: () => {},
        openReader: () => {},
        openExternal: () => {},
      }),
    }).state;

    const hlBefore = getBlockWidget(state, 'HighlightCardWidget');
    const tableBefore = getBlockWidget(state, 'TableWidget');
    const mathBefore = getBlockWidget(state, 'MathWidget');
    expect(hlBefore).toBeDefined();
    expect(tableBefore).toBeDefined();
    expect(mathBefore).toBeDefined();

    // Adding a bullet between the highlight and the table/math shifts offsets below
    const insertAt =
      state.doc.toString().indexOf('Intro text') + 'Intro text'.length;
    const afterBullet = state.update({
      changes: { from: insertAt, to: insertAt, insert: '\n- new bullet' },
      selection: { anchor: insertAt + '\n- new bullet'.length },
    }).state;
    syntaxTree(afterBullet);

    expect(
      hlBefore?.eq(getBlockWidget(afterBullet, 'HighlightCardWidget')),
    ).toBe(true);
    expect(tableBefore?.eq(getBlockWidget(afterBullet, 'TableWidget'))).toBe(
      true,
    );
    expect(mathBefore?.eq(getBlockWidget(afterBullet, 'MathWidget'))).toBe(
      true,
    );

    // Refreshing context with fresh noteLinks/noteOptions/callbacks and a cloned source
    // where only hl-2 changed must keep hl-1 and plain tables equal
    const clonedSources: SourceItem[] = [
      {
        ...twoHighlightsSource,
        highlights: [
          { ...sampleSources[0].highlights[0] },
          { ...secondHighlight, annotation: 'Updated other highlight' },
        ],
      },
    ];
    const afterRefresh = afterBullet.update({
      effects: configureNote.of({
        sources: clonedSources,
        livePreview: true,
        noteLinks: createNoteLinkIndex([
          { ...noteA, updatedAt: '2026-01-02T00:00:00Z' },
        ]),
        noteOptions: [
          { note: { ...noteA, updatedAt: '2026-01-02T00:00:00Z' }, detail: '' },
        ],
        jump: () => {},
        openReader: () => {},
        openExternal: () => {},
      }),
    }).state;

    expect(
      hlBefore?.eq(getBlockWidget(afterRefresh, 'HighlightCardWidget')),
    ).toBe(true);
    expect(tableBefore?.eq(getBlockWidget(afterRefresh, 'TableWidget'))).toBe(
      true,
    );

    // Editing hl-1 itself invalidates its widget
    const editedSources: SourceItem[] = [
      {
        ...twoHighlightsSource,
        highlights: [
          { ...sampleSources[0].highlights[0], annotation: 'Edited thesis' },
          secondHighlight,
        ],
      },
    ];
    const afterOwnEdit = afterRefresh.update({
      effects: configureNote.of({
        sources: editedSources,
        livePreview: true,
        noteLinks: createNoteLinkIndex([noteA]),
        noteOptions: [{ note: noteA, detail: '' }],
        jump: () => {},
        openReader: () => {},
        openExternal: () => {},
      }),
    }).state;

    expect(
      hlBefore?.eq(getBlockWidget(afterOwnEdit, 'HighlightCardWidget')),
    ).toBe(false);
  });

  it('prevents stale in-flight highlight comment echoes from reverting deletions and serializes overlapping saves', async () => {
    let draft = 'foo';
    let focused = true;
    let errors = 0;
    const writes: Array<{
      value: string;
      deferred: ReturnType<typeof Promise.withResolvers<void>>;
    }> = [];

    const session = createHighlightCommentSession({
      initial: 'foo',
      debounceMs: 20,
      getDraft: () => draft,
      setDraft: (value) => {
        draft = value;
      },
      isFocused: () => focused,
      canSave: () => true,
      persist: (value) => {
        const deferred = Promise.withResolvers<void>();
        writes.push({ value, deferred });
        return deferred.promise;
      },
      onError: () => {
        errors++;
      },
    });

    // User adds " bar", save #1 starts in flight
    draft = 'foo bar';
    session.flush();
    expect(writes.map((w) => w.value)).toEqual(['foo bar']);

    // While save #1 is in flight, user deletes " bar" back to "foo"
    draft = 'foo';
    session.onInput();

    // Save #1's project:changed echo arrives with "foo bar" — must NOT restore deleted text
    session.onExternalUpdate('foo bar');
    expect(draft).toBe('foo');

    // User blurs while save #1 is still in flight — save #2 must wait until save #1 finishes
    focused = false;
    session.flush();
    expect(writes).toHaveLength(1);

    writes[0].deferred.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Serialized follow-up save persists the deletion
    expect(writes.map((w) => w.value)).toEqual(['foo bar', 'foo']);
    writes[1].deferred.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(draft).toBe('foo');

    // Trailing space while focused must not be clobbered by an external update
    focused = true;
    draft = 'foo ';
    session.onExternalUpdate('remote edit');
    expect(draft).toBe('foo ');

    // Idle unmodified draft accepts remote updates
    draft = 'remote edit';
    session.onExternalUpdate('newer remote');
    expect(draft).toBe('newer remote');

    // Failed save can be retried on subsequent flush
    draft = 'retry me';
    session.flush();
    expect(writes.at(-1)?.value).toBe('retry me');
    writes.at(-1)?.deferred.reject(new Error('network'));
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toBe(1);

    session.flush();
    expect(writes.filter((w) => w.value === 'retry me')).toHaveLength(2);
    writes.at(-1)?.deferred.resolve();
    await Promise.resolve();
  });
});

describe('cross-note highlights', () => {
  const token = formatHighlightEmbed('hl-1');
  const target = {
    title: 'Methods',
    path: 'notes/methods.md',
    name: 'methods',
    collectionIds: [],
    updatedAt: '',
  };

  it('counts each live occurrence per note and excludes literals from both indexes', () => {
    const summary = noteLinkSummary(
      [token, '~~~', token, '~~~', token].join('\n'),
    );
    expect(summary.links).toEqual([]);
    expect(summary.highlightIds).toEqual(['hl-1', 'hl-1']);
    const first = { ...target, ...summary };
    const second = {
      ...target,
      path: 'notes/other.md',
      ...noteLinkSummary(token),
    };
    expect([...(highlightUses([first, second]).get('hl-1') ?? [])]).toEqual([
      [first, 2],
      [second, 1],
    ]);
  });

  it('resolves annotation links after a rename, once per highlight, without indexing examples', () => {
    const renamed = {
      ...target,
      title: 'Approach',
      path: 'notes/approach.md',
      linkId: target.path,
    };
    const index = createNoteLinkIndex([renamed]);
    const annotation = `See ${formatNoteLink(target)} and [[Approach]].`;
    const source = sampleSources[0];
    const highlight = { ...source.highlights[0], annotation };
    const incoming = annotationBacklinks(
      [
        {
          ...source,
          highlights: [
            highlight,
            {
              ...highlight,
              id: 'other',
              annotation: '`[[Approach]]` ![[Approach]] \\[[Approach]]',
            },
          ],
        },
      ],
      index,
    );
    expect(incoming.get(renamed.path)?.map((row) => row.highlight.id)).toEqual([
      'hl-1',
    ]);
    expect(annotationText(annotation, index, new Map())).toBe(
      'See Approach and Approach.',
    );
    expect(
      annotationBacklinks(
        [{ ...source, highlights: [{ ...highlight, annotation: '' }] }],
        index,
      ).size,
    ).toBe(0);
  });

  it('suggests single sources after @ in comments, without groups, locators or embeds', () => {
    const [source] = sampleSources;
    const suggest = (text: string) =>
      commentSuggestions(text, text.length, [], sampleSources);
    const bare = suggest('See @smi');
    expect(bare?.label).toBe('Source suggestions');
    expect(bare && [bare.from, bare.to]).toEqual([4, 8]);
    expect(bare?.options.map((option) => option.insert)).toEqual([
      '[@smith2021]',
    ]);
    expect(suggest('See [@smi')?.from).toBe(4);
    for (const text of [
      'mail@smi',
      '[@smith2021]',
      '[@smith2021; @smi',
      '[@smith2021, p. 3',
    ])
      expect(suggest(text)).toBeUndefined();
    expect(commentSuggestions('[[Situ', 6, [], [source])?.options).toEqual([]);
  });

  it('parses a mixed comment once across repeated embeds and unrelated typing, and refreshes the links on rename', () => {
    const source = sampleSources[0];
    const annotation = `See ${formatNoteLink(target)} and [@smith2021]`;
    const sources = [
      { ...source, highlights: [{ ...source.highlights[0], annotation }] },
    ];
    const initial = createNoteState(`${token}\n\n${token}\n\nParagraph`);
    const context = {
      ...initial.field(noteContext),
      sources,
      noteLinks: createNoteLinkIndex([target]),
    };
    const parser = spyOn(noteMarkdown.language.parser, 'parse');
    try {
      const shown = initial.update({
        effects: configureNote.of(context),
      }).state;
      const edited = shown.update({
        changes: { from: shown.doc.length, insert: '!' },
      }).state;
      const parses = () =>
        parser.mock.calls.filter(([input]) => input === annotation).length;
      expect(parses()).toBe(1);
      const refreshed = edited.update({
        effects: configureNote.of({
          ...context,
          noteLinks: createNoteLinkIndex([{ ...target, title: 'Approach' }]),
        }),
      }).state;
      expect(parses()).toBe(2);
      const widget = refreshed.field(noteBlocks).decorations.iter().value
        ?.spec.widget;
      expect(widget.parts[1].text).toBe('Approach');
    } finally {
      parser.mockRestore();
    }
  });

  it('renders comment citations and note links as flat references', () => {
    const sources = new Map([['smith2021', sampleSources[0]]]);
    const index = createNoteLinkIndex([target]);
    const text = `Compare [@smith2021] with ${formatNoteLink(target)}.`;
    const parts = annotationParts(text, index, sources);
    expect(parts.map((part) => part.text)).toEqual([
      'Compare ',
      '(Smith, 2021)',
      ' with ',
      target.title,
      '.',
    ]);
    expect(parts[1].source?.id).toBe('src-1');
    expect(parts[3].note?.path).toBe(target.path);
    expect(parts.map((part) => part.from)).toEqual([
      0,
      8,
      20,
      26,
      text.length - 1,
    ]);
    for (const literal of [
      '`[@smith2021]`',
      '\\@smith2021',
      '[@smith2021](https://example.com)',
      '[@smith2021; @smith2021]',
      '[@smith2021, p. 3]',
      '![[hl:hl-1]]',
    ])
      expect(annotationText(literal, index, sources)).toBe(literal);
  });

  it('copies selected prose and live embeds together with a portable Markdown fallback', () => {
    const text = ['Start', token, 'End'].join('\n');
    const state = createNoteState(text).update({
      selection: { anchor: 0, head: text.length },
    }).state;
    const values = new Map<string, string>();
    const clipboard = {
      setData: (type: string, value: string) => values.set(type, value),
      getData: (type: string) => values.get(type),
    } as unknown as DataTransfer;
    const plain = copyHighlightEmbeds(
      state,
      state.field(noteBlocks).embeds,
      sampleSources,
      clipboard,
    );
    expect(plain).toContain('Start\n> Knowledge is situated in activity.');
    expect(plain).toContain('Key thesis\nEnd');
    expect(plain).not.toContain(token);
    expect(transferredMarkdown(clipboard, highlightIndex(sampleSources))).toBe(
      text,
    );
    expect(transferredMarkdown(clipboard, new Map())).toBeUndefined();
  });

  it('keeps embeds on their own lines and leaves the cursor in ordinary prose', () => {
    for (const [doc, from, to, result, blank] of [
      ['BeforeAfter', 6, 6, `Before\n${token}\nAfter`, false],
      ['    @smith    \nNext', 4, 10, `${token}\nNext`, true],
      ['Before\n', 7, 7, `Before\n${token}\n`, true],
      ['Before @smith', 7, 13, `Before \n${token}\n`, false],
    ] as const) {
      const state = createNoteState(doc);
      expect(emptyBlock(state, from, to)).toBe(blank);
      const next = state.update(
        highlightInsertion(state, from, to, token),
      ).state;
      expect(next.doc.toString()).toBe(result);
      expect(next.field(noteBlocks).embeds).toHaveLength(1);
      expect(next.selection.main.head).toBe(
        result.indexOf(token) + token.length + 1,
      );
    }
  });
});
