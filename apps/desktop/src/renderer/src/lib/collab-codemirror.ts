import {
  Annotation,
  Compartment,
  EditorState,
  type Extension,
  type Range,
  StateEffect,
  StateField,
  Transaction,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  WidgetType,
} from '@codemirror/view';
import { EphemeralStore, LoroDoc, type VersionVector } from 'loro-crdt/base64';
import { editorChange } from './document-save';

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
const refreshPresenceEffect = StateEffect.define<number>();

export interface RemoteCursorState {
  key: string;
  userId: string;
  name: string;
  color: string;
  anchor: number;
  head: number;
  updatedAt: number;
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

export interface CollabMirrorOptions {
  docId: string;
  initialSnapshot: Uint8Array;
  readOnly: boolean;
  user?: { id: string; name: string };
  clientKey?: string;
  debounceMs?: number;
  remoteAnnotation?: Annotation<boolean>;
  onLocalDelta: (delta: Uint8Array) => void | Promise<void>;
  onLocalEphemeral: (payload: Uint8Array) => void;
  onRemoteTextApplied?: (text: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onError?: (error: unknown) => void;
}

export interface CollabMirrorHandle {
  readonly docId: string;
  readonly extension: Extension;
  attach(view: EditorView): void;
  getText(): string;
  hasPendingChanges(): boolean;
  applyRemoteDelta(delta: Uint8Array): void;
  resetSnapshot(snapshot: Uint8Array): void;
  applyRemoteEphemeral(payload: Uint8Array): void;
  setReadOnly(readOnly: boolean): void;
  setUserName(name: string): void;
  getRemoteCursors(): RemoteCursorState[];
  flush(): Promise<boolean>;
  destroy(): Promise<boolean>;
}

function parseCursorEntry(
  key: string,
  value: unknown,
): RemoteCursorState | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.userId !== 'string' ||
    typeof record.name !== 'string' ||
    typeof record.anchor !== 'number' ||
    typeof record.head !== 'number'
  ) {
    return null;
  }
  return {
    key,
    userId: record.userId,
    name: record.name,
    color: collaboratorColor(record.userId),
    anchor: record.anchor,
    head: record.head,
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
  };
}

function disposeEphemeralStore(store: EphemeralStore): void {
  store.destroy();
  const inner = (store as unknown as { inner?: { free?: () => void } }).inner;
  inner?.free?.();
}

