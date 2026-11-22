import {
  autocompletion,
  type Completion,
  closeCompletion,
  completionStatus,
  snippet,
  startCompletion,
} from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import {
  type EditorState,
  Prec,
  StateEffect,
  StateField,
} from '@codemirror/state';
import {
  EditorView,
  hoverTooltip,
  keymap,
  showTooltip,
  type Tooltip,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import { Marked } from 'marked';
import type {
  TypstDefinitionTarget,
  TypstPosition,
  TypstTextEdit,
} from '../../../../shared/ipc';
import { isMac } from '../../lib/platform';
import { citationContext, unresolvedReference } from './typst-language';
import { typstSnippetSource } from './typst-snippets';

export function lspPosition(state: EditorState, offset: number): TypstPosition {
  const line = state.doc.lineAt(offset);
  return { line: line.number - 1, character: offset - line.from };
}

export function lspOffset(state: EditorState, position: TypstPosition) {
  const line = state.doc.line(
    Math.max(1, Math.min(position.line + 1, state.doc.lines)),
  );
  return position.line >= state.doc.lines
    ? state.doc.length
    : line.from + Math.max(0, Math.min(position.character, line.length));
}

export function lspChanges(state: EditorState, edits: TypstTextEdit[]) {
  return state.changes(
    edits.map(({ range, newText }) => ({
      from: lspOffset(state, range.start),
      to: lspOffset(state, range.end),
      insert: newText.replace(/\r\n?/g, '\n'),
    })),
  );
}

export function completionSnippet(text: string) {
  // CM6 accepts numbered fields and defaults directly. Convert bare tab stops
  // and use the first choice when the server provides an LSP choice field.
  return text.replace(
    /\\([\\$}])|(\$\{\d+(?::[^{}\n]*)?\})|\$\{(\d+)\|([^|{}]*)\|\}|\$(\d+)|([{}])/g,
    (_match, escaped, field, choice, options, stop, brace) => {
      if (escaped) return escaped === '}' ? '\\}' : escaped;
      if (field) return field;
      if (choice) return `\${${choice}:${options.split(',')[0]}}`;
      if (stop) return `\${${stop}}`;
      return `\\${brace}`;
    },
  );
}

export function suppressLspCompletion(state: EditorState) {
  return citationContext(state) !== null;
}

const markdownRenderer = new Marked({
  async: false,
  renderer: {
    html: () => '',
    image: () => '',
    link({ tokens }) {
      return this.parser.parseInline(tokens);
    },
  },
});

function appendDocumentation(target: HTMLElement, markdown: string) {
  const parsed = new DOMParser().parseFromString(
    markdownRenderer.parse(markdown, { async: false }),
    'text/html',
  );
  const tags = new Set([
    'P',
    'PRE',
    'CODE',
    'EM',
    'STRONG',
    'UL',
    'OL',
    'LI',
    'BR',
    'BLOCKQUOTE',
  ]);
  const omitted = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'IMG', 'SVG', 'MATH']);
  function append(parent: Node, node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      parent.appendChild(document.createTextNode(node.textContent ?? ''));
      return;
    }
    if (!(node instanceof Element) || omitted.has(node.tagName.toUpperCase()))
      return;
    const element = tags.has(node.tagName)
      ? document.createElement(node.tagName.toLowerCase())
      : parent;
    if (element !== parent) parent.appendChild(element);
    for (const child of node.childNodes) append(element, child);
  }
  for (const child of parsed.body.childNodes) append(target, child);
}

function callContext(state: EditorState) {
  const head = state.selection.main.head;
  const from = Math.max(0, head - 4000);
  const ignored = new Set([
    'lineComment',
    'blockComment',
    'string',
    'string.special',
  ]);
  const stack: { token: string; pos: number }[] = [];
  const closing: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  const tree = syntaxTree(state);
  for (const match of state.sliceDoc(from, head).matchAll(/[()[\]{}]/g)) {
    const token = match[0];
    const pos = from + match.index;
    if (ignored.has(tree.resolveInner(pos, 1).name)) continue;
    if (closing[token]) {
      if (stack.at(-1)?.token === closing[token]) stack.pop();
    } else stack.push({ token, pos });
  }
  const open = stack.at(-1);
  return open?.token === '(' && /[\w-]\s*$/.test(state.sliceDoc(from, open.pos))
    ? open.pos
    : null;
}

