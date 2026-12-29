import {
  type CanvasFile,
  type CanvasOp,
  type CanvasPaper,
  canvasPapers,
  diffCanvasItems,
  diffCanvasStrokes,
  serializeCanvasFile,
} from '@ziegel/canvas';
import {
  formatAuthorName,
  pdfPageLabel,
  type SourceHighlight,
  type SourceItem,
  sourceAttachment,
} from '@ziegel/shared';
import { type NativeModule, requireOptionalNativeModule } from 'expo';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  finishNativeCanvasSession,
  getNativeCanvasView,
  isNativeCanvasSupported,
  type ZiegelCanvasViewHandle,
} from '../../modules/ziegel-canvas';
import type { Jump } from '../api';
import { Icon } from '../components/Icon';
import { IconButton } from '../components/Ui';
import { useTheme } from '../theme';
import { useWorkspace } from '../workspace/useWorkspace';
import type { Workspace } from '../workspace/workspace';

type PencilModule = InstanceType<
  typeof NativeModule<{ shortcut: (event: { action: string }) => void }>
> & {
  setSuspended?: (suspended: boolean) => void;
};

const pencilModule = requireOptionalNativeModule<PencilModule>('ZiegelPencil');
const NativeCanvasView = getNativeCanvasView();

const paperLabels: Record<CanvasPaper, string> = {
  dots: 'Dots',
  ruled: 'Ruled',
  grid: 'Grid',
  plain: 'Plain',
};