export function createCollabMirror(
  options: CollabMirrorOptions,
): CollabMirrorHandle {
  function createDoc(snapshot: Uint8Array) {
    const nextDoc = new LoroDoc();
    nextDoc.setRecordTimestamp(true);
    nextDoc.setChangeMergeInterval(60);
    if (snapshot.byteLength > 0) {
      nextDoc.import(snapshot);
    }
    return nextDoc;
  }

  let doc = createDoc(options.initialSnapshot);
  let text = doc.getText('text');
  const ephemeral = new EphemeralStore(30_000);
  const clientKey = options.clientKey ?? crypto.randomUUID();
  const debounceMs = options.debounceMs ?? 45;
  const readOnlyCompartment = new Compartment();

  let attachedView: EditorView | undefined;
  let lastSentVersion: VersionVector = doc.oplogVersion();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let labelHideTimer: ReturnType<typeof setTimeout> | undefined;
  let staleTimer: ReturnType<typeof setTimeout> | undefined;
  let flushChain = Promise.resolve();
  let destroyed = false;
  let freed = false;
  let destroyPromise: Promise<boolean> | undefined;
  let lastKnownText = text.toString();
  let dirty = false;
  let isReadOnly = options.readOnly;
  let userName = options.user?.name ?? '';
  let presenceTick = 0;

  function freeWasmResources() {
    if (freed) return;
    freed = true;
    lastKnownText = text.toString();
    text.free();
    doc.free();
    lastSentVersion.free();
    disposeEphemeralStore(ephemeral);
  }

  function setDirty(next: boolean) {
    if (dirty === next) return;
    dirty = next;
    options.onDirtyChange?.(next);
  }

  function applyTextToView(rawText: string) {
    const normalizedAfter = rawText.replace(/\r\n?/g, '\n');
    if (attachedView) {
      const currentViewText = attachedView.state.doc.toString();
      if (currentViewText !== normalizedAfter) {
        const annotations: Annotation<unknown>[] = [
          collabRemoteAnnotation.of(true),
          Transaction.addToHistory.of(false),
        ];
        if (options.remoteAnnotation) {
          annotations.push(options.remoteAnnotation);
        }
        attachedView.dispatch({
          changes: editorChange(currentViewText, normalizedAfter),
          annotations,
          effects: attachedView.scrollSnapshot(),
        });
      }
    }
    options.onRemoteTextApplied?.(normalizedAfter);
  }

  function getRemoteCursors(): RemoteCursorState[] {
    if (freed) return [];
    const states = ephemeral.getAllStates();
    const cursors: RemoteCursorState[] = [];
    for (const [key, value] of Object.entries(states)) {
      if (key === clientKey) continue;
      const parsed = parseCursorEntry(key, value);
      if (parsed) cursors.push(parsed);
    }
    return cursors;
  }

  function buildDecorations(docLength: number): DecorationSet {
    const now = Date.now();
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
      const showLabel = now - cursor.updatedAt < 2500;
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

  function refreshPresenceDecorations() {
    if (destroyed || !attachedView) return;
    attachedView.dispatch({
      effects: refreshPresenceEffect.of(++presenceTick),
      annotations: [
        collabRemoteAnnotation.of(true),
        Transaction.addToHistory.of(false),
      ],
    });
  }

  function sendPendingDelta(): Promise<boolean> {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    const run = flushChain.then(async (): Promise<boolean> => {
      while (true) {
        if (freed) return !dirty;
        const activeDoc = doc;
        const current = activeDoc.oplogVersion();
        if (current.compare(lastSentVersion) === 0) {
          current.free();
          setDirty(false);
          return true;
        }
        const delta = activeDoc.export({
          mode: 'update',
          from: lastSentVersion,
        });
        try {
          await options.onLocalDelta(delta);
          if (!freed && doc === activeDoc) {
            lastSentVersion.free();
            lastSentVersion = current;
          } else {
            current.free();
          }
        } catch (error) {
          current.free();
          setDirty(true);
          options.onError?.(error);
          return false;
        }
      }
    });
    flushChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function scheduleDeltaFlush() {
    if (debounceMs <= 0) {
      void sendPendingDelta();
      return;
    }
    clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      void sendPendingDelta();
    }, debounceMs);
  }

  function broadcastSelection(view: EditorView) {
    if (destroyed || !options.user) return;
    const { anchor, head } = view.state.selection.main;
    ephemeral.set(clientKey, {
      userId: options.user.id,
      name: userName || options.user.name,
      anchor,
      head,
      updatedAt: Date.now(),
    });
    const encoded = ephemeral.encode(clientKey);
    if (encoded.byteLength > 0) options.onLocalEphemeral(encoded);
  }

  const listener = EditorView.updateListener.of((update) => {
    if (!attachedView) attachedView = update.view;
    if (destroyed) return;
    const isRemote = update.transactions.some((tr) =>
      tr.annotation(collabRemoteAnnotation),
    );
    if (update.docChanged && !isRemote && !isReadOnly) {
      let offset = 0;
      update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
        const pos = fromA + offset;
        const delLen = toA - fromA;
        const ins = inserted.toString();
        if (delLen > 0) text.delete(pos, delLen);
        if (ins.length > 0) text.insert(pos, ins);
        offset += ins.length - delLen;
      });
      doc.commit();
      setDirty(true);
      scheduleDeltaFlush();
    }
    if (
      (update.selectionSet || update.focusChanged || update.docChanged) &&
      !isRemote
    ) {
      broadcastSelection(update.view);
    }
  });

  const extension: Extension = [
    readOnlyCompartment.of(EditorState.readOnly.of(options.readOnly)),
    presenceField,
    collabTheme,
    listener,
  ];

  return {
    docId: options.docId,
    extension,
    attach(view: EditorView) {
      attachedView = view;
    },
    getText() {
      return freed ? lastKnownText : text.toString();
    },
    hasPendingChanges() {
      if (freed) return false;
      const version = doc.oplogVersion();
      try {
        return version.compare(lastSentVersion) !== 0;
      } finally {
        version.free();
      }
    },
    applyRemoteDelta(delta: Uint8Array) {
      if (destroyed || freed || delta.byteLength === 0) return;
      const beforeVersion = doc.oplogVersion();
      const hasUnsentLocal = beforeVersion.compare(lastSentVersion) !== 0;
      beforeVersion.free();
      const beforeText = text.toString();
      doc.import(delta);
      if (!hasUnsentLocal) {
        lastSentVersion.free();
        lastSentVersion = doc.oplogVersion();
        setDirty(false);
      }
      const afterText = text.toString();
      if (afterText === beforeText) return;
      applyTextToView(afterText);
    },
    resetSnapshot(snapshot: Uint8Array) {
      if (destroyed || freed) return;
      clearTimeout(flushTimer);
      flushTimer = undefined;
      const beforeText = text.toString();
      const previousDoc = doc;
      const previousText = text;
      const previousVersion = lastSentVersion;
      doc = createDoc(snapshot);
      text = doc.getText('text');
      lastSentVersion = doc.oplogVersion();
      previousText.free();
      previousDoc.free();
      previousVersion.free();
      setDirty(false);
      const afterText = text.toString();
      if (afterText === beforeText) return;
      applyTextToView(afterText);
    },
    applyRemoteEphemeral(payload: Uint8Array) {
      if (destroyed || payload.byteLength === 0) return;
      ephemeral.apply(payload);
      refreshPresenceDecorations();
      clearTimeout(labelHideTimer);
      labelHideTimer = setTimeout(() => {
        labelHideTimer = undefined;
        refreshPresenceDecorations();
      }, 2600);
      clearTimeout(staleTimer);
      staleTimer = setTimeout(() => {
        staleTimer = undefined;
        refreshPresenceDecorations();
      }, 30_500);
    },
    setReadOnly(readOnly: boolean) {
      isReadOnly = readOnly;
      if (attachedView && !destroyed) {
        attachedView.dispatch({
          effects: readOnlyCompartment.reconfigure(
            EditorState.readOnly.of(readOnly),
          ),
        });
      }
    },
    setUserName(name: string) {
      const next = name.trim();
      if (!next || next === userName) return;
      userName = next;
      if (attachedView && !destroyed) broadcastSelection(attachedView);
    },
    getRemoteCursors,
    flush() {
      return sendPendingDelta();
    },
    destroy() {
      if (destroyPromise) return destroyPromise;
      destroyed = true;
      clearTimeout(flushTimer);
      clearTimeout(labelHideTimer);
      clearTimeout(staleTimer);
      const flushing = sendPendingDelta();
      if (options.user && !freed) {
        ephemeral.delete(clientKey);
        const encoded = ephemeral.encode(clientKey);
        if (encoded.byteLength > 0) options.onLocalEphemeral(encoded);
      }
      destroyPromise = flushing.finally(() => {
        freeWasmResources();
      });
      return destroyPromise;
    },
  };
}

