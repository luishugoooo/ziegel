import {
  attachmentMenuLabel,
  type NoscoBibItem,
  type SourceHighlight,
  type SourceItem,
} from '@ziegel/shared';
import { type NativeModule, requireOptionalNativeModule } from 'expo';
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
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import type { Jump } from '../api';
import { Icon } from '../components/Icon';
import { IconButton, WorkspaceStatusText } from '../components/Ui';
import { device } from '../device';
import { useTheme } from '../theme';
import {
  pdfPaneStateEqual,
  selectPdfPaneState,
} from '../workspace/paneSelectors';
import { matchReferenceCandidates } from '../workspace/referenceMatch';
import { PANE_HEADER_HEIGHT } from '../workspace/splitLayout';
import { useWorkspaceSelector } from '../workspace/useWorkspace';
import { pdfFiles, type Workspace } from '../workspace/workspace';
import { loadWebViewHtml } from './webviewAssets';
import { readAttachment } from './webviewBridge';

type PencilEvents = { shortcut: (event: { action: string }) => void };
const pencilModule =
  requireOptionalNativeModule<InstanceType<typeof NativeModule<PencilEvents>>>(
    'ZiegelPencil',
  );

const ORIGIN_WHITELIST = ['*'];
const PICKER_HIT_SLOP = { top: 6, bottom: 6, left: 4, right: 4 } as const;

function shouldStartPdfLoad({ url }: { url: string }) {
  return url === 'about:blank';
}

const MemoizedPdfWebView = memo(function MemoizedPdfWebView({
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
      onShouldStartLoadWithRequest={shouldStartPdfLoad}
      onContentProcessDidTerminate={onTerminate}
      onError={handleError}
      javaScriptEnabled
      bounces={false}
      overScrollMode="never"
      allowsLinkPreview={false}
      onMessage={onMessage}
      style={style}
    />
  );
});

