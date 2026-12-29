import { type NativeModule, requireOptionalNativeModule } from 'expo';
import { Asset } from 'expo-asset';
import { File } from 'expo-file-system';
import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  StatusBar,
  Text,
  useColorScheme,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import {
  getNativeCanvasView,
  type ZiegelCanvasViewHandle,
} from '../modules/ziegel-canvas';
import type {
  CanvasMountConfig,
  CanvasRect,
  CanvasUpdatePatch,
  RequestMessage,
} from './api';
import { device } from './device';

type PencilEvents = { shortcut: (event: { action: string }) => void };
type PencilModule = InstanceType<typeof NativeModule<PencilEvents>> & {
  setSuspended?: (suspended: boolean) => void;
};
const pencil = requireOptionalNativeModule<PencilModule>('ZiegelPencil');
const NativeCanvasView = getNativeCanvasView();

interface MountedCanvasState {
  docId: string;
  sessionId: string;
  rect: CanvasRect;
  writable: boolean;
  visible: boolean;
  paper: string;
}

export default function App() {
  const dark = useColorScheme() === 'dark';
  const ref = useRef<WebView<unknown>>(null);
  const canvasRef = useRef<ZiegelCanvasViewHandle | null>(null);
  const [source, setSource] = useState<{ html: string }>();
  const [error, setError] = useState('');
  const [canvasState, setCanvasState] = useState<MountedCanvasState | null>(
    null,
  );
  const canvasStateRef = useRef<MountedCanvasState | null>(null);
  const canvasQueue = useRef(Promise.resolve());
  const mounting = useRef<{
    sessionId: string;
    nativeMounted: boolean;
    resolve: (handle: ZiegelCanvasViewHandle) => void;
    reject: (error: Error) => void;
  } | null>(null);
  function tryResolveMount() {
    const pending = mounting.current;
    if (
      pending?.nativeMounted &&
      pending.sessionId === canvasStateRef.current?.sessionId &&
      canvasRef.current
    ) {
      mounting.current = null;
      pending.resolve(canvasRef.current);
    }
  }
  function showCanvas(state: MountedCanvasState | null) {
    canvasStateRef.current = state;
    setCanvasState(state);
  }

  const emitCanvasEvent = (detail: Record<string, unknown>) => {
    ref.current?.injectJavaScript(
      `window.dispatchEvent(new CustomEvent('ziegel-canvas',{detail:${JSON.stringify(detail)}}));true;`,
    );
  };

  useEffect(() => {
    Asset.fromModule(require('../dist/workspace.html'))
      .downloadAsync()
      .then(async (asset) =>
        setSource({ html: await new File(asset.localUri ?? asset.uri).text() }),
      )
      .catch((e) => setError(String(e)));
    const shortcuts = pencil?.addListener('shortcut', ({ action }) => {
      ref.current?.injectJavaScript(
        `window.dispatchEvent(new CustomEvent('ziegel-pencil',{detail:${JSON.stringify(action)}}));true;`,
      );
    });
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      ref.current?.injectJavaScript(
        "window.dispatchEvent(new Event('ziegel-back'));true;",
      );
      return true;
    });
    return () => {
      shortcuts?.remove();
      back.remove();
    };
  }, []);

  // Suspend PDF Pencil double-tap shortcut while the native PencilKit canvas owns input.
  const ownsPencil = Boolean(canvasState?.visible && canvasState.writable);
  useEffect(() => {
    pencil?.setSuspended?.(ownsPencil);
    return () => {
      if (ownsPencil) pencil?.setSuspended?.(false);
    };
  }, [ownsPencil]);

  // Wait for both the React ref and Fabric's native UIView mount (onReady / onLayout)
  // before calling Expo view AsyncFunctions on the native tag.
  useEffect(() => {
    const pending = mounting.current;
    if (
      pending?.nativeMounted &&
      pending.sessionId === canvasState?.sessionId &&
      canvasRef.current
    ) {
      mounting.current = null;
      pending.resolve(canvasRef.current);
    }
  }, [canvasState?.sessionId]);

  async function handleCanvasMethod(
    method: RequestMessage['method'],
    args: unknown[],
  ): Promise<{ handled: boolean; value?: unknown }> {
    switch (method) {
      case 'canvasSupported':
        return { handled: true, value: Boolean(NativeCanvasView) };
      case 'canvasMount': {
        const config = args[0] as CanvasMountConfig;
        if (
          !NativeCanvasView ||
          !config ||
          config.rect.width <= 0 ||
          config.rect.height <= 0
        ) {
          throw new Error('Canvas view unavailable.');
        }
        const { docId, sessionId, rect, writable, visible, paper } = config;
        try {
          const handle = await new Promise<ZiegelCanvasViewHandle>(
            (resolve, reject) => {
              mounting.current = {
                sessionId,
                nativeMounted: false,
                resolve,
                reject,
              };
              showCanvas({ docId, sessionId, rect, writable, visible, paper });
            },
          );
          await handle.setSession(docId, sessionId, writable, visible);
          await handle.loadSnapshot(
            config.snapshotJson,
            config.clearUndo ?? true,
          );
          if (config.cardsJson) await handle.setCards(config.cardsJson);
        } catch (error) {
          showCanvas(null);
          throw error;
        }
        return { handled: true };
      }
      case 'canvasFinish': {
        if (canvasStateRef.current?.sessionId !== args[0])
          return { handled: true, value: [] };
        try {
          return {
            handled: true,
            value: (await canvasRef.current?.finishSession()) ?? [],
          };
        } finally {
          showCanvas(null);
        }
      }
      case 'canvasUpdate': {
        const patch = args[0] as CanvasUpdatePatch | undefined;
        const current = canvasStateRef.current;
        if (
          !patch ||
          !current ||
          current.docId !== patch.docId ||
          current.sessionId !== patch.sessionId
        ) {
          return { handled: true };
        }
        const nextWritable = patch.writable ?? current.writable;
        const nextVisible = patch.visible ?? current.visible;
        const nextPaper = patch.paper ?? current.paper;
        const nextRect = patch.rect ?? current.rect;
        if (
          nextWritable !== current.writable ||
          nextVisible !== current.visible ||
          nextPaper !== current.paper ||
          nextRect.x !== current.rect.x ||
          nextRect.y !== current.rect.y ||
          nextRect.width !== current.rect.width ||
          nextRect.height !== current.rect.height
        ) {
          showCanvas({
            ...current,
            writable: nextWritable,
            visible: nextVisible,
            paper: nextPaper,
            rect: nextRect,
          });
        }
        const handle = canvasRef.current;
        if (handle) {
          if (patch.acknowledgedRevision !== undefined)
            await handle.acknowledge(patch.acknowledgedRevision);
          if (
            nextWritable !== current.writable ||
            nextVisible !== current.visible
          ) {
            await handle.setSession(
              current.docId,
              current.sessionId,
              nextWritable,
              nextVisible,
            );
          }
          if (patch.width !== undefined) await handle.setWidth(patch.width);
          if (patch.paper !== undefined && patch.paper !== current.paper) {
            await handle.setPaper(patch.paper);
          }
          if (patch.snapshotJson !== undefined) {
            await handle.loadSnapshot(
              patch.snapshotJson,
              patch.clearUndo ?? false,
            );
          } else if (patch.remoteOpsJson !== undefined) {
            await handle.applyRemoteOps(patch.remoteOpsJson);
          }
          if (patch.cardsJson !== undefined) {
            await handle.setCards(patch.cardsJson);
          }
        }
        return { handled: true };
      }
      case 'canvasUndo':
        if (canvasStateRef.current?.sessionId === args[0])
          await canvasRef.current?.undo();
        return { handled: true };
      case 'canvasRedo':
        if (canvasStateRef.current?.sessionId === args[0])
          await canvasRef.current?.redo();
        return { handled: true };
      default:
        return { handled: false };
    }
  }

  async function dispatch(message: string) {
    const { id, method, args } = JSON.parse(message) as RequestMessage;
    if (!Object.hasOwn(device, method)) return;
    const view = ref.current;
    let result: { id: number; value?: unknown; error?: string };
    try {
      if (method.startsWith('canvas')) {
        const request = canvasQueue.current.then(() =>
          handleCanvasMethod(method, args),
        );
        canvasQueue.current = request.then(
          () => {},
          () => {},
        );
        const overlay = await request;
        result = { id, value: overlay.value };
      } else {
        result = {
          id,
          value: await Reflect.apply(device[method], device, args),
        };
      }
    } catch (e) {
      result = { id, error: e instanceof Error ? e.message : String(e) };
    }
    view?.injectJavaScript(
      `window.ziegelReply?.(${JSON.stringify(result)});true;`,
    );
  }

  return (
    <SafeAreaProvider>
      <StatusBar barStyle={dark ? 'light-content' : 'dark-content'} />
      <SafeAreaView
        style={{ flex: 1, backgroundColor: dark ? '#1c1612' : '#fbf9f5' }}
      >
        <View style={{ flex: 1, position: 'relative' }}>
          {source ? (
            <WebView<unknown>
              ref={ref}
              source={source}
              originWhitelist={['*']}
              onShouldStartLoadWithRequest={(r) =>
                r.url === 'about:blank' || r.url.startsWith('data:text/html')
              }
              onMessage={(e) => void dispatch(e.nativeEvent.data)}
              onContentProcessDidTerminate={() => {
                mounting.current?.reject(new Error('Workspace reloaded.'));
                mounting.current = null;
                showCanvas(null);
                ref.current?.reload();
              }}
              allowFileAccess={false}
              setSupportMultipleWindows={false}
              bounces={false}
              scrollEnabled={false}
              keyboardDisplayRequiresUserAction={false}
              hideKeyboardAccessoryView={true}
            />
          ) : error ? (
            <Text>{error}</Text>
          ) : (
            <ActivityIndicator />
          )}

          {NativeCanvasView &&
          canvasState &&
          canvasState.rect.width > 0 &&
          canvasState.rect.height > 0 ? (
            <NativeCanvasView
              key={canvasState.sessionId}
              ref={canvasRef}
              docId={canvasState.docId}
              pointerEvents={canvasState.visible ? 'auto' : 'none'}
              style={{
                position: 'absolute',
                left: canvasState.rect.x,
                top: canvasState.rect.y,
                width: canvasState.rect.width,
                height: canvasState.rect.height,
                opacity: canvasState.visible ? 1 : 0,
              }}
              onReady={() => {
                if (mounting.current?.sessionId === canvasState.sessionId) {
                  mounting.current.nativeMounted = true;
                  tryResolveMount();
                }
              }}
              onLayout={() => {
                if (mounting.current?.sessionId === canvasState.sessionId) {
                  mounting.current.nativeMounted = true;
                  tryResolveMount();
                }
              }}
              onLocalOps={({ nativeEvent }) =>
                emitCanvasEvent({ type: 'local-ops', ...nativeEvent })
              }
              onHistoryChange={({ nativeEvent }) =>
                emitCanvasEvent({ type: 'history', ...nativeEvent })
              }
              onItemAction={({ nativeEvent }) =>
                emitCanvasEvent({ type: 'item-action', ...nativeEvent })
              }
              onError={({ nativeEvent }) =>
                emitCanvasEvent({ type: 'error', ...nativeEvent })
              }
            />
          ) : null}
        </View>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
