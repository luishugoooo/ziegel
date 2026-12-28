import {
  type EditorState,
  Prec,
  StateEffect,
  StateField,
  type Text,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  showTooltip,
  type Tooltip,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import type { ProseMode } from './prose';
import {
  checkProseWithStatus,
  type ProofreaderBackend,
  type WritingIssue,
  type WritingIssueKind,
} from './spellcheck';

export interface WritingContext {
  mode: ProseMode;
  docId: string;
  language?: string | null;
  enabled: boolean;
  revision: number;
  dictionaryWords: ReadonlySet<string>;
  academicWords: ReadonlySet<string>;
  ignoredWords: ReadonlySet<string>;
  backend?: ProofreaderBackend | null;
  onAddWord?: (word: string) => void;
  onAddWorkspaceWord?: (word: string) => void;
  onIgnoreWord?: (word: string) => void;
}

interface DismissedIssue {
  kind: WritingIssueKind;
  rule: string;
  from: number;
  to: number;
  word: string;
}

interface WritingState {
  context: WritingContext;
  issues: WritingIssue[];
  decorations: DecorationSet;
  dismissed: DismissedIssue[];
}

export interface WritingReport {
  issues: readonly WritingIssue[];
  doc: Text;
  status: 'checking' | 'ready' | 'unavailable';
  open: (issue: WritingIssue) => void;
}

interface MenuAction {
  label: string;
  emphasis?: boolean;
  separatorBefore?: boolean;
  disabled?: boolean;
  run: (view: EditorView) => void;
}

interface WritingMenuState {
  docId: string;
  language: string | null;
  issue: WritingIssue;
  header?: string;
  actions: MenuAction[];
  selected: number;
}

export const setWritingContext = StateEffect.define<WritingContext>();
const setWritingIssues = StateEffect.define<WritingIssue[]>();
const dismissWritingIssue = StateEffect.define<DismissedIssue>();
const setWritingMenu = StateEffect.define<WritingMenuState | null>();
const moveWritingMenu = StateEffect.define<number>();

const issueKey = (
  issue: Pick<DismissedIssue, 'kind' | 'rule' | 'from' | 'to' | 'word'>,
) => `${issue.kind}:${issue.rule}:${issue.from}:${issue.to}:${issue.word}`;

function decorationClass(issue: WritingIssue): string {
  if (issue.kind === 'spelling') return 'ziegel-spell-error';
  if (issue.kind === 'style') return 'ziegel-style-issue';
  return 'ziegel-writing-issue';
}

function buildDecorations(issues: readonly WritingIssue[]): DecorationSet {
  if (!issues.length) return Decoration.none;
  return Decoration.set(
    issues
      .filter((issue) => issue.to > issue.from)
      .map((issue) =>
        Decoration.mark({
          class: decorationClass(issue),
          attributes: {
            'data-writing-issue': issue.kind,
            'data-writing-rule': issue.rule,
            title: issue.message,
          },
        }).range(issue.from, issue.to),
      ),
    true,
  );
}

function replaceAction(
  issue: WritingIssue,
  label: string,
  insert: string,
): MenuAction {
  return {
    label,
    emphasis: true,
    run: (view) => {
      if (
        view.state.readOnly ||
        issue.to > view.state.doc.length ||
        view.state.sliceDoc(issue.from, issue.to) !== issue.word
      ) {
        view.dispatch({ effects: setWritingMenu.of(null) });
        return;
      }
      view.dispatch({
        changes: { from: issue.from, to: issue.to, insert },
        selection: { anchor: issue.from + insert.length },
        effects: setWritingMenu.of(null),
        userEvent: 'input.complete',
      });
      view.focus();
    },
  };
}

export function suggestionLabel(
  issue: WritingIssue,
  replacement: string,
): string {
  if (replacement === '') return 'Delete';
  if (issue.kind === 'spelling') return replacement;
  if (/^\s|\s$/.test(replacement)) return `Replace with “${replacement}”`;
  return replacement;
}

function buildMenu(
  state: EditorState,
  context: WritingContext,
  issue: WritingIssue,
): WritingMenuState {
  const actions: MenuAction[] = [];
  const canEdit = !state.readOnly;
  const suggestions = issue.suggestions
    .filter((s) => s !== issue.word)
    .slice(0, 5);
  const docId = context.docId;
  const language = context.language ?? null;

  if (issue.kind === 'spelling') {
    if (canEdit) {
      if (suggestions.length) {
        for (const suggestion of suggestions) {
          actions.push(
            replaceAction(
              issue,
              suggestionLabel(issue, suggestion),
              suggestion,
            ),
          );
        }
      } else {
        actions.push({
          label: 'No suggestions',
          disabled: true,
          run: () => {},
        });
      }
    }

    const wordActions = [
      ['Ignore in this document', context.onIgnoreWord],
      ['Add to workspace dictionary', context.onAddWorkspaceWord],
      ['Add to personal dictionary', context.onAddWord],
    ] as const;
    let separatorBefore = actions.length > 0;
    for (const [label, apply] of wordActions) {
      if (!apply) continue;
      actions.push({
        label,
        separatorBefore,
        run: (view) => {
          view.dispatch({ effects: setWritingMenu.of(null) });
          apply(issue.word);
          view.focus();
        },
      });
      separatorBefore = false;
    }
    return {
      docId,
      language,
      issue,
      actions,
      selected: Math.max(
        actions.findIndex((a) => !a.disabled),
        0,
      ),
    };
  }

  if (canEdit) {
    for (const suggestion of suggestions) {
      actions.push(
        replaceAction(issue, suggestionLabel(issue, suggestion), suggestion),
      );
    }
  }
  const dismissedEntry: DismissedIssue = {
    kind: issue.kind,
    rule: issue.rule,
    from: issue.from,
    to: issue.to,
    word: issue.word,
  };
  actions.push({
    label: 'Ignore',
    separatorBefore: actions.length > 0,
    run: (view) => {
      view.dispatch({
        effects: [
          dismissWritingIssue.of(dismissedEntry),
          setWritingMenu.of(null),
        ],
      });
      view.focus();
    },
  });
  return {
    docId,
    language,
    issue,
    header: issue.message,
    actions,
    selected: Math.max(
      actions.findIndex((a) => !a.disabled),
      0,
    ),
  };
}

function nextSelectable(
  actions: readonly MenuAction[],
  current: number,
  delta: number,
): number {
  for (let step = 1; step <= actions.length; step++) {
    const idx = (current + delta * step + actions.length * 10) % actions.length;
    if (!actions[idx].disabled) return idx;
  }
  return current;
}

function renderMenuTooltip(menu: WritingMenuState): Tooltip {
  return {
    pos: menu.issue.from,
    end: menu.issue.to,
    above: false,
    strictSide: false,
    create(view) {
      const dom = document.createElement('div');
      dom.className = 'ziegel-writing-menu';
      dom.setAttribute('role', 'menu');
      dom.addEventListener('mousedown', (e) => e.preventDefault());

      const render = (current: WritingMenuState) => {
        dom.replaceChildren();
        if (current.header) {
          const el = document.createElement('div');
          el.className = 'ziegel-writing-menu-header';
          el.textContent = current.header;
          dom.append(el);
        }
        current.actions.forEach((action, index) => {
          if (action.separatorBefore) {
            const sep = document.createElement('div');
            sep.className = 'ziegel-writing-menu-sep';
            dom.append(sep);
          }
          if (action.disabled) {
            const empty = document.createElement('div');
            empty.className = 'ziegel-writing-menu-empty';
            empty.textContent = action.label;
            dom.append(empty);
            return;
          }
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.setAttribute('role', 'menuitem');
          btn.className = action.emphasis
            ? 'ziegel-writing-menu-item is-emphasis'
            : 'ziegel-writing-menu-item';
          if (index === current.selected) btn.dataset.selected = 'true';
          btn.textContent = action.label;
          btn.addEventListener('pointerenter', () => {
            const latest = view.state.field(writingMenuField);
            if (latest && latest.selected !== index) {
              view.dispatch({
                effects: setWritingMenu.of({ ...latest, selected: index }),
              });
            }
          });
          btn.addEventListener('click', () => action.run(view));
          dom.append(btn);
        });
      };

      render(menu);
      return {
        dom,
        update(update) {
          const next = update.state.field(writingMenuField);
          if (next) render(next);
        },
      };
    },
  };
}

const writingMenuField = StateField.define<WritingMenuState | null>({
  create: () => null,
  update(value, tr) {
    if (tr.docChanged) return null;
    let next = value;
    for (const effect of tr.effects) {
      if (effect.is(setWritingMenu)) {
        next = effect.value;
      } else if (effect.is(moveWritingMenu) && next?.actions.length) {
        next = {
          ...next,
          selected: nextSelectable(next.actions, next.selected, effect.value),
        };
      } else if (effect.is(setWritingContext)) {
        if (
          next &&
          (!effect.value.enabled ||
            effect.value.docId !== next.docId ||
            (effect.value.language ?? null) !== next.language)
        ) {
          next = null;
        }
      } else if (effect.is(setWritingIssues)) {
        if (next) {
          const activeKey = issueKey(next.issue);
          if (!effect.value.some((item) => issueKey(item) === activeKey)) {
            next = null;
          }
        }
      }
    }
    return next;
  },
  provide: (field) =>
    showTooltip.from(field, (value) =>
      value ? renderMenuTooltip(value) : null,
    ),
});

function sameStringSet(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const entry of a) {
    if (!b.has(entry)) return false;
  }
  return true;
}