export const PdfPane = memo(function PdfPane({
  workspace,
  sourceId,
  fileHash,
  jump,
  onSelectAttachment,
  onBackToLibrary,
  onToggleLibrary,
  onCreateNoteFromSource,
  onAnnotate,
  onOpenSource,
  onInspectSource,
}: {
  workspace: Workspace;
  sourceId: string;
  fileHash?: string;
  jump?: Jump;
  onSelectAttachment: (sha256: string) => void;
  onBackToLibrary: () => void;
  onToggleLibrary: () => void;
  onCreateNoteFromSource: () => void;
  onAnnotate: (highlight: SourceHighlight) => void;
  onOpenSource?: (source: SourceItem) => void;
  onInspectSource?: (sourceId: string) => void;
}) {
  const { source, files, attachment, indexBlob, writable } =
    useWorkspaceSelector(
      workspace,
      (ws) => selectPdfPaneState(ws, sourceId, fileHash),
      pdfPaneStateEqual,
    );
  const theme = useTheme();
  const webRef = useRef<WebView | null>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [webReady, setWebReady] = useState(0);
  const generation = useRef(0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const initializedKeyRef = useRef('');
  const lastSentRef = useRef<{
    docKey: string;
    indexBlob?: string;
    source: SourceItem;
    writable: boolean;
  } | null>(null);
  const jumpRef = useRef(jump);
  jumpRef.current = jump;
  const lastJumpRef = useRef<Jump | undefined>(undefined);

  const docKey =
    source && attachment ? `${source.id}:${attachment.sha256}` : '';

  const send = useCallback((message: Record<string, unknown>) => {
    const serialized = JSON.stringify(message)
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
    webRef.current?.injectJavaScript(
      `window.__ziegelReceive && window.__ziegelReceive(${serialized});true;`,
    );
  }, []);

  useEffect(() => {
    let active = true;
    void loadWebViewHtml('pdf')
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

  // Forward native Apple Pencil double-tap shortcuts to the PDF reader.
  useEffect(() => {
    const sub = pencilModule?.addListener('shortcut', ({ action }) => {
      send({ type: 'pencil-shortcut', action });
    });
    return () => sub?.remove();
  }, [send]);

  // Initialize once per document and push set-source only when this source or writability changes.
  useEffect(() => {
    if (!webReady || !source || !attachment || !docKey) return;
    if (initializedKeyRef.current !== docKey) {
      initializedKeyRef.current = docKey;
      lastSentRef.current = { docKey, source, writable, indexBlob };
      lastJumpRef.current = jumpRef.current;
      send({
        type: 'init',
        indexBlob,
        workspaceId: workspace.ref.id,
        source,
        attachment,
        writable,
        initialPosition: workspace.positions[attachment.sha256],
        user: workspace.session?.user,
        jump: jumpRef.current,
      });
      return;
    }
    const last = lastSentRef.current;
    if (
      last &&
      last.docKey === docKey &&
      last.source === source &&
      last.indexBlob === indexBlob &&
      last.writable === writable
    ) {
      return;
    }
    lastSentRef.current = { docKey, source, writable, indexBlob };
    send({
      type: 'set-source',
      indexBlob,
      source,
      writable,
    });
  }, [
    webReady,
    docKey,
    source,
    attachment,
    writable,
    indexBlob,
    workspace,
    send,
  ]);

  useEffect(() => {
    if (
      !webReady ||
      !docKey ||
      initializedKeyRef.current !== docKey ||
      !jump ||
      jump === lastJumpRef.current
    ) {
      return;
    }
    lastJumpRef.current = jump;
    send({ type: 'jump', jump });
  }, [jump, webReady, docKey, send]);

  const handleMessageRef = useRef<(event: WebViewMessageEvent) => void>(
    () => {},
  );
  handleMessageRef.current = (event: WebViewMessageEvent) => {
    if (!source || !attachment) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(event.nativeEvent.data) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      initializedKeyRef.current = '';
      lastSentRef.current = null;
      setWebReady(++generation.current);
    } else if (
      msg.type === 'position' &&
      msg.hash === attachment.sha256 &&
      typeof msg.page === 'number'
    ) {
      workspace.position(
        msg.hash,
        msg.page,
        typeof msg.fraction === 'number' ? msg.fraction : undefined,
      );
    } else if (msg.type === 'page-labels' && msg.hash === attachment.sha256) {
      workspace.setPageLabels(
        msg.hash,
        Array.isArray(msg.labels) ? (msg.labels as string[]) : null,
      );
    } else if (msg.type === 'highlight' && msg.highlight) {
      const highlight = msg.highlight as SourceHighlight;
      const remove = Boolean(msg.remove);
      const latestSource =
        workspace.projection?.workspace.sources.find(
          (s) => s.id === source.id,
        ) ?? source;
      try {
        workspace.highlight(latestSource, highlight, remove);
      } catch (error) {
        send({ type: 'highlight-failed', id: highlight.id, remove });
        workspace.fail(error);
      }
    } else if (msg.type === 'annotate' && msg.highlight) {
      onAnnotate(msg.highlight as SourceHighlight);
    } else if (msg.type === 'open-external' && typeof msg.url === 'string') {
      void device.openExternal(msg.url).catch((error) => workspace.fail(error));
    } else if (msg.type === 'open-source' && typeof msg.sourceId === 'string') {
      const target = workspace.projection?.workspace.sources.find(
        (s) => s.id === msg.sourceId,
      );
      if (target) {
        if (pdfFiles(target).length > 0 && onOpenSource) {
          onOpenSource(target);
        } else {
          onInspectSource?.(target.id);
        }
      }
    } else if (msg.type === 'fail' && typeof msg.message === 'string') {
      workspace.fail(msg.message);
    } else if (msg.type === 'rpc' && typeof msg.id === 'number') {
      const id = msg.id;
      const page = generation.current;
      const method = String(msg.method ?? '');
      const args = Array.isArray(msg.args) ? msg.args : [];
      if (method === 'matchReferences') {
        const candidates = Array.isArray(args[0])
          ? (args[0] as NoscoBibItem[])
          : [];
        const result = matchReferenceCandidates(
          candidates,
          workspace.projection?.workspace.sources ?? [],
          source.id,
        );
        send({ type: 'rpc-result', id, result });
        return;
      }
      const kind = args[2] === 'nosco' ? 'nosco' : 'pdf';
      void readAttachment(
        method,
        args,
        workspace.ref.id,
        kind,
        (hash) => hash === (kind === 'nosco' ? indexBlob : attachment.sha256),
      )
        .then((result) => {
          if (generation.current === page) {
            send({ type: 'rpc-result', id, result });
          }
        })
        .catch((error) => {
          if (generation.current !== page) return;
          send({
            type: 'rpc-result',
            id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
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

  if (!source || !attachment) return null;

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
        <IconButton
          icon="chevron.left"
          label="Back to library"
          onPress={onBackToLibrary}
        />
        <IconButton
          icon="sidebar.left"
          label="Toggle library"
          onPress={onToggleLibrary}
        />
        {files.length > 1 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Switch PDF attachment"
            onPress={() => setPickerOpen(true)}
            hitSlop={PICKER_HIT_SLOP}
            style={({ pressed }) => [
              styles.attachmentButton,
              {
                borderColor: theme.border,
                backgroundColor: pressed ? theme.accent : theme.background,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[styles.title, { color: theme.foreground }]}
            >
              {attachmentMenuLabel(source, attachment)}
            </Text>
            <Icon name="chevron.down" size={12} color={theme.mutedForeground} />
          </Pressable>
        ) : (
          <Text
            numberOfLines={1}
            style={[styles.title, { color: theme.foreground }]}
          >
            {source.title}
          </Text>
        )}
        <WorkspaceStatusText
          workspace={workspace}
          hideWhenSynced
          style={styles.status}
        />
        {writable ? (
          <IconButton
            icon="note.text.badge.plus"
            label="Create note from source"
            onPress={onCreateNoteFromSource}
          />
        ) : null}
      </View>

      <View style={styles.body}>
        {!html ? (
          <View style={styles.centered}>
            <ActivityIndicator color={theme.primary} />
          </View>
        ) : (
          <MemoizedPdfWebView
            webRef={webRef}
            html={html}
            backgroundColor={theme.background}
            onMessage={onWebViewMessage}
            onError={onWebViewError}
            onTerminate={onWebViewTerminate}
          />
        )}
      </View>

      {pickerOpen ? (
        <Modal
          visible
          transparent
          animationType="fade"
          onRequestClose={() => setPickerOpen(false)}
          supportedOrientations={[
            'portrait',
            'portrait-upside-down',
            'landscape',
            'landscape-left',
            'landscape-right',
          ]}
        >
          <Pressable
            style={[styles.pickerBackdrop, { backgroundColor: theme.overlay }]}
            onPress={() => setPickerOpen(false)}
          >
            <View
              style={[
                styles.pickerCard,
                {
                  backgroundColor: theme.popover,
                  borderColor: theme.border,
                },
              ]}
            >
              {files.map((file) => {
                const active = file.sha256 === attachment.sha256;
                return (
                  <Pressable
                    key={file.sha256}
                    onPress={() => {
                      onSelectAttachment(file.sha256);
                      setPickerOpen(false);
                    }}
                    style={({ pressed }) => [
                      styles.pickerOption,
                      (active || pressed) && { backgroundColor: theme.accent },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[styles.pickerText, { color: theme.foreground }]}
                    >
                      {attachmentMenuLabel(source, file)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </Pressable>
        </Modal>
      ) : null}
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
    paddingHorizontal: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: {
    flex: 1,
    fontSize: 14,
    fontWeight: '600',
    paddingHorizontal: 4,
  },
  attachmentButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 34,
    paddingHorizontal: 10,
    borderRadius: 6,
    borderWidth: 1,
  },
  status: {
    fontSize: 12,
    paddingHorizontal: 4,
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
  },
  pickerBackdrop: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  pickerCard: {
    width: '100%',
    maxWidth: 360,
    borderRadius: 10,
    borderWidth: 1,
    padding: 6,
    gap: 2,
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
  },
  pickerOption: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 6,
  },
  pickerText: {
    fontSize: 14,
    fontWeight: '500',
  },
});
