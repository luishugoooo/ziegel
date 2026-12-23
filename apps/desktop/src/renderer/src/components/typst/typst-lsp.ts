import {
  autocompletion,
  type Completion,
  closeCompletion,
  completionStatus,
  pickedCompletion,
  snippet,
  startCompletion,
} from '@codemirror/autocomplete';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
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
import { matchRanges } from '@ziegel/editor/citations';
import { isMac } from '@ziegel/editor/core';
import {
  citationContext,
  citationLocatorAt,
  isTypstOpaque,
  typstSnippetSource,
  unresolvedReference,
} from '@ziegel/editor/typst';
import { Marked } from 'marked';
import type {
  TypstCompletionItem,
  TypstDefinitionTarget,
  TypstPosition,
  TypstTextEdit,
} from '../../../../shared/ipc';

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
  const parts: (string | { index: string; value: string })[] = [];
  let offset = 0;
  function parse(untilBrace = false): string {
    let value = '';
    while (offset < text.length) {
      const char = text[offset++];
      if (char === '}' && untilBrace) return value;
      const next = text[offset];
      if (char === '\\' && next && '\\$},|'.includes(next)) {
        value += next;
        offset++;
      } else if (char === '$') {
        const field = /^(?:\{(\d+)([:|}])|(\d+))/.exec(text.slice(offset));
        if (!field) {
          value += char;
          continue;
        }
        offset += field[0].length;
        const index = field[1] ?? field[3];
        let fallback = '';
        if (field[2] === ':') fallback = parse(true);
        if (field[2] === '|') {
          const choice = /^((?:\\.|[^|])*)\|\}/.exec(text.slice(offset));
          if (choice) {
            fallback =
              /^(?:\\.|[^,])*/
                .exec(choice[1])?.[0]
                .replace(/\\([\\,|])/g, '$1') ?? '';
            offset += choice[0].length;
          }
        }
        if (untilBrace) value += fallback;
        else {
          parts.push(value, { index, value: fallback });
          value = '';
        }
      } else if (char === '{' && untilBrace) {
        value += `{${parse(true)}}`;
      } else value += char;
    }
    return value;
  }
  parts.push(parse());
  const braces = /[{}]/g;
  // CodeMirror accepts escaped braces in named fields. Numbered fields with
  // brace defaults use that form, which orders them by their position.
  const named = parts.some(
    (part) => typeof part !== 'string' && /[{}]/.test(part.value),
  );
  return parts
    .map((part) => {
      if (typeof part === 'string') return part.replace(braces, '\\$&');
      if (named) return `\${${part.value.replace(braces, '\\$&')}}`;
      return `\${${part.index}${part.value ? `:${part.value}` : ''}}`;
    })
    .join('');
}

const completionKinds =
  ' text method function function property variable class type namespace property text constant type keyword text constant text text namespace constant constant type text operator type'.split(
    ' ',
  );

export function rankCompletions(items: TypstCompletionItem[]) {
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...items]
    .sort(
      (a, b) =>
        Number(Boolean(b.preselect)) - Number(Boolean(a.preselect)) ||
        compare(a.sortText ?? a.label, b.sortText ?? b.label) ||
        compare(a.label, b.label),
    )
    .map((item, index) => ({
      item,
      type: completionKinds[item.kind ?? 0] || 'text',
      boost: Math.max(-99, 99 - index),
    }));
}

export function completionRange(
  original: EditorState,
  current: EditorState,
  range: TypstTextEdit['range'] | undefined,
  from: number,
  pos: number,
  start: number,
  end: number,
) {
  if (!range) return { from: start, to: end };
  const left = lspOffset(original, range.start);
  const right = lspOffset(original, range.end);
  if (original.doc === current.doc) return { from: left, to: right };
  const adjustedStart = Math.max(0, Math.min(end, start + left - from));
  const adjustedEnd = right < pos ? start + right - from : end + right - pos;
  return {
    from: adjustedStart,
    to: Math.max(adjustedStart, Math.min(current.doc.length, adjustedEnd)),
  };
}

export function suppressLspCompletion(state: EditorState) {
  return citationContext(state) !== null;
}

const markdownRenderer = new Marked({
  async: false,
  renderer: {
    html: () => '',
    image: () => '',
    heading({ tokens }) {
      return `<div class="typst-doc-heading">${this.parser.parseInline(tokens)}</div>\n`;
    },
    link({ tokens }) {
      return this.parser.parseInline(tokens);
    },
  },
});