function sameWritingContext(a: WritingContext, b: WritingContext): boolean {
  return (
    a === b ||
    (a.mode === b.mode &&
      a.enabled === b.enabled &&
      a.revision === b.revision &&
      a.docId === b.docId &&
      a.backend === b.backend &&
      (a.language ?? null) === (b.language ?? null) &&
      sameStringSet(a.dictionaryWords, b.dictionaryWords) &&
      sameStringSet(a.academicWords, b.academicWords) &&
      sameStringSet(a.ignoredWords, b.ignoredWords))
  );
}

export function writingExtensions(
  mode: ProseMode,
  onReport?: (report: WritingReport) => void,
) {
  const stateField = StateField.define<WritingState>({
    create: () => ({
      context: {
        mode,
        docId: '',
        language: null,
        enabled: false,
        revision: 0,
        dictionaryWords: new Set(),
        academicWords: new Set(),
        ignoredWords: new Set(),
      },
      issues: [],
      decorations: Decoration.none,
      dismissed: [],
    }),
    update(value, tr) {
      let { context, issues, decorations, dismissed } = value;
      let rebuild = false;

      if (tr.docChanged) {
        const changed: Array<[number, number]> = [];
        if (issues.length || dismissed.length) {
          tr.changes.iterChangedRanges((fromA, toA) => {
            changed.push([fromA, toA]);
          });
        }
        if (issues.length) {
          let dropped = false;
          issues = issues
            .filter((issue) => {
              const touched = changed.some(
                ([fromA, toA]) => fromA <= issue.to && toA >= issue.from,
              );
              if (touched) dropped = true;
              return !touched;
            })
            .map((issue) => ({
              ...issue,
              from: tr.changes.mapPos(issue.from, 1),
              to: tr.changes.mapPos(issue.to, -1),
            }))
            .filter((issue) => issue.to > issue.from);
          if (dropped) rebuild = true;
          else decorations = decorations.map(tr.changes);
        }
        if (dismissed.length) {
          dismissed = dismissed
            .filter(
              (entry) =>
                !changed.some(
                  ([fromA, toA]) => fromA <= entry.to && toA >= entry.from,
                ),
            )
            .map((entry) => ({
              ...entry,
              from: tr.changes.mapPos(entry.from, 1),
              to: tr.changes.mapPos(entry.to, -1),
            }))
            .filter((entry) => entry.to > entry.from);
        }
      }

      for (const effect of tr.effects) {
        if (effect.is(setWritingContext)) {
          const prevDocId = context.docId;
          const prevLanguage = context.language ?? null;
          context = effect.value;
          const nextLanguage = context.language ?? null;
          if (
            !context.enabled ||
            context.docId !== prevDocId ||
            nextLanguage !== prevLanguage
          ) {
            issues = [];
            decorations = Decoration.none;
            if (!context.enabled || context.docId !== prevDocId) {
              dismissed = [];
            }
            rebuild = false;
          }
        } else if (effect.is(setWritingIssues)) {
          if (dismissed.length) {
            const dismissedKeys = new Set(dismissed.map(issueKey));
            issues = effect.value.filter(
              (item) => !dismissedKeys.has(issueKey(item)),
            );
          } else {
            issues = effect.value;
          }
          rebuild = true;
        } else if (effect.is(dismissWritingIssue)) {
          const key = issueKey(effect.value);
          if (!dismissed.some((entry) => issueKey(entry) === key)) {
            dismissed = [...dismissed, effect.value];
          }
          issues = issues.filter((item) => issueKey(item) !== key);
          rebuild = true;
        }
      }

      if (rebuild) decorations = buildDecorations(issues);
      return { context, issues, decorations, dismissed };
    },
    provide: (field) =>
      EditorView.decorations.from(field, (state) => state.decorations),
  });

  const openMenuAt = (view: EditorView, pos: number): boolean => {
    const { context, issues } = view.state.field(stateField);
    if (!context.enabled) return false;
    const issue = issues.find((item) => pos >= item.from && pos <= item.to);
    if (!issue) return false;
    const menu = buildMenu(view.state, context, issue);
    if (!menu.actions.length) return false;
    view.dispatch({ effects: setWritingMenu.of(menu) });
    return true;
  };

  const plugin = ViewPlugin.fromClass(
    class {
      private timer: ReturnType<typeof setTimeout> | undefined;
      private editingWord: { from: number; to: number } | null = null;
      private requestSeq = 0;
      private inFlight = false;
      private needsRerun = false;
      private cancelledRetries = 0;
      private activeDocId = '';
      private lastBackend: ProofreaderBackend | null = null;
      private destroyed = false;

      private lastReportedStatus?: WritingReport['status'];
      private lastReportedIssues?: readonly WritingIssue[];
      private lastReportedDoc?: EditorState['doc'];

      private report(status: WritingReport['status']) {
        if (!onReport) return;
        const { state } = this.view;
        const issues = state.field(stateField).issues;
        if (
          status === 'checking' &&
          this.lastReportedStatus === 'checking' &&
          this.lastReportedIssues === issues
        ) {
          return;
        }
        if (
          this.lastReportedStatus === status &&
          this.lastReportedIssues === issues &&
          this.lastReportedDoc === state.doc
        ) {
          return;
        }
        this.lastReportedStatus = status;
        this.lastReportedIssues = issues;
        this.lastReportedDoc = state.doc;
        onReport({
          issues,
          doc: state.doc,
          status,
          open: this.openIssue,
        });
      }

      private openIssue = (issue: WritingIssue) => {
        if (this.destroyed) return;
        const { view } = this;
        const { context, issues } = view.state.field(stateField);
        if (!issues.includes(issue)) return;
        const menu = buildMenu(view.state, context, issue);
        view.dispatch({
          selection: { anchor: issue.from, head: issue.to },
          effects: [
            EditorView.scrollIntoView(issue.from, { y: 'center' }),
            setWritingMenu.of(menu.actions.length ? menu : null),
          ],
        });
        view.focus();
      };

      private openDoc(docId: string, backend: ProofreaderBackend | null) {
        if (docId === this.activeDocId && backend === this.lastBackend) return;
        const prevDocId = this.activeDocId;
        const prevBackend = this.lastBackend;
        this.activeDocId = docId;
        this.lastBackend = backend;
        if (docId) {
          void backend?.openDocument?.(docId);
        }
        if (prevDocId) {
          void prevBackend?.closeDocument?.(prevDocId);
        }
      }

      constructor(private readonly view: EditorView) {
        const { context } = view.state.field(stateField);
        this.openDoc(context.docId, context.backend ?? null);
        this.schedule(40);
      }

      update(update: ViewUpdate) {
        const prev = update.startState.field(stateField);
        const curr = update.state.field(stateField);

        if (!sameWritingContext(prev.context, curr.context)) {
          this.openDoc(curr.context.docId, curr.context.backend ?? null);
          this.requestSeq += 1;
          this.cancelledRetries = 0;
          if (!curr.context.enabled) {
            clearTimeout(this.timer);
            this.needsRerun = false;
            this.report('ready');
          } else {
            this.schedule(25);
          }
          return;
        }

        if (!curr.context.enabled) return;

        if (update.docChanged) {
          this.requestSeq += 1;
          this.cancelledRetries = 0;
          const head = update.state.selection.main.head;
          const line = update.state.doc.lineAt(head);
          const rel = head - line.from;
          const before =
            line.text.slice(0, rel).match(/[\p{L}\p{M}'’-]+$/u)?.[0] ?? '';
          const after =
            line.text.slice(rel).match(/^[\p{L}\p{M}'’-]+/u)?.[0] ?? '';
          this.editingWord =
            this.view.hasFocus && (before || after)
              ? { from: head - before.length, to: head + after.length }
              : null;
          this.schedule(180);
          return;
        }

        if (prev.issues !== curr.issues) this.report('ready');

        if (update.focusChanged && !this.view.hasFocus && this.editingWord) {
          this.editingWord = null;
          this.requestSeq += 1;
          this.schedule(0);
        }

        if (update.selectionSet) {
          const head = update.state.selection.main.head;
          const menu = update.state.field(writingMenuField);
          if (menu && (head < menu.issue.from || head > menu.issue.to)) {
            queueMicrotask(() => {
              if (!this.destroyed && this.view.state.field(writingMenuField)) {
                this.view.dispatch({ effects: setWritingMenu.of(null) });
              }
            });
          }
          if (
            this.editingWord &&
            (head < this.editingWord.from || head > this.editingWord.to)
          ) {
            this.editingWord = null;
            this.schedule(60);
          }
        }
      }

      private schedule(delayMs: number) {
        clearTimeout(this.timer);
        if (!this.view.state.field(stateField).context.backend) {
          this.report('unavailable');
          return;
        }
        this.report('checking');
        this.timer = setTimeout(() => {
          this.timer = undefined;
          if (this.inFlight) {
            this.needsRerun = true;
            return;
          }
          void this.run();
        }, delayMs);
      }

      private async run() {
        if (this.destroyed) return;
        const snapshotState = this.view.state;
        const { context } = snapshotState.field(stateField);
        if (!context.enabled || !context.backend) return;

        this.inFlight = true;
        this.needsRerun = false;
        const seq = ++this.requestSeq;
        const doc = snapshotState.doc;
        const selection = snapshotState.selection.main;
        const activeWordCursor =
          selection.empty &&
          this.editingWord &&
          selection.head >= this.editingWord.from &&
          selection.head <= this.editingWord.to
            ? selection.head
            : null;
        const snapshotLanguage = context.language ?? null;

        try {
          const result = await checkProseWithStatus(doc.toString(), {
            docId: context.docId,
            mode: context.mode,
            backend: context.backend,
            dictionaryWords: context.dictionaryWords,
            academicWords: context.academicWords,
            ignoredWords: context.ignoredWords,
            activeWordCursor,
            language: snapshotLanguage,
          });
          if (this.destroyed || seq !== this.requestSeq) return;
          if (result.cancelled) {
            if (this.cancelledRetries < 2) {
              this.cancelledRetries += 1;
              this.schedule(150);
            } else {
              this.report('ready');
            }
            return;
          }
          this.cancelledRetries = 0;
          const latest = this.view.state;
          const latestContext = latest.field(stateField).context;
          if (
            latest.doc !== doc ||
            !latestContext.enabled ||
            latestContext.revision !== context.revision ||
            latestContext.docId !== context.docId ||
            (latestContext.language ?? null) !== snapshotLanguage
          ) {
            return;
          }
          this.view.dispatch({ effects: setWritingIssues.of(result.issues) });
        } catch (error) {
          if (!this.destroyed && seq === this.requestSeq) {
            this.report('unavailable');
            console.warn('Ziegel proofreader:', error);
          }
        } finally {
          this.inFlight = false;
          if (!this.destroyed && this.needsRerun && !this.timer) {
            this.needsRerun = false;
            this.schedule(25);
          }
        }
      }

      destroy() {
        this.destroyed = true;
        this.requestSeq += 1;
        this.needsRerun = false;
        clearTimeout(this.timer);
        if (this.activeDocId) {
          const docId = this.activeDocId;
          const backend = this.lastBackend;
          this.activeDocId = '';
          this.lastBackend = null;
          void backend?.closeDocument?.(docId);
        }
      }
    },
  );

  const handlers = EditorView.domEventHandlers({
    contextmenu(event, view) {
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos !== null && openMenuAt(view, pos)) {
        event.preventDefault();
        return true;
      }
      if (view.state.field(writingMenuField)) {
        view.dispatch({ effects: setWritingMenu.of(null) });
      }
      return false;
    },
    mousedown(event, view) {
      if (
        view.state.field(writingMenuField) &&
        !(event.target as Element | null)?.closest('.ziegel-writing-menu')
      ) {
        view.dispatch({ effects: setWritingMenu.of(null) });
      }
      return false;
    },
    blur(_event, view) {
      if (view.state.field(writingMenuField)) {
        view.dispatch({ effects: setWritingMenu.of(null) });
      }
      return false;
    },
  });

  const menuKeymap = Prec.highest(
    keymap.of([
      {
        key: 'Mod-.',
        run: (view) => openMenuAt(view, view.state.selection.main.head),
      },
      {
        key: 'ArrowDown',
        run: (view) => {
          if (!view.state.field(writingMenuField)) return false;
          view.dispatch({ effects: moveWritingMenu.of(1) });
          return true;
        },
      },
      {
        key: 'ArrowUp',
        run: (view) => {
          if (!view.state.field(writingMenuField)) return false;
          view.dispatch({ effects: moveWritingMenu.of(-1) });
          return true;
        },
      },
      {
        key: 'Enter',
        run: (view) => {
          const menu = view.state.field(writingMenuField);
          if (!menu) return false;
          const action = menu.actions[menu.selected];
          if (action && !action.disabled) action.run(view);
          return true;
        },
      },
      {
        key: 'Escape',
        run: (view) => {
          if (!view.state.field(writingMenuField)) return false;
          view.dispatch({ effects: setWritingMenu.of(null) });
          return true;
        },
      },
      {
        key: 'Tab',
        run: (view) => Boolean(view.state.field(writingMenuField)),
        shift: (view) => Boolean(view.state.field(writingMenuField)),
      },
    ]),
  );

  return [stateField, writingMenuField, plugin, handlers, menuKeymap];
}