export interface PdfViewerPresence {
  userId: string;
  name: string;
  color: string;
  initials: string;
  sourceId: string;
  page: number;
  updatedAt: number;
}

export function createPdfPresenceClient(options: {
  user: { id: string; name: string };
  clientKey?: string;
  onBroadcast: (payload: Uint8Array) => void;
}) {
  const store = new EphemeralStore(30_000);
  const clientKey = `reader:${options.clientKey ?? crypto.randomUUID()}`;
  let userName = options.user.name;
  let lastViewing: { sourceId: string; page: number } | undefined;
  let disposed = false;

  function broadcastKey() {
    if (disposed) return;
    const encoded = store.encode(clientKey);
    if (encoded.byteLength > 0) options.onBroadcast(encoded);
  }

  return {
    setViewing(sourceId: string, page: number) {
      if (disposed) return;
      lastViewing = { sourceId, page };
      store.set(clientKey, {
        kind: 'pdf',
        userId: options.user.id,
        name: userName,
        sourceId,
        page,
        updatedAt: Date.now(),
      });
      broadcastKey();
    },
    setUserName(name: string) {
      if (disposed) return;
      const next = name.trim();
      if (!next || next === userName) return;
      userName = next;
      if (lastViewing) {
        store.set(clientKey, {
          kind: 'pdf',
          userId: options.user.id,
          name: userName,
          sourceId: lastViewing.sourceId,
          page: lastViewing.page,
          updatedAt: Date.now(),
        });
        broadcastKey();
      }
    },
    clear() {
      if (disposed) return;
      store.delete(clientKey);
      broadcastKey();
      disposed = true;
      disposeEphemeralStore(store);
    },
    applyRemote(payload: Uint8Array) {
      if (!disposed && payload.byteLength > 0) store.apply(payload);
    },
    getViewersForSource(sourceId: string): PdfViewerPresence[] {
      if (disposed) return [];
      const byUser = new Map<string, PdfViewerPresence>();
      for (const [key, value] of Object.entries(store.getAllStates())) {
        if (key === clientKey || !value || typeof value !== 'object') continue;
        const record = value as Record<string, unknown>;
        if (
          record.kind !== 'pdf' ||
          record.sourceId !== sourceId ||
          typeof record.userId !== 'string' ||
          record.userId === options.user.id ||
          typeof record.name !== 'string' ||
          typeof record.page !== 'number'
        ) {
          continue;
        }
        const updatedAt =
          typeof record.updatedAt === 'number' ? record.updatedAt : 0;
        const existing = byUser.get(record.userId);
        if (!existing || updatedAt >= existing.updatedAt) {
          byUser.set(record.userId, {
            userId: record.userId,
            name: record.name,
            color: collaboratorColor(record.userId),
            initials: collaboratorInitials(record.name),
            sourceId,
            page: record.page,
            updatedAt,
          });
        }
      }
      return [...byUser.values()];
    },
  };
}