export function CanvasPane({
  workspace,
  docId,
  reveal,
  suspended = false,
  onToggleLibrary,
  onOpenSource,
  onClose,
}: {
  workspace: Workspace;
  docId: string;
  reveal?: { id: string };
  suspended?: boolean;
  onToggleLibrary?: () => void;
  onOpenSource: (source: SourceItem, jump?: Jump, hash?: string) => void;
  onClose: () => void;
}) {
  useWorkspace(workspace);
  const theme = useTheme();
  const canvasSupported =
    isNativeCanvasSupported() && Boolean(NativeCanvasView);
  const sessionIdRef = useRef(crypto.randomUUID());
  const nativeRef = useRef<ZiegelCanvasViewHandle | null>(null);
  const queueRef = useRef(Promise.resolve());
  const revisionRef = useRef(0);
  const pendingRevisionsRef = useRef(new Map<number, string>());
  const closingRef = useRef(false);
  const initializedRef = useRef(false);
  const lastCardsRef = useRef('');
  const lastFileRef = useRef<CanvasFile | null>(null);
  const onOpenSourceRef = useRef(onOpenSource);
  onOpenSourceRef.current = onOpenSource;

  const [nativeReady, setNativeReady] = useState(false);
  const [canvasFile, setCanvasFile] = useState<CanvasFile | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  const entry = workspace.canvasEntries.find((e) => e.docId === docId);
  const title = entry ? workspace.canvasTitle(entry) : 'Canvas';
  const writable = canvasSupported && workspace.writable && Boolean(entry);
  const sources = workspace.projection?.workspace.sources ?? [];
  const pageLabels = workspace.pageLabels;

  const cardsJson = useMemo(() => {
    if (!canvasFile) return '[]';
    const lookup = new Map<
      string,
      { source: SourceItem; highlight: SourceHighlight }
    >();
    for (const s of sources) {
      for (const h of s.highlights) {
        lookup.set(h.id, { source: s, highlight: h });
      }
    }
    return JSON.stringify(
      canvasFile.items.map((item) => {
        const resolved = lookup.get(item.highlightId);
        if (!resolved) {
          return {
            id: item.id,
            z: item.z,
            highlightId: item.highlightId,
            x: item.x,
            y: item.y,
            width: item.width,
            color: 'amber',
            quote: '',
            citation: '',
            missing: true,
          };
        }
        const { source, highlight } = resolved;
        const author = source.authors[0]
          ? formatAuthorName(source.authors[0])
          : source.title;
        let pageText = '';
        if (highlight.anchor.kind === 'pdf') {
          const attachment = sourceAttachment(
            source,
            highlight.attachmentSha256,
          );
          const labels =
            attachment?.kind === 'pdf'
              ? (pageLabels.get(attachment.sha256) ?? attachment.pageLabels)
              : undefined;
          pageText = `p. ${pdfPageLabel(highlight.anchor.page, labels)}`;
        } else if (highlight.section?.trim()) {
          pageText = highlight.section.trim();
        } else if (highlight.anchor.kind === 'epub') {
          pageText = `Ch. ${highlight.anchor.sectionIndex + 1}`;
        }
        const reference = [author, source.year].filter(Boolean).join(' ');
        const citation = [reference, pageText].filter(Boolean).join(', ');
        return {
          id: item.id,
          z: item.z,
          highlightId: item.highlightId,
          x: item.x,
          y: item.y,
          width: item.width,
          color: highlight.color,
          quote: highlight.text,
          citation,
          pageLabel: pageText || undefined,
          annotation: highlight.annotation,
          missing: false,
        };
      }),
    );
  }, [canvasFile, sources, pageLabels]);

  const enqueue = useCallback(
    (task: (handle: ZiegelCanvasViewHandle) => Promise<void>) => {
      queueRef.current = queueRef.current
        .then(async () => {
          const handle = nativeRef.current;
          if (!handle || closingRef.current) return;
          await task(handle);
        })
        .catch((error) => {
          if (!closingRef.current) workspace.fail(error);
        });
    },
    [workspace],
  );

  const acceptLocal = useCallback(
    (next: number, opsJson: string) => {
      if (!Number.isSafeInteger(next) || next <= revisionRef.current) return;
      pendingRevisionsRef.current.set(next, opsJson);
      while (pendingRevisionsRef.current.has(revisionRef.current + 1)) {
        const current = pendingRevisionsRef.current.get(++revisionRef.current);
        pendingRevisionsRef.current.delete(revisionRef.current);
        try {
          workspace.editCanvas(
            docId,
            JSON.parse(current ?? '[]') as CanvasOp[],
            closingRef.current ? 'remote' : 'local',
          );
        } catch (error) {
          workspace.fail(error);
          const doc = workspace.canvases.get(docId);
          if (doc && initializedRef.current) {
            const snapshot = serializeCanvasFile(doc.toCanvasFile());
            enqueue((h) => h.loadSnapshot(snapshot, true));
          }
        }
      }
      const ack = revisionRef.current;
      enqueue((h) => h.acknowledge(ack));
    },
    [workspace, docId, enqueue],
  );

  // Suspend PDF Pencil double-tap interception while the native PencilKit canvas owns input.
  const ownsPencil = writable && !suspended;
  useEffect(() => {
    pencilModule?.setSuspended?.(ownsPencil);
    return () => {
      if (ownsPencil) pencilModule?.setSuspended?.(false);
    };
  }, [ownsPencil]);

  // Open & watch the Loro CanvasCrdtDoc.
  useEffect(() => {
    let active = true;
    closingRef.current = false;
    const release = workspace.holdCanvas(docId);
    const unsubscribe = workspace.watchCanvas(docId, (file, source) => {
      if (!active) return;
      const previous = lastFileRef.current;
      lastFileRef.current = file;
      setCanvasFile(file);
      if (source === 'remote' && initializedRef.current && previous) {
        if (file.width !== previous.width) {
          const w = file.width;
          enqueue((h) => h.setWidth(w));
        }
        const ops: CanvasOp[] = [
          ...diffCanvasStrokes(previous.strokes, file.strokes),
          ...diffCanvasItems(previous.items, file.items),
        ];
        if (ops.length) {
          const payload = JSON.stringify(ops);
          enqueue((h) => h.applyRemoteOps(payload));
        }
      }
    });
    void workspace
      .openCanvas(docId)
      .then(() => {
        if (!active) return;
        const doc = workspace.canvases.get(docId);
        if (doc) {
          const file = doc.toCanvasFile();
          lastFileRef.current = file;
          setCanvasFile(file);
        }
      })
      .catch((error) => {
        if (active) workspace.fail(error);
      });
    return () => {
      active = false;
      closingRef.current = true;
      unsubscribe();
      if (initializedRef.current) {
        const sid = sessionIdRef.current;
        initializedRef.current = false;
        workspace.finishCanvasSession(
          queueRef.current
            .then(() => finishNativeCanvasSession(sid))
            .then((pending) => {
              for (const ev of pending) {
                if (ev.docId === docId && ev.sessionId === sid)
                  acceptLocal(ev.revision, ev.opsJson);
              }
            })
            .finally(release),
        );
      } else release();
      workspace.closeCanvas(docId);
    };
  }, [workspace, docId, acceptLocal, enqueue]);

  // Initial mount handshake once both native view and Loro doc are ready.
  useEffect(() => {
    if (!nativeReady || !canvasFile || initializedRef.current) return;
    initializedRef.current = true;
    const sid = sessionIdRef.current;
    const snapshot = serializeCanvasFile(canvasFile);
    const paper = canvasFile.paper;
    const cards = cardsJson;
    lastCardsRef.current = cards;
    enqueue(async (h) => {
      await h.setSession(docId, sid, writable, writable && !suspended);
      await h.loadSnapshot(snapshot, true);
      await h.setPaper(paper);
      await h.setCards(cards);
    });
  }, [nativeReady, canvasFile, cardsJson, docId, writable, suspended, enqueue]);

  // Push session writability & tool picker visibility changes.
  useEffect(() => {
    if (!initializedRef.current) return;
    const sid = sessionIdRef.current;
    const w = writable;
    const pickerVisible = writable && !suspended;
    enqueue((h) => h.setSession(docId, sid, w, pickerVisible));
  }, [docId, writable, suspended, enqueue]);

  // Push paper style updates.
  const currentPaper = canvasFile?.paper;
  useEffect(() => {
    if (!initializedRef.current || !currentPaper) return;
    enqueue((h) => h.setPaper(currentPaper));
  }, [currentPaper, enqueue]);

  // Push highlight card updates.
  useEffect(() => {
    if (!initializedRef.current || cardsJson === lastCardsRef.current) return;
    lastCardsRef.current = cardsJson;
    enqueue((h) => h.setCards(cardsJson));
  }, [cardsJson, enqueue]);

  // Register viewport query so newly embedded highlights land in view.
  useEffect(() => {
    if (!nativeReady) return;
    return workspace.registerCanvasViewport(docId, async () => {
      const handle = nativeRef.current;
      if (!handle || closingRef.current) return undefined;
      return handle.getViewport();
    });
  }, [workspace, docId, nativeReady]);

  // Scroll to and select a newly embedded or revealed highlight.
  useEffect(() => {
    if (!nativeReady || !initializedRef.current || !reveal) return;
    const highlightId = reveal.id;
    enqueue((h) => h.revealHighlight(highlightId));
  }, [reveal, nativeReady, enqueue]);

  function cyclePaper() {
    if (!writable || !canvasFile) return;
    const idx = canvasPapers.indexOf(canvasFile.paper);
    const next = canvasPapers[(idx + 1) % canvasPapers.length];
    try {
      workspace.editCanvas(docId, [{ kind: 'set-paper', paper: next }]);
    } catch (error) {
      workspace.fail(error);
    }
  }

  function jumpToHighlight(highlightId: string) {
    const currentSources = workspace.projection?.workspace.sources ?? [];
    for (const s of currentSources) {
      const h = s.highlights.find((item) => item.id === highlightId);
      if (h) {
        const page = h.anchor.kind === 'pdf' ? h.anchor.page : undefined;
        onOpenSourceRef.current(
          s,
          page ? { page, highlight: h.id } : undefined,
          h.attachmentSha256,
        );
        return;
      }
    }
    workspace.fail('Highlight unavailable.');
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.background }]}>
      <View
        style={[
          styles.header,
          {
            backgroundColor: theme.sidebar,
            borderBottomColor: theme.border,
          },
        ]}
      >
        {onToggleLibrary ? (
          <IconButton
            icon="sidebar.left"
            label="Toggle library"
            onPress={onToggleLibrary}
          />
        ) : null}
        <Text
          numberOfLines={1}
          style={[styles.title, { color: theme.foreground }]}
        >
          {title}
        </Text>
        {!writable ? (
          <Text style={[styles.badge, { color: theme.mutedForeground }]}>
            Read only
          </Text>
        ) : null}
        {writable && canvasFile ? (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Paper: ${paperLabels[canvasFile.paper]}`}
              onPress={cyclePaper}
              style={({ pressed }) => [
                styles.paperPill,
                {
                  borderColor: theme.border,
                  backgroundColor: pressed ? theme.accent : theme.background,
                },
              ]}
            >
              <Icon name="square.grid.2x2" size={14} color={theme.foreground} />
              <Text style={[styles.paperText, { color: theme.foreground }]}>
                {paperLabels[canvasFile.paper]}
              </Text>
            </Pressable>
            <IconButton
              icon="arrow.uturn.backward"
              label="Undo"
              disabled={!canUndo}
              onPress={() => enqueue((h) => h.undo())}
            />
            <IconButton
              icon="arrow.uturn.forward"
              label="Redo"
              disabled={!canRedo}
              onPress={() => enqueue((h) => h.redo())}
            />
          </>
        ) : null}
        <IconButton icon="xmark" label="Close canvas" onPress={onClose} />
      </View>

      <View style={styles.stage}>
        {!canvasFile ? (
          <View style={styles.centered}>
            <ActivityIndicator color={theme.primary} />
            <Text style={[styles.hint, { color: theme.mutedForeground }]}>
              Waiting for canvas to sync…
            </Text>
          </View>
        ) : canvasSupported && NativeCanvasView ? (
          <NativeCanvasView
            ref={nativeRef}
            docId={docId}
            style={styles.nativeCanvas}
            onReady={() => setNativeReady(true)}
            onLayout={() => setNativeReady(true)}
            onLocalOps={({ nativeEvent }) => {
              if (
                nativeEvent.docId !== docId ||
                nativeEvent.sessionId !== sessionIdRef.current
              ) {
                return;
              }
              acceptLocal(nativeEvent.revision, nativeEvent.opsJson);
            }}
            onHistoryChange={({ nativeEvent }) => {
              if (
                nativeEvent.docId !== docId ||
                nativeEvent.sessionId !== sessionIdRef.current
              ) {
                return;
              }
              setCanUndo(Boolean(nativeEvent.canUndo));
              setCanRedo(Boolean(nativeEvent.canRedo));
            }}
            onItemAction={({ nativeEvent }) => {
              if (
                nativeEvent.docId !== docId ||
                nativeEvent.sessionId !== sessionIdRef.current
              ) {
                return;
              }
              if (nativeEvent.kind === 'jump-highlight') {
                jumpToHighlight(nativeEvent.highlightId);
              }
            }}
            onError={({ nativeEvent }) => {
              if (
                nativeEvent.docId !== docId ||
                nativeEvent.sessionId !== sessionIdRef.current
              ) {
                return;
              }
              workspace.fail(nativeEvent.message);
            }}
          />
        ) : (
          <View style={styles.centered}>
            <Text style={[styles.hint, { color: theme.mutedForeground }]}>
              Native PencilKit canvas requires iPadOS 27 or later.
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    height: 46,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingLeft: 14,
    paddingRight: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: {
    flex: 1,
    fontSize: 14,
    fontWeight: '600',
  },
  badge: {
    fontSize: 12,
    marginRight: 4,
  },
  paperPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    height: 30,
    borderRadius: 6,
    borderWidth: 1,
  },
  paperText: {
    fontSize: 12,
    fontWeight: '500',
  },
  stage: {
    flex: 1,
  },
  nativeCanvas: {
    flex: 1,
  },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    padding: 24,
  },
  hint: {
    fontSize: 13,
    textAlign: 'center',
  },
});