export function renderDocumentation(markdown: string) {
  return markdownRenderer.parse(markdown, { async: false });
}

const allowedDocTags = new Set([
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
  'HR',
  'TABLE',
  'THEAD',
  'TBODY',
  'TR',
  'TH',
  'TD',
]);
const omittedDocTags = new Set([
  'SCRIPT',
  'STYLE',
  'IFRAME',
  'IMG',
  'SVG',
  'MATH',
]);

function appendDocumentation(target: HTMLElement, markdown: string) {
  const parsed = new DOMParser().parseFromString(
    renderDocumentation(markdown),
    'text/html',
  );
  function append(parent: Node, node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      parent.appendChild(document.createTextNode(node.textContent ?? ''));
      return;
    }
    if (
      !(node instanceof Element) ||
      omittedDocTags.has(node.tagName.toUpperCase())
    )
      return;
    const heading =
      node.tagName === 'DIV' && node.className === 'typst-doc-heading';
    const element = heading
      ? document.createElement('div')
      : allowedDocTags.has(node.tagName)
        ? document.createElement(node.tagName.toLowerCase())
        : parent;
    if (heading && element instanceof HTMLElement)
      element.className = 'typst-doc-heading';
    if (element !== parent) parent.appendChild(element);
    for (const child of node.childNodes) append(element, child);
  }
  for (const child of parsed.body.childNodes) append(target, child);
}

export function callContext(state: EditorState) {
  const head = state.selection.main.head;
  const from = Math.max(0, head - 4000);
  const stack: { token: string; pos: number; call: boolean }[] = [];
  const closing: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  const tree = ensureSyntaxTree(state, head, 10) ?? syntaxTree(state);
  for (const match of state.sliceDoc(from, head).matchAll(/[()[\]{}]/g)) {
    const token = match[0];
    const pos = from + match.index;
    const node = tree.resolveInner(pos, 1);
    if (
      node.name !== 'punctuation_bracket' &&
      node.name !== 'punctuation_operator'
    )
      continue;
    if (closing[token]) {
      if (stack.at(-1)?.token === closing[token]) stack.pop();
    } else
      stack.push({ token, pos, call: node.name === 'punctuation_operator' });
  }
  const open = stack.at(-1);
  return open?.call ? open.pos : null;
}

export function signatureParameterRange(
  label: string,
  parameter?: string | [number, number],
) {
  if (typeof parameter !== 'string') return parameter;
  let depth = 0;
  for (const { 0: token, index } of label.matchAll(
    /"(?:\\.|[^"\\])*"|[()[\]{},]/g,
  )) {
    if ((token === '(' && depth === 0) || (token === ',' && depth === 1)) {
      const start =
        index + 1 + (label.slice(index + 1).match(/^\s*/)?.[0].length ?? 0);
      const end = start + parameter.length;
      if (
        label.startsWith(parameter, start) &&
        (!/[\w-]$/.test(parameter) || !/[\w-]/.test(label.charAt(end)))
      )
        return [start, end] as const;
    }
    if (token === '(' || token === '[' || token === '{') depth++;
    if (token === ')' || token === ']' || token === '}') depth--;
  }
  return undefined;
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
  path: string | (() => string);
  synced: () => Promise<boolean>;
  openCitation: (citekey: string, locator: string) => Promise<boolean>;
  onDefinition: (result: TypstDefinitionTarget, clicked: boolean) => void;
}

