import {
  Annotation,
  type ChangeSet,
  type Range,
  StateEffect,
  StateField,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  WidgetType,
} from '@codemirror/view';

// The host owns the transaction, commit and transport. Both CodeMirror and
// LoroText use UTF-16 offsets, including when a change contains astral symbols.
export interface EditableText {
  insert(position: number, value: string): void;
  delete(position: number, length: number): void;
}
export function applyChangesToLoroText(changes: ChangeSet, text: EditableText) {
  changes.iterChanges((from, to, start, _end, inserted) => {
    if (to > from) text.delete(start, to - from);
    if (inserted.length) text.insert(start, inserted.toString());
  });
}

export function editorChange(previous: string, next: string) {
  let from = 0;
  let to = previous.length;
  let end = next.length;
  while (from < to && from < end && previous[from] === next[from]) from++;
  while (to > from && end > from && previous[to - 1] === next[end - 1]) {
    to--;
    end--;
  }
  // Similar emoji can share just one UTF-16 code unit. Never expose a
  // half-surrogate in an edit passed to a CRDT or a platform text service.
  if (from > 0 && /[\uDC00-\uDFFF]/.test(previous.charAt(from))) from--;
  if (to < previous.length && /[\uDC00-\uDFFF]/.test(previous.charAt(to))) {
    to++;
    end++;
  }
  return { from, to, insert: next.slice(from, end) };
}

export const COLLAB_COLORS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
] as const;

export function collaboratorColor(userId: string): string {
  let hash = 2166136261;
  for (let i = 0; i < userId.length; i++) {
    hash ^= userId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return COLLAB_COLORS[Math.abs(hash) % COLLAB_COLORS.length];
}

export function collaboratorInitials(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return '?';
  const base = cleaned.includes('@') ? cleaned.split('@')[0] : cleaned;
  const parts = base.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return base.slice(0, 2).toUpperCase();
}

export const collabRemoteAnnotation = Annotation.define<boolean>();
export const refreshPresenceEffect = StateEffect.define<number>();

export const COLLAB_LABEL_DURATION_MS = 2500;

export interface RemoteCursorState {
  key: string;
  userId: string;
  name: string;
  color: string;
  anchor: number;
  head: number;
  /** Local receiver timestamp (ms) when this cursor update arrived. */
  receivedAt: number;
}

class CollabCaretWidget extends WidgetType {
  constructor(
    readonly name: string,
    readonly color: string,
    readonly showLabel: boolean,
  ) {
    super();
  }

  eq(other: CollabCaretWidget): boolean {
    return (
      this.name === other.name &&
      this.color === other.color &&
      this.showLabel === other.showLabel
    );
  }

  toDOM(): HTMLElement {
    const caret = document.createElement('span');
    caret.className = 'ziegel-collab-caret';
    caret.style.setProperty('--collab-color', this.color);
    if (this.showLabel) caret.dataset.active = 'true';

    const pill = document.createElement('span');
    pill.className = 'ziegel-collab-label';
    pill.textContent = this.name;
    caret.appendChild(pill);
    return caret;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const collabTheme = EditorView.baseTheme({
  '.ziegel-collab-caret': {
    position: 'relative',
    display: 'inline-block',
    width: '0',
    height: '1.15em',
    verticalAlign: 'text-bottom',
    borderLeft: '2px solid var(--collab-color)',
    marginLeft: '-1px',
    marginRight: '-1px',
    pointerEvents: 'auto',
    zIndex: '5',
  },
  '.ziegel-collab-label': {
    position: 'absolute',
    left: '-1px',
    bottom: '100%',
    marginBottom: '2px',
    padding: '1px 4px',
    borderRadius: '4px',
    backgroundColor: 'var(--collab-color)',
    color: 'var(--background)',
    fontFamily: 'var(--font-sans, sans-serif)',
    fontSize: '11px',
    lineHeight: '14px',
    fontWeight: '500',
    whiteSpace: 'nowrap',
    pointerEvents: 'none',
    opacity: '0',
    transition: 'opacity 150ms ease',
    userSelect: 'none',
  },
  '.ziegel-collab-caret[data-active="true"] .ziegel-collab-label, .ziegel-collab-caret:hover .ziegel-collab-label':
    {
      opacity: '1',
    },
  '.ziegel-collab-selection': {
    borderRadius: '2px',
  },
});

export function remoteCursorDecorations(
  getRemoteCursors: () => readonly RemoteCursorState[],
  now: () => number = Date.now,
) {
  function buildDecorations(docLength: number): DecorationSet {
    const currentTime = now();
    const cursors = getRemoteCursors();
    if (!cursors.length) return Decoration.none;
    const ranges: Range<Decoration>[] = [];
    for (const cursor of cursors) {
      const anchor = Math.max(0, Math.min(docLength, cursor.anchor));
      const head = Math.max(0, Math.min(docLength, cursor.head));
      const from = Math.min(anchor, head);
      const to = Math.max(anchor, head);
      if (to > from) {
        ranges.push(
          Decoration.mark({
            class: 'ziegel-collab-selection',
            attributes: {
              style: `background: color-mix(in oklab, ${cursor.color} 22%, transparent)`,
            },
          }).range(from, to),
        );
      }
      const elapsed = currentTime - cursor.receivedAt;
      const showLabel = elapsed >= 0 && elapsed < COLLAB_LABEL_DURATION_MS;
      ranges.push(
        Decoration.widget({
          widget: new CollabCaretWidget(cursor.name, cursor.color, showLabel),
          side: 1,
        }).range(head),
      );
    }
    return Decoration.set(ranges, true);
  }

  const presenceField = StateField.define<DecorationSet>({
    create(state) {
      return buildDecorations(state.doc.length);
    },
    update(decorations, tr) {
      // Local changes reach Loro in the view update listener, after this field
      // runs. Map the existing marks until the mirror has caught up.
      if (tr.docChanged && !tr.annotation(collabRemoteAnnotation)) {
        return decorations.map(tr.changes);
      }
      if (
        tr.docChanged ||
        tr.effects.some((effect) => effect.is(refreshPresenceEffect))
      ) {
        return buildDecorations(tr.state.doc.length);
      }
      return decorations;
    },
    provide: (field) => EditorView.decorations.from(field),
  });

  return [presenceField, collabTheme];
}
