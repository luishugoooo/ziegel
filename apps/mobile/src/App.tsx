import { useEffect, useState } from 'react';
import { Alert, Linking, StatusBar } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { HomeScreen } from './screens/HomeScreen';
import { WorkspaceScreen } from './screens/WorkspaceScreen';
import { useTheme } from './theme';
import type { Workspace } from './workspace/workspace';

export default function App() {
  const theme = useTheme();
  const [workspace, setWorkspace] = useState<Workspace | null>(null);

  const [invite, setInvite] = useState('');
  useEffect(() => {
    if (!workspace) return;
    const subscription = Linking.addEventListener('url', ({ url }) => {
      const match = /^ziegel:\/\/join\/([A-Za-z0-9_-]{43})$/.exec(url);
      if (!match) return;
      setInvite(match[1]);
      Alert.alert(
        'Workspace invitation',
        'Return to your workspace list to review this invitation.',
      );
    });
    return () => subscription.remove();
  }, [workspace]);

  return (
    <SafeAreaProvider>
      <SafeAreaView
        style={{ flex: 1, backgroundColor: theme.sidebar }}
        edges={['top', 'left', 'right', 'bottom']}
      >
        <StatusBar barStyle={theme.dark ? 'light-content' : 'dark-content'} />
        {workspace ? (
          <WorkspaceScreen
            workspace={workspace}
            onExit={() => {
              workspace.close();
              setWorkspace(null);
            }}
          />
        ) : (
          <HomeScreen
            pendingInvite={invite}
            onOpenWorkspace={(next) => {
              setInvite('');
              setWorkspace(next);
            }}
          />
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
