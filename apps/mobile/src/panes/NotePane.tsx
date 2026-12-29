import { ChangeSet } from '@codemirror/state';
import { editorChange } from '@ziegel/editor/loro';
import type { SourceHighlight, SourceItem } from '@ziegel/shared';
import {
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  Keyboard,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import type { Jump } from '../api';
import { IconButton } from '../components/Ui';
import { device } from '../device';
import { useTheme } from '../theme';
import { EditorBridge } from '../workspace/editorBridge';
import {
  notePaneStateEqual,
  selectNotePaneState,
} from '../workspace/paneSelectors';
import { PANE_HEADER_HEIGHT } from '../workspace/splitLayout';
import { useWorkspaceSelector } from '../workspace/useWorkspace';
import type { Workspace } from '../workspace/workspace';
import { loadWebViewHtml } from './webviewAssets';
import { readAttachment } from './webviewBridge';

const ORIGIN_WHITELIST = ['*'];
// Full docked or floating iPad software keyboards are >= 200pt tall;
// collapsed Scribble / hardware-keyboard shortcut bars are ~44-69pt.
const SOFTWARE_KEYBOARD_MIN_HEIGHT = 120;

function shouldStartNoteLoad({ url }: { url: string }) {
  return url === 'about:blank';
}

const MemoizedNoteWebView = memo(function MemoizedNoteWebView({
  webRef,
  html,
  backgroundColor,
  onMessage,
  onError,
  onTerminate,
}: {
  webRef: RefObject<WebView | null>;
  html: string;
  backgroundColor: string;
  onMessage: (event: WebViewMessageEvent) => void;
  onError: (description: string) => void;
  onTerminate: () => void;
}) {
  const source = useMemo(() => ({ html }), [html]);
  const style = useMemo(
    () => [styles.webview, { backgroundColor }],
    [backgroundColor],
  );
  const handleError = useCallback(
    ({ nativeEvent }: { nativeEvent: { description: string } }) =>
      onError(nativeEvent.description),
    [onError],
  );

  return (
    <WebView
      ref={webRef}
      source={source}
      originWhitelist={ORIGIN_WHITELIST}
      onShouldStartLoadWithRequest={shouldStartNoteLoad}
      onContentProcessDidTerminate={onTerminate}
      onError={handleError}
      javaScriptEnabled
      hideKeyboardAccessoryView
      keyboardDisplayRequiresUserAction={false}
      onMessage={onMessage}
      style={style}
    />
  );
});

export const NotePane = memo(function NotePane({
  workspace,
  docId,
  reveal,
  onToggleLibrary,
  onOpenSource,
  onShowNote,
  onConfirmDeleteHighlight,
  onClose,
}: {
  workspace: Workspace;
  docId: string;
  reveal?: { id: string };
  onToggleLibrary?: () => void;
  onOpenSource: (source: SourceItem, jump?: Jump, hash?: string) => void;
  onShowNote: (docId: string) => void;
  onConfirmDeleteHighlight: (highlight: SourceHighlight) => void;
  onClose: () => void;
}) {
  const noteState = useWorkspaceSelector(
    workspace,
    (ws) => selectNotePaneState(ws, docId),
    notePaneStateEqual,
  );
  const theme = useTheme();
  const webRef = useRef<WebView | null>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [webReady, setWebReady] = useState(0);
  const generation = useRef(0);
  const [live, setLive] = useState(true);
  const initializedRef = useRef(false);
  const bridge = useRef(new EditorBridge(true));
  const baseline = useRef('');
  const lastWritableRef = useRef<boolean | null>(null);
  const lastLiveRef = useRef<boolean | null>(null);
  const lastContextRef = useRef<unknown>(null);

  const {
    hasNote,
    writable,
    title,
    entryPath,
    projection,
    noteSummaries,
    noteImages,
    pageLabels,
  } = noteState;

  const contextPayload = useMemo(() => {
    const noteEntries =
      projection?.entries
        .filter(
          (e) =>
            e.kind === 'text' &&
            e.path.startsWith('notes/') &&
            e.path.endsWith('.md'),
        )
        .map((e) => ({
          docId: e.docId,
          path: e.path,
        })) ?? [];
    return {
      workspaceId: workspace.ref.id,
      notePath: entryPath,
      sources: projection?.workspace.sources ?? [],
      noteCollections: projection?.workspace.noteCollections ?? [],
      noteSummaries,
      noteImages: [...noteImages.entries()],
      pageLabels: [...pageLabels.entries()],
      noteEntries,
    };
  }, [
    workspace.ref.id,
    entryPath,
    projection,
    noteSummaries,
    noteImages,
    pageLabels,
  ]);

  const send = useCallback((message: Record<string, unknown>) => {
    webRef.current?.injectJavaScript(
      `window.__ziegelReceive && window.__ziegelReceive(${JSON.stringify(message)});true;`,
    );
  }, []);

  useEffect(() => {
    let active = true;
    void loadWebViewHtml('editor')
      .then((content) => {
        if (active) setHtml(content);
      })
      .catch((error) => {
        if (active) workspace.fail(error);
      });
    return () => {
      active = false;
    };
  }, [workspace]);

  useEffect(() => {
    void workspace.openNote(docId).catch((error) => workspace.fail(error));
    return () => workspace.closeNote(docId);
  }, [workspace, docId]);

  useEffect(() => {
    const note = workspace.notes.get(docId);
    if (!webReady || !hasNote || !note || initializedRef.current) return;
    initializedRef.current = true;
    bridge.current = new EditorBridge(true);
    baseline.current = note.text.toString();
    lastWritableRef.current = writable;
    lastLiveRef.current = live;
    lastContextRef.current = contextPayload;
    send({
      type: 'init',
      docId,
      text: baseline.current,
      writable,
      live,
      context: contextPayload,
    });
  }, [
    workspace,
    webReady,
    hasNote,
    docId,
    writable,
    live,
    contextPayload,
    send,
  ]);

  useEffect(() => {
    if (!webReady || !hasNote) return;
    const unsubscribe = workspace.watchNote(docId, (value) => {
      if (!initializedRef.current || value === baseline.current) return;
      const changes = ChangeSet.of(
        editorChange(baseline.current, value),
        baseline.current.length,
      );
      baseline.current = value;
      send({ type: 'remote-edits', ...bridge.current.send(changes) });
    });
    return () => {
      unsubscribe();
    };
  }, [workspace, docId, webReady, hasNote, send]);

  useEffect(() => {
    if (!initializedRef.current || lastWritableRef.current === writable) return;
    lastWritableRef.current = writable;
    send({ type: 'set-writable', writable });
  }, [writable, send]);

  useEffect(() => {
    if (!initializedRef.current || lastLiveRef.current === live) return;
    lastLiveRef.current = live;
    send({ type: 'set-live', live });
  }, [live, send]);

  useEffect(() => {
    if (!initializedRef.current || lastContextRef.current === contextPayload) {
      return;
    }
    lastContextRef.current = contextPayload;
    send({ type: 'set-context', context: contextPayload });
  }, [contextPayload, send]);

  useEffect(() => {
    if (!webReady || !initializedRef.current || !reveal) return;
    setLive(true);
    send({ type: 'reveal-highlight', id: reveal.id });
  }, [reveal, send, webReady]);

  // Keep the editor WebView informed when iPadOS hides or collapses the
  // software keyboard (e.g. entering Apple Pencil Scribble mode) so the next
  // finger tap cleanly re-establishes focus and re-presents the keyboard.
  useEffect(() => {
    if (!webReady) return;
    const notifyHidden = () => send({ type: 'keyboard-hidden' });
    const willHide = Keyboard.addListener('keyboardWillHide', notifyHidden);
    const didHide = Keyboard.addListener('keyboardDidHide', notifyHidden);
    const didShow = Keyboard.addListener('keyboardDidShow', (event) => {
      const height = event.endCoordinates?.height ?? 0;
      send({
        type:
          height >= SOFTWARE_KEYBOARD_MIN_HEIGHT
            ? 'keyboard-shown'
            : 'keyboard-hidden',
      });
    });
    return () => {
      willHide.remove();
      didHide.remove();
      didShow.remove();
    };
  }, [webReady, send]);

  const handleMessageRef = useRef<(event: WebViewMessageEvent) => void>(
    () => {},
  );
  handleMessageRef.current = (event: WebViewMessageEvent) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(event.nativeEvent.data) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      initializedRef.current = false;
      lastWritableRef.current = null;
      lastLiveRef.current = null;
      lastContextRef.current = null;
      setWebReady(++generation.current);
    } else if (
      (msg.type === 'edits' || msg.type === 'ack') &&
      msg.docId === docId &&
      initializedRef.current
    ) {
      try {
        if (msg.type === 'ack') {
          bridge.current.acknowledge(msg.seen);
          return;
        }
        const current = workspace.notes.get(docId);
        if (!current) throw new Error('Note unavailable.');
        const changes = bridge.current.receive(msg, current.text.length);
        workspace.editNote(docId, changes);
        baseline.current = current.text.toString();
        send({ type: 'ack', seen: msg.seq });
      } catch (error) {
        workspace.fail(error);
        initializedRef.current = false;
        webRef.current?.reload();
      }
    } else if (msg.type === 'jump' && typeof msg.sourceId === 'string') {
      const source = workspace.projection?.workspace.sources.find(
        (s) => s.id === msg.sourceId,
      );
      if (!source) {
        workspace.fail('Source unavailable.');
        return;
      }
      const page = typeof msg.page === 'number' ? msg.page : undefined;
      const highlight =
        typeof msg.highlightId === 'string' ? msg.highlightId : undefined;
      const hash = typeof msg.hash === 'string' ? msg.hash : undefined;
      onOpenSource(source, page ? { page, highlight } : undefined, hash);
    } else if (msg.type === 'open-note' && typeof msg.docId === 'string') {
      onShowNote(msg.docId);
    } else if (msg.type === 'open-external' && typeof msg.url === 'string') {
      void device.openExternal(msg.url).catch((error) => workspace.fail(error));
    } else if (msg.type === 'prepare-catalog') {
      void workspace.prepareCatalog();
    } else if (msg.type === 'notify' && typeof msg.message === 'string') {
      workspace.fail(msg.message);
    } else if (
      msg.type === 'update-highlight' &&
      typeof msg.sourceId === 'string' &&
      typeof msg.highlightId === 'string'
    ) {
      const source = workspace.projection?.workspace.sources.find(
        (s) => s.id === msg.sourceId,
      );
      const mark = source?.highlights.find((h) => h.id === msg.highlightId);
      if (!source || !mark) {
        workspace.fail('Highlight unavailable.');
        return;
      }
      try {
        workspace.highlight(source, {
          ...mark,
          ...(msg.changes as Partial<SourceHighlight>),
          updatedAt: new Date().toISOString(),
        });
      } catch (error) {
        workspace.fail(error);
      }
    } else if (
      msg.type === 'delete-highlight' &&
      typeof msg.sourceId === 'string' &&
      typeof msg.highlightId === 'string'
    ) {
      const source = workspace.projection?.workspace.sources.find(
        (s) => s.id === msg.sourceId,
      );
      const mark = source?.highlights.find((h) => h.id === msg.highlightId);
      if (mark) onConfirmDeleteHighlight(mark);
    } else if (msg.type === 'rpc' && typeof msg.id === 'number') {
      const id = msg.id;
      const page = generation.current;
      const method = String(msg.method ?? '');
      const args = Array.isArray(msg.args) ? msg.args : [];
      void (async () => {
        try {
          let result: unknown;
          if (method === 'ensure' || method === 'chunk') {
            result = await readAttachment(
              method,
              args,
              workspace.ref.id,
              'png',
              (hash) => [...workspace.noteImages.values()].includes(hash),
            );
          } else if (method === 'pickNoteImage') {
            const file = await device.pick('png');
            if (!file) {
              result = null;
            } else {
              const asset = workspace.importNoteImage(file);
              result = { asset, name: file.name };
            }
          } else {
            throw new Error(`Unknown editor RPC: ${method}`);
          }
          if (generation.current === page)
            send({ type: 'rpc-result', id, result });
        } catch (error) {
          if (generation.current !== page) return;
          send({
            type: 'rpc-result',
            id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })();
    }
  };

  const onWebViewMessage = useCallback((event: WebViewMessageEvent) => {
    handleMessageRef.current(event);
  }, []);
  const onWebViewError = useCallback(
    (description: string) => {
      workspace.fail(description);
    },
    [workspace],
  );
  const onWebViewTerminate = useCallback(() => {
    webRef.current?.reload();
  }, []);

  return (
    <View style={[styles.container, { backgroundColor: theme.background }]}>
      <View
        style={[
          styles.header,
          onToggleLibrary ? styles.headerWithLeading : styles.headerPlain,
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
        <IconButton
          icon={live ? 'chevron.left.forwardslash.chevron.right' : 'eye'}
          label={live ? 'Markdown source' : 'Live preview'}
          onPress={() => setLive((v) => !v)}
        />
        <IconButton icon="xmark" label="Close note" onPress={onClose} />
      </View>

      <View style={styles.body}>
        {!html || !hasNote ? (
          <View style={styles.centered}>
            <ActivityIndicator color={theme.primary} />
            <Text style={[styles.hint, { color: theme.mutedForeground }]}>
              Waiting for note to sync…
            </Text>
          </View>
        ) : (
          <MemoizedNoteWebView
            webRef={webRef}
            html={html}
            backgroundColor={theme.background}
            onMessage={onWebViewMessage}
            onError={onWebViewError}
            onTerminate={onWebViewTerminate}
          />
        )}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    height: PANE_HEADER_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingRight: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerWithLeading: {
    paddingLeft: 8,
  },
  headerPlain: {
    paddingLeft: 14,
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
  body: {
    flex: 1,
  },
  webview: {
    flex: 1,
  },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  hint: {
    fontSize: 13,
  },
});
