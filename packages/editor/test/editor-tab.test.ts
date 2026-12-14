import { describe, expect, it } from 'bun:test';
import { toggleTabFocusMode } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { editorDefaultKeymap, isPlainTabEvent } from '@ziegel/editor/core';
import {
  indentListItem,
  indentNote,
  noteFormattingKeymap,
  outdentListItem,
} from '@ziegel/editor/markdown';
import { noteMarkdown } from '@ziegel/editor/markdown/syntax';

function runNoteCommand(
  doc: string,
  selection: { anchor: number; head?: number },
  command: (view: EditorView) => boolean,
  readOnly = false,
) {
  let state = EditorState.create({
    doc,
    selection,
    extensions: [
      noteMarkdown,
      ...(readOnly ? [EditorState.readOnly.of(true)] : []),
    ],
  });
  syntaxTree(state);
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
}

describe('editor Tab containment', () => {
  it('matches only plain Tab and Shift+Tab events', () => {
    const base = {
      key: 'Tab',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      isComposing: false,
    };
    expect(isPlainTabEvent(base)).toBe(true);
    expect(isPlainTabEvent({ ...base, ctrlKey: true })).toBe(false);
    expect(isPlainTabEvent({ ...base, metaKey: true })).toBe(false);
    expect(isPlainTabEvent({ ...base, altKey: true })).toBe(false);
    expect(isPlainTabEvent({ ...base, isComposing: true })).toBe(false);
    expect(isPlainTabEvent({ ...base, key: 'Enter' })).toBe(false);
  });

  it('keeps toggleTabFocusMode in editorDefaultKeymap', () => {
    expect(
      editorDefaultKeymap.some(({ run }) => run === toggleTabFocusMode),
    ).toBe(true);
    expect(editorDefaultKeymap.length).toBeGreaterThan(0);
  });

  it('permits focus movement on unhandled note Tab and Shift-Tab keybindings', () => {
    const tabBinding = noteFormattingKeymap.find(({ key }) => key === 'Tab');
    const shiftTabBinding = noteFormattingKeymap.find(
      ({ key }) => key === 'Shift-Tab',
    );
    expect(tabBinding?.preventDefault).toBeFalsy();
    expect(shiftTabBinding?.preventDefault).toBeFalsy();
  });

  it('leaves unselected prose alone and indents code blocks, lists, and quoted arrows with indentNote', () => {
    const empty = runNoteCommand('', { anchor: 0 }, indentNote);
    expect(empty.handled).toBe(false);
    expect(empty.state.doc.toString()).toBe('');
    expect(empty.state.selection.main.head).toBe(0);

    const paragraph = runNoteCommand('Hello world', { anchor: 0 }, indentNote);
    expect(paragraph.handled).toBe(false);
    expect(paragraph.state.doc.toString()).toBe('Hello world');
    expect(paragraph.state.selection.main.head).toBe(0);

    const code = runNoteCommand(
      '```ts\nconst x = 1;\n```',
      { anchor: 6 },
      indentNote,
    );
    expect(code.handled).toBe(true);
    expect(code.state.doc.toString()).toBe('```ts\n  const x = 1;\n```');

    const quotedArrow = runNoteCommand(
      '> -> Quoted',
      { anchor: 6 },
      indentNote,
    );
    expect(quotedArrow.handled).toBe(true);
    expect(quotedArrow.state.doc.toString()).toBe('>   -> Quoted');

    const mixed = runNoteCommand(
      '- item\ncontinuation\n> -> quoted',
      { anchor: 0, head: '- item\ncontinuation\n> -> quoted'.length },
      indentNote,
    );
    expect(mixed.handled).toBe(true);
    expect(mixed.state.doc.toString()).toBe(
      '  - item\n  continuation\n>   -> quoted',
    );
  });

  it('respects readOnly in indent and outdent commands', () => {
    const roIndent = runNoteCommand('Hello', { anchor: 0 }, indentNote, true);
    expect(roIndent.handled).toBe(false);
    expect(roIndent.state.doc.toString()).toBe('Hello');

    const roListIndent = runNoteCommand(
      '- item',
      { anchor: 2 },
      indentListItem,
      true,
    );
    expect(roListIndent.handled).toBe(false);
    expect(roListIndent.state.doc.toString()).toBe('- item');

    const roOutdent = runNoteCommand(
      '  - item',
      { anchor: 4 },
      outdentListItem,
      true,
    );
    expect(roOutdent.handled).toBe(false);
    expect(roOutdent.state.doc.toString()).toBe('  - item');
  });
});