export function typstLsp({
  path,
  synced,
  openCitation,
  onDefinition,
}: LspOptions) {
  const api = window.ziegel.typst;
  const currentPath = () => (typeof path === 'function' ? path() : path);

  async function goToDefinition(
    view: EditorView,
    pos: number,
    clicked = false,
  ) {
    const { doc } = view.state;
    const citation = clicked ? citationLocatorAt(view.state, pos) : null;
    try {
      if (citation && (await openCitation(citation.citekey, citation.locator)))
        return;
      if (!(await synced()) || view.state.doc !== doc) return;
      const result = await api.lspDefinition(
        currentPath(),
        lspPosition(view.state, citation?.position ?? pos),
      );
      if (result && view.dom.isConnected && view.state.doc === doc)
        onDefinition(result, clicked);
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
              currentPath(),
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
              ];
            view.dispatch({
              effects: setSignature.of({
                pos,
                above: true,
                strictSide: true,
                create() {
                  const dom = document.createElement('div');
                  dom.className = 'typst-lsp-tooltip typst-signature';
                  const range = signatureParameterRange(
                    active.label,
                    parameter?.label,
                  );
                  const line = dom.appendChild(document.createElement('div'));
                  line.className = 'typst-signature-label';
                  if (!range) line.textContent = active.label;
                  else {
                    const [start, end] = range;
                    const bold = document.createElement('strong');
                    bold.textContent = active.label.slice(start, end);
                    line.append(
                      active.label.slice(0, start),
                      bold,
                      active.label.slice(end),
                    );
                  }
                  const documentation = [
                    ...new Set([
                      parameter?.documentation,
                      active.documentation,
                    ]),
                  ]
                    .filter(Boolean)
                    .join('\n\n');
                  if (documentation) {
                    const detail = dom.appendChild(
                      document.createElement('div'),
                    );
                    detail.className = 'typst-signature-doc';
                    appendDocumentation(detail, documentation);
                  }
                  return {
                    dom,
                    mount() {
                      const bold = line.querySelector('strong');
                      if (bold)
                        line.scrollTop = Math.max(
                          0,
                          bold.offsetTop -
                            line.offsetTop -
                            line.clientHeight / 2,
                        );
                    },
                  };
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
          if (
            suppressLspCompletion(context.state) ||
            (context.pos > 0 && isTypstOpaque(context.state, context.pos, -1))
          )
            return null;
          const word = context.matchBefore(/[\p{L}\p{N}_-]+/u);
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
              currentPath(),
              lspPosition(context.state, context.pos),
              trigger,
            );
            if (context.aborted || !items.length) return null;
            const from = word?.from ?? context.pos;
            const options: Completion[] = rankCompletions(items).map(
              ({ item, type, boost }) => {
                const text =
                  item.textEdit?.newText ?? item.insertText ?? item.label;
                const range = item.textEdit?.range;
                const applySnippet =
                  item.insertTextFormat === 2
                    ? snippet(completionSnippet(text))
                    : null;
                return {
                  label: item.filterText || item.label,
                  type,
                  boost,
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
                    const { from: left, to: right } = completionRange(
                      context.state,
                      view.state,
                      range,
                      from,
                      context.pos,
                      start,
                      end,
                    );
                    if (applySnippet)
                      applySnippet(view, completion, left, right);
                    else
                      view.dispatch({
                        changes: { from: left, to: right, insert: text },
                        selection: {
                          anchor: left + text.replace(/\r\n?/g, '\n').length,
                        },
                        userEvent: 'input.complete',
                        annotations: pickedCompletion.of(completion),
                      });
                  },
                };
              },
            );
            const matchFor = (query: string) => (option: Completion) =>
              matchRanges(query, option.displayLabel ?? option.label).flatMap(
                ({ from, to }) => [from, to],
              );
            return {
              from,
              options,
              filter: false,
              getMatch: matchFor(word?.text ?? ''),
              update(result, start, end, next) {
                const query = next.state.sliceDoc(start, end);
                if (!/^[\p{L}\p{N}_-]*$/u.test(query)) return null;
                const matches = query
                  ? options.filter(
                      (option) => matchRanges(query, option.label).length,
                    )
                  : options;
                return matches.length
                  ? {
                      ...result,
                      from: start,
                      to: end,
                      options: matches,
                      getMatch: matchFor(query),
                    }
                  : null;
              },
            };
          } catch (error) {
            console.error(error);
            return null;
          }
        },
      ],
    }),
    hoverTooltip(async (view, pos, side) => {
      const { doc } = view.state;
      const result = await synced()
        .then((ok) =>
          ok && doc === view.state.doc
            ? api.lspHover(currentPath(), lspPosition(view.state, pos))
            : null,
        )
        .catch(() => null);
      if (doc !== view.state.doc) return null;
      const contents = result?.contents.trim();
      const reference = contents
        ? null
        : unresolvedReference(view.state, pos, side);
      if (!contents && !reference) return null;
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
          if (contents) appendDocumentation(dom, contents);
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
        void goToDefinition(view, pos, true);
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
