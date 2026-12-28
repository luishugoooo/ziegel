import {
  type Annotation,
  Compartment,
  EditorState,
  type Extension,
  Transaction,
} from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  applyChangesToLoroText,
  COLLAB_LABEL_DURATION_MS,
  collaboratorColor,
  collaboratorInitials,
  collabRemoteAnnotation,
  editorChange,
  type RemoteCursorState,
  refreshPresenceEffect,
  remoteCursorDecorations,
} from '@ziegel/editor/loro';
import {
  Cursor,
  decodeFrontiers,
  EphemeralStore,
  encodeFrontiers,
  LoroDoc,
  type LoroText,
  type VersionVector,
} from 'loro-crdt/base64';

export interface CollabMirrorOptions {
  docId: string;
  initialSnapshot: Uint8Array;
  readOnly: boolean;
  user?: { id: string; name: string };
  clientKey?: string;
  debounceMs?: number;
  now?: () => number;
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

interface RelativeSelection {
  anchor: Uint8Array;
  head?: Uint8Array;
}

function encodeCursor(text: LoroText, offset: number) {
  const cursor = text.getCursor(offset);
  if (!cursor) return;
  try {
    return cursor.encode();
  } finally {
    cursor.free();
  }
}

function resolveCursor(doc: LoroDoc, text: LoroText, encoded: Uint8Array) {
  const cursor = Cursor.decode(encoded);
  try {
    if (cursor.containerId() !== text.id) return;
    const position = doc.getCursorPos(cursor);
    position?.update?.free();
    return position?.offset;
  } finally {
    cursor.free();
  }
}

function parseCursorEntry(
  key: string,
  value: unknown,
  doc: LoroDoc,
  text: LoroText,
  visible: Map<string, RelativeSelection>,
  receivedAt: number,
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
  let { anchor, head } = record;
  // Presence can overtake batched text updates. Keep the last known selection
  // until its replacement's edits arrive, resolving both ends against our text
  // so concurrent edits and text arriving before presence also move the caret.
  if (record.frontiers instanceof Uint8Array) {
    try {
      if (doc.cmpWithFrontiers(decodeFrontiers(record.frontiers)) >= 0) {
        if (!(record.relativeAnchor instanceof Uint8Array)) return null;
        const range: RelativeSelection = { anchor: record.relativeAnchor };
        if (anchor !== head) {
          if (!(record.relativeHead instanceof Uint8Array)) return null;
          range.head = record.relativeHead;
        }
        visible.set(key, range);
      }
      const range = visible.get(key);
      if (!range) return null;
      const start = resolveCursor(doc, text, range.anchor);
      const end = range.head ? resolveCursor(doc, text, range.head) : start;
      if (start === undefined || end === undefined) return null;
      anchor = start;
      head = end;
    } catch {
      // Ignore malformed remote cursor data without interrupting editing.
      return null;
    }
  }
  return {
    key,
    userId: record.userId,
    name: record.name,
    color: collaboratorColor(record.userId),
    anchor,
    head,
    receivedAt,
  };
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
  const now = options.now ?? Date.now;
  const ephemeral = new EphemeralStore(30_000);
  const visibleSelections = new Map<string, RelativeSelection>();
  const receivedAtByKey = new Map<string, number>();
  const clientKey = options.clientKey ?? crypto.randomUUID();
  const debounceMs = options.debounceMs ?? 45;
  const readOnlyCompartment = new Compartment();

  const unsubscribeEphemeral = ephemeral.subscribe((event) => {
    if (event.by === 'local') return;
    const timestamp = now();
    for (const key of event.added) {
      if (key !== clientKey) receivedAtByKey.set(key, timestamp);
    }
    for (const key of event.updated) {
      if (key !== clientKey) receivedAtByKey.set(key, timestamp);
    }
    for (const key of event.removed) {
      receivedAtByKey.delete(key);
      visibleSelections.delete(key);
    }
  });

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
    unsubscribeEphemeral();
    ephemeral.destroy();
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
    for (const key of visibleSelections.keys()) {
      if (!Object.hasOwn(states, key)) visibleSelections.delete(key);
    }
    for (const key of receivedAtByKey.keys()) {
      if (!Object.hasOwn(states, key)) receivedAtByKey.delete(key);
    }
    const cursors: RemoteCursorState[] = [];
    for (const [key, value] of Object.entries(states)) {
      if (key === clientKey) continue;
      const parsed = parseCursorEntry(
        key,
        value,
        doc,
        text,
        visibleSelections,
        receivedAtByKey.get(key) ?? 0,
      );
      if (parsed) cursors.push(parsed);
    }
    return cursors;
  }

  function scheduleLabelHide() {
    clearTimeout(labelHideTimer);
    labelHideTimer = undefined;
    if (destroyed) return;
    const currentTime = now();
    let nextDelay: number | undefined;
    for (const timestamp of receivedAtByKey.values()) {
      const remaining = timestamp + COLLAB_LABEL_DURATION_MS - currentTime;
      if (remaining > 0) {
        nextDelay =
          nextDelay === undefined ? remaining : Math.min(nextDelay, remaining);
      }
    }
    if (nextDelay === undefined) return;
    labelHideTimer = setTimeout(() => {
      labelHideTimer = undefined;
      refreshPresenceDecorations();
      scheduleLabelHide();
    }, nextDelay + 50);
  }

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
    const relativeAnchor = encodeCursor(text, anchor);
    const relativeHead =
      head === anchor ? relativeAnchor : encodeCursor(text, head);
    if (!relativeAnchor || !relativeHead) return;
    ephemeral.set(clientKey, {
      userId: options.user.id,
      name: userName || options.user.name,
      // Older clients still read the absolute UTF-16 offsets.
      anchor,
      head,
      frontiers: encodeFrontiers(doc.frontiers()),
      relativeAnchor,
      ...(head === anchor ? {} : { relativeHead }),
      updatedAt: now(),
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
      applyChangesToLoroText(update.changes, text);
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
    remoteCursorDecorations(getRemoteCursors, now),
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
      if (afterText === beforeText) {
        // Even a net-zero edit can satisfy a pending selection's frontiers.
        refreshPresenceDecorations();
        return;
      }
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
      visibleSelections.clear();
      text = doc.getText('text');
      lastSentVersion = doc.oplogVersion();
      previousText.free();
      previousDoc.free();
      previousVersion.free();
      setDirty(false);
      const afterText = text.toString();
      if (afterText === beforeText) {
        refreshPresenceDecorations();
        return;
      }
      applyTextToView(afterText);
    },
    applyRemoteEphemeral(payload: Uint8Array) {
      if (destroyed || payload.byteLength === 0) return;
      ephemeral.apply(payload);
      refreshPresenceDecorations();
      scheduleLabelHide();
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

export type PdfPresenceHandle = ReturnType<typeof createPdfPresenceClient>;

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
      store.destroy();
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
