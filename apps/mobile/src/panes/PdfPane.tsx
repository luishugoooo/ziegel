import {
  attachmentMenuLabel,
  type SourceAttachment,
  type SourceHighlight,
  type SourceItem,
} from '@ziegel/shared';
import { type NativeModule, requireOptionalNativeModule } from 'expo';
import { useCallback, useEffect, useRef, useState } from 'react';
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
import { IconButton } from '../components/Ui';
import { useTheme } from '../theme';
import { useWorkspace } from '../workspace/useWorkspace';
import type { Workspace } from '../workspace/workspace';
import { loadWebViewHtml } from './webviewAssets';
import { readAttachment } from './webviewBridge';

type PencilEvents = { shortcut: (event: { action: string }) => void };
const pencilModule =
  requireOptionalNativeModule<InstanceType<typeof NativeModule<PencilEvents>>>(
    'ZiegelPencil',
  );

export function PdfPane({
  workspace,
  source,
  files,
  attachment,
  status,
  jump,
  onSelectAttachment,
  onBackToLibrary,
  onToggleLibrary,
  onCreateNoteFromSource,
  onAnnotate,
}: {
  workspace: Workspace;
  source: SourceItem;
  files: SourceAttachment[];
  attachment: SourceAttachment;
  status: string;
  jump?: Jump;
  onSelectAttachment: (sha256: string) => void;
  onBackToLibrary: () => void;
  onToggleLibrary: () => void;
  onCreateNoteFromSource: () => void;
  onAnnotate: (highlight: SourceHighlight) => void;
}) {
  useWorkspace(workspace);
  const theme = useTheme();
  const webRef = useRef<WebView | null>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [webReady, setWebReady] = useState(0);
  const generation = useRef(0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const initializedKeyRef = useRef('');

  const docKey = `${source.id}:${attachment.sha256}`;
  const initDataRef = useRef({
    initialPosition: workspace.positions[attachment.sha256],
    user: workspace.session?.user,
    jump,
  });
  initDataRef.current = {
    initialPosition: workspace.positions[attachment.sha256],
    user: workspace.session?.user,
    jump,
  };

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

  // Initialize on document change or push incremental source/writability updates.
  useEffect(() => {
    if (!webReady) return;
    if (initializedKeyRef.current !== docKey) {
      initializedKeyRef.current = docKey;
      const { initialPosition, user, jump: initialJump } = initDataRef.current;
      send({
        type: 'init',
        workspaceId: workspace.ref.id,
        source,
        attachment,
        writable: workspace.writable,
        initialPosition,
        user,
        jump: initialJump,
      });
    } else {
      send({
        type: 'set-source',
        source,
        writable: workspace.writable,
      });
    }
  }, [
    webReady,
    docKey,
    source,
    attachment,
    workspace.writable,
    workspace.ref.id,
    send,
  ]);

  useEffect(() => {
    if (!webReady || initializedKeyRef.current !== docKey || !jump) return;
    send({ type: 'jump', jump });
  }, [jump, webReady, docKey, send]);

  async function handleMessage(event: WebViewMessageEvent) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(event.nativeEvent.data) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      initializedKeyRef.current = '';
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
    } else if (msg.type === 'fail' && typeof msg.message === 'string') {
      workspace.fail(msg.message);
    } else if (msg.type === 'rpc' && typeof msg.id === 'number') {
      const id = msg.id;
      const page = generation.current;
      const method = String(msg.method ?? '');
      const args = Array.isArray(msg.args) ? msg.args : [];
      try {
        const result = await readAttachment(
          method,
          args,
          workspace.ref.id,
          'pdf',
          (hash) => hash === attachment.sha256,
        );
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
    }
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
        <IconButton
          icon="arrow.left"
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
            onPress={() => setPickerOpen(true)}
            style={[
              styles.attachmentButton,
              {
                borderColor: theme.border,
                backgroundColor: theme.background,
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
        {workspace.session && status !== 'Synced' ? (
          <Text style={[styles.status, { color: theme.mutedForeground }]}>
            {status}
          </Text>
        ) : null}
        {workspace.writable ? (
          <IconButton
            icon="text.badge.plus"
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
          <WebView
            ref={webRef}
            source={{ html }}
            originWhitelist={['*']}
            onShouldStartLoadWithRequest={({ url }) => url === 'about:blank'}
            onContentProcessDidTerminate={() => webRef.current?.reload()}
            onError={({ nativeEvent }) =>
              workspace.fail(nativeEvent.description)
            }
            javaScriptEnabled
            bounces={false}
            overScrollMode="never"
            allowsLinkPreview={false}
            onMessage={(e) => void handleMessage(e)}
            style={[styles.webview, { backgroundColor: theme.background }]}
          />
        )}
      </View>

      {pickerOpen ? (
        <Modal
          visible
          transparent
          animationType="fade"
          onRequestClose={() => setPickerOpen(false)}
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
                    style={[
                      styles.pickerOption,
                      active && { backgroundColor: theme.accent },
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
    paddingHorizontal: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: {
    flex: 1,
    fontSize: 14,
    fontWeight: '600',
  },
  attachmentButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 30,
    paddingHorizontal: 10,
    borderRadius: 6,
    borderWidth: 1,
  },
  status: {
    fontSize: 12,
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
  },
  pickerOption: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 6,
  },
  pickerText: {
    fontSize: 14,
    fontWeight: '500',
  },
});
