import { useState } from 'react';
import { StatusBar } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { HomeScreen } from './screens/HomeScreen';
import { WorkspaceScreen } from './screens/WorkspaceScreen';
import { useTheme } from './theme';
import type { Workspace } from './workspace/workspace';

export default function App() {
  const theme = useTheme();
  const [workspace, setWorkspace] = useState<Workspace | null>(null);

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
          <HomeScreen onOpenWorkspace={setWorkspace} />
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
