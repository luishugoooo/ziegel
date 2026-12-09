import { describe, expect, it } from 'bun:test';
import { toggleTabFocusMode } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import {
  indentListItem,
  indentNote,
  noteFormattingKeymap,
  outdentListItem,
} from '../src/renderer/src/components/notes/note-formatting';
import {
  editorDefaultKeymap,
  isPlainTabEvent,
  preventEditorTabEscape,
} from '../src/renderer/src/lib/codemirror/editor-tab';
import { noteMarkdown } from '../src/shared/note-math-syntax';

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

  it('removes toggleTabFocusMode from editorDefaultKeymap', () => {
    expect(
      editorDefaultKeymap.some(({ run }) => run === toggleTabFocusMode),
    ).toBe(false);
    expect(editorDefaultKeymap.length).toBeGreaterThan(0);
  });

  it('always prevents default on note Tab and Shift-Tab keybindings', () => {
    const tabBinding = noteFormattingKeymap.find(({ key }) => key === 'Tab');
    const shiftTabBinding = noteFormattingKeymap.find(
      ({ key }) => key === 'Shift-Tab',
    );
    expect(tabBinding?.preventDefault).toBe(true);
    expect(shiftTabBinding?.preventDefault).toBe(true);
  });

  it('indents paragraphs, empty lines, code blocks, lists, and quoted arrows with indentNote', () => {
    const empty = runNoteCommand('', { anchor: 0 }, indentNote);
    expect(empty.handled).toBe(true);
    expect(empty.state.doc.toString()).toBe('  ');
    expect(empty.state.selection.main.head).toBe(2);

    const paragraph = runNoteCommand('Hello world', { anchor: 0 }, indentNote);
    expect(paragraph.handled).toBe(true);
    expect(paragraph.state.doc.toString()).toBe('  Hello world');
    expect(paragraph.state.selection.main.head).toBe(2);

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

  it('clears tabFocusMode on Tab and prevents default only for events inside contentDOM', () => {
    class FakeNode {
      children: FakeNode[] = [];
      listeners = new Map<string, Set<(event: KeyboardEvent) => void>>();
      addEventListener(
        type: string,
        listener: (event: KeyboardEvent) => void,
        capture?: boolean,
      ) {
        const key = `${type}:${Boolean(capture)}`;
        const set = this.listeners.get(key) ?? new Set();
        set.add(listener);
        this.listeners.set(key, set);
      }
      removeEventListener(
        type: string,
        listener: (event: KeyboardEvent) => void,
        capture?: boolean,
      ) {
        this.listeners.get(`${type}:${Boolean(capture)}`)?.delete(listener);
      }
      contains(node: unknown): boolean {
        return (
          node === this || this.children.some((child) => child.contains(node))
        );
      }
      emit(type: string, capture: boolean, event: KeyboardEvent) {
        for (const listener of this.listeners.get(`${type}:${capture}`) ?? []) {
          listener(event);
        }
      }
    }

    const prevNode = globalThis.Node;
    // @ts-expect-error minimal Node stand-in for DOM containment check
    globalThis.Node = FakeNode;
    try {
      const dom = new FakeNode();
      const scrollDOM = new FakeNode();
      const contentDOM = new FakeNode();
      const insideContent = new FakeNode();
      const searchInput = new FakeNode();
      contentDOM.children.push(insideContent);
      scrollDOM.children.push(contentDOM);
      dom.children.push(scrollDOM, searchInput);

      const tabFocusCalls: Array<boolean | number | undefined> = [];
      const fakeView = {
        dom,
        scrollDOM,
        contentDOM,
        setTabFocusMode(to?: boolean | number) {
          tabFocusCalls.push(to);
        },
      } as unknown as EditorView;

      const plugin = preventEditorTabEscape.create(fakeView);

      const makeEvent = (
        target: FakeNode,
        overrides: Partial<KeyboardEvent> = {},
      ) => {
        let prevented = false;
        const event = {
          key: 'Tab',
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          isComposing: false,
          target,
          preventDefault() {
            prevented = true;
          },
          get defaultPrevented() {
            return prevented;
          },
        } as unknown as KeyboardEvent;
        Object.assign(event, overrides);
        return event;
      };

      // Plain Tab inside contentDOM clears tabFocusMode and prevents default
      const tabInside = makeEvent(insideContent);
      dom.emit('keydown', true, tabInside);
      scrollDOM.emit('keydown', false, tabInside);
      expect(tabFocusCalls).toEqual([false]);
      expect(tabInside.defaultPrevented).toBe(true);

      // Shift+Tab inside contentDOM also prevents default
      const shiftTabInside = makeEvent(contentDOM, { shiftKey: true });
      dom.emit('keydown', true, shiftTabInside);
      scrollDOM.emit('keydown', false, shiftTabInside);
      expect(tabFocusCalls).toEqual([false, false]);
      expect(shiftTabInside.defaultPrevented).toBe(true);

      // Ctrl+Tab is left alone for workbench tab cycling
      const ctrlTab = makeEvent(contentDOM, { ctrlKey: true });
      dom.emit('keydown', true, ctrlTab);
      scrollDOM.emit('keydown', false, ctrlTab);
      expect(tabFocusCalls).toEqual([false, false]);
      expect(ctrlTab.defaultPrevented).toBe(false);

      // Tab inside search panel (outside contentDOM) is NOT prevented
      const searchTab = makeEvent(searchInput);
      dom.emit('keydown', true, searchTab);
      scrollDOM.emit('keydown', false, searchTab);
      expect(searchTab.defaultPrevented).toBe(false);

      // destroy() detaches listeners cleanly
      plugin.destroy?.();
      expect(dom.listeners.get('keydown:true')?.size).toBe(0);
      expect(scrollDOM.listeners.get('keydown:false')?.size).toBe(0);
    } finally {
      globalThis.Node = prevNode;
    }
  });
});
