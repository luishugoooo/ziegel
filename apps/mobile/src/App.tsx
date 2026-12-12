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
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import type { RequestMessage } from './api';
import { device } from './device';

type PencilEvents = { shortcut: (event: { action: string }) => void };
const pencil =
  requireOptionalNativeModule<InstanceType<typeof NativeModule<PencilEvents>>>(
    'ZiegelPencil',
  );
export default function App() {
  const dark = useColorScheme() === 'dark';
  const ref = useRef<WebView<unknown>>(null);
  const [source, setSource] = useState<{ html: string }>();
  const [error, setError] = useState('');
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
  async function dispatch(message: string) {
    const { id, method, args } = JSON.parse(message) as RequestMessage;
    if (!Object.hasOwn(device, method)) return;
    const view = ref.current;
    let result: { id: number; value?: unknown; error?: string };
    try {
      result = { id, value: await Reflect.apply(device[method], device, args) };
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
        {source ? (
          <WebView<unknown>
            ref={ref}
            source={source}
            originWhitelist={['*']}
            onShouldStartLoadWithRequest={(r) =>
              r.url === 'about:blank' || r.url.startsWith('data:text/html')
            }
            onMessage={(e) => void dispatch(e.nativeEvent.data)}
            onContentProcessDidTerminate={() => ref.current?.reload()}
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
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