const setSignature = StateEffect.define<Tooltip | null>();
const signature = StateField.define<Tooltip | null>({
  create: () => null,
  update(value, transaction) {
    const effect = transaction.effects.find((effect) =>
      effect.is(setSignature),
    );
    return effect
      ? effect.value
      : transaction.docChanged || transaction.selection
        ? null
        : value;
  },
  provide: (field) => showTooltip.from(field),
});

interface LspOptions {
  path: string;
  synced: () => Promise<boolean>;
  onDefinition: (result: TypstDefinitionTarget) => void;
}

export function typstLsp({ path, synced, onDefinition }: LspOptions) {
  const api = window.maple.typst;

  async function goToDefinition(view: EditorView, pos: number) {
    const { doc } = view.state;
    try {
      if (!(await synced()) || view.state.doc !== doc) return;
      const result = await api.lspDefinition(
        path,
        lspPosition(view.state, Math.min(pos, view.state.doc.length)),
      );
      if (result && view.dom.isConnected && view.state.doc === doc)
        onDefinition(result);
    } catch (error) {
      console.error(error);
    }
  }

  const signatureUpdates = ViewPlugin.fromClass(
    class {
      private timer?: ReturnType<typeof setTimeout>;
      private request = 0;

      update({
        view,
        state,
        docChanged,
        selectionSet,
        focusChanged,
      }: ViewUpdate) {
        if (!docChanged && !selectionSet && !focusChanged) return;
        this.cancel();
        if (suppressLspCompletion(state) && completionStatus(state)) {
          queueMicrotask(() => {
            if (view.dom.isConnected && suppressLspCompletion(view.state))
              closeCompletion(view);
          });
        }
        if (!view.hasFocus) {
          queueMicrotask(() => {
            if (view.dom.isConnected && !view.hasFocus) dismissSignature(view);
          });
          return;
        }
        if (suppressLspCompletion(state) || callContext(state) === null) return;
        const pos = state.selection.main.head;
        const previous = state.sliceDoc(Math.max(0, pos - 1), pos);
        const request = this.request;
        this.timer = setTimeout(async () => {
          try {
            if (!(await synced()) || request !== this.request) return;
            const help = await api.lspSignatureHelp(
              path,
              lspPosition(state, pos),
              docChanged && ['(', ','].includes(previous)
                ? previous
                : undefined,
            );
            const active = help?.signatures[help.activeSignature ?? 0];
            if (request !== this.request || !active) return;
            const parameter =
              active.parameters?.[
                active.activeParameter ?? help?.activeParameter ?? 0
              ]?.label;
            view.dispatch({
              effects: setSignature.of({
                pos,
                above: true,
                strictSide: true,
                create() {
                  const dom = document.createElement('div');
                  dom.className = 'typst-lsp-tooltip typst-signature';
                  const start =
                    typeof parameter === 'string'
                      ? active.label.indexOf(
                          parameter,
                          active.label.indexOf('(') + 1,
                        )
                      : (parameter?.[0] ?? -1);
                  const end =
                    typeof parameter === 'string'
                      ? start + parameter.length
                      : (parameter?.[1] ?? start);
                  if (start < 0) dom.textContent = active.label;
                  else {
                    const bold = document.createElement('strong');
                    bold.textContent = active.label.slice(start, end);
                    dom.append(
                      active.label.slice(0, start),
                      bold,
                      active.label.slice(end),
                    );
                  }
                  return { dom };
                },
              }),
            });
          } catch (error) {
            console.error(error);
          }
        }, 60);
      }

      cancel() {
        clearTimeout(this.timer);
        this.request++;
      }

      destroy() {
        this.cancel();
      }
    },
  );

  return [
    autocompletion({
      icons: false,
      override: [
        typstSnippetSource,
        async (context) => {
          if (suppressLspCompletion(context.state)) return null;
          const word = context.matchBefore(/[\w-]+/);
          const previous = context.state.sliceDoc(
            Math.max(0, context.pos - 1),
            context.pos,
          );
          const trigger =
            !context.explicit && /[.#:(,]/.test(previous)
              ? previous
              : undefined;
          if (!word && !trigger && !context.explicit) return null;
          context.addEventListener('abort', () => {}, { onDocChange: true });
          try {
            if (!(await synced()) || context.aborted) return null;
            const items = await api.lspComplete(
              path,
              lspPosition(context.state, context.pos),
              trigger,
            );
            if (context.aborted || !items.length) return null;
            const from = word?.from ?? context.pos;
            const options: Completion[] = items.map((item) => {
              const text =
                item.textEdit?.newText ?? item.insertText ?? item.label;
              const range = item.textEdit?.range;
              const applySnippet =
                item.insertTextFormat === 2
                  ? snippet(completionSnippet(text))
                  : null;
              return {
                label: item.filterText || item.label,
                displayLabel: item.label,
                detail: item.detail,
                info: item.documentation
                  ? () => {
                      const dom = document.createElement('div');
                      dom.className = 'typst-lsp-tooltip';
                      appendDocumentation(dom, item.documentation ?? '');
                      return dom;
                    }
                  : undefined,
                apply(view, completion, start, end) {
                  const unchanged = view.state.doc === context.state.doc;
                  const left =
                    range && unchanged
                      ? lspOffset(context.state, range.start)
                      : start;
                  const right =
                    range && unchanged
                      ? lspOffset(context.state, range.end)
                      : end;
                  if (applySnippet) applySnippet(view, completion, left, right);
                  else
                    view.dispatch({
                      changes: { from: left, to: right, insert: text },
                      selection: {
                        anchor: left + text.replace(/\r\n?/g, '\n').length,
                      },
                      userEvent: 'input.complete',
                    });
                },
              };
            });
            return { from, options, validFor: /^[\w-]*$/ };
          } catch (error) {
            console.error(error);
            return null;
          }
        },
      ],
    }),
    hoverTooltip(async (view, pos, side) => {
      const { doc } = view.state;
      const reference = unresolvedReference(view.state, pos, side);
      const result = await synced()
        .then((ok) =>
          ok && doc === view.state.doc
            ? api.lspHover(path, lspPosition(view.state, pos))
            : null,
        )
        .catch(() => null);
      if (doc !== view.state.doc || (!result?.contents && !reference))
        return null;
      const range = result?.range;
      return {
        pos:
          reference?.from ?? (range ? lspOffset(view.state, range.start) : pos),
        end:
          reference?.to ??
          (range ? lspOffset(view.state, range.end) : undefined),
        above: true,
        create() {
          const dom = document.createElement('div');
          dom.className = 'typst-lsp-tooltip';
          if (result?.contents) appendDocumentation(dom, result.contents);
          if (reference) {
            const row = dom.appendChild(document.createElement('div'));
            row.className = 'typst-reference-tooltip';
            row.textContent = `Unresolved reference @${reference.key}`;
            if (reference.addSource) {
              const button = row.appendChild(document.createElement('button'));
              button.type = 'button';
              button.textContent = 'Add source…';
              button.addEventListener('click', reference.addSource);
            }
          }
          return { dom };
        },
      };
    }),
    signature,
    signatureUpdates,
    Prec.high(
      keymap.of([
        {
          key: 'F12',
          preventDefault: true,
          run: (view) => {
            void goToDefinition(view, view.state.selection.main.head);
            return true;
          },
        },
        {
          key: 'Escape',
          run: (view) => {
            view.plugin(signatureUpdates)?.cancel();
            return dismissSignature(view);
          },
        },
      ]),
    ),
    EditorView.domEventHandlers({
      keydown(event, view) {
        // Match the physical Space key even when the layout reports a different character.
        if (
          event.code !== 'Space' ||
          !event.ctrlKey ||
          event.altKey ||
          event.metaKey ||
          event.shiftKey
        )
          return false;
        return startCompletion(view);
      },
      mousedown(event, view) {
        if (event.button !== 0 || !(isMac ? event.metaKey : event.ctrlKey))
          return false;
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos == null) return false;
        event.preventDefault();
        void goToDefinition(view, pos);
        return true;
      },
    }),
  ];
}

function dismissSignature(view: EditorView) {
  const visible = view.state.field(signature) !== null;
  if (visible) view.dispatch({ effects: setSignature.of(null) });
  return visible;
}
