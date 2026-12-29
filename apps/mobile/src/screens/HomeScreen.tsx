import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { Session } from '../api';
import { Icon } from '../components/Icon';
import { LoginSheet, NameSheet } from '../components/Sheets';
import { ErrorBanner, IconButton, PrimaryButton } from '../components/Ui';
import { device } from '../device';
import { useTheme } from '../theme';
import {
  accountKey,
  Workspace,
  type WorkspaceRef,
} from '../workspace/workspace';

export function HomeScreen({
  onOpenWorkspace,
}: {
  onOpenWorkspace: (workspace: Workspace) => void;
}) {
  const theme = useTheme();
  const [local, setLocal] = useState<WorkspaceRef[]>([]);
  const [hosted, setHosted] = useState<WorkspaceRef[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  const [dialog, setDialog] = useState<'' | 'login' | 'create'>('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([device.read('home', 'local'), device.session()])
      .then(([savedLocal, savedSession]) => {
        if (cancelled) return;
        setLocal(JSON.parse(savedLocal ?? '[]') as WorkspaceRef[]);
        setSession(savedSession);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!session) {
      setHosted([]);
      return;
    }
    let cancelled = false;
    const key = accountKey(session);
    async function load() {
      const cache = await device.read('home', key);
      if (cancelled) return;
      setHosted(JSON.parse(cache ?? '[]') as WorkspaceRef[]);
      try {
        const list = await device.workspaces();
        if (cancelled) return;
        setHosted(list);
        await device.write('home', [[key, JSON.stringify(list)]]);
      } catch {
        if (!cancelled) {
          setError(
            'Could not refresh workspaces. Saved workspaces are available offline.',
          );
        }
      }
    }
    void load().catch((error) => {
      if (!cancelled) setError(String(error));
    });
    return () => {
      cancelled = true;
    };
  }, [session]);

  async function openRef(ref: WorkspaceRef, remote = false, create = false) {
    setBusy(true);
    setError('');
    const ws = new Workspace(ref, remote ? session : null, device);
    try {
      await ws.open(create);
      if (create) {
        const next = [ref, ...local];
        await device.write('home', [['local', JSON.stringify(next)]]);
        setLocal(next);
      }
      onOpenWorkspace(ws);
    } catch (e) {
      ws.close();
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={[styles.screen, { backgroundColor: theme.background }]}>
      {error ? (
        <ErrorBanner message={error} onPress={() => setError('')} />
      ) : null}

      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.container}>
          <View style={styles.brandRow}>
            <Image
              source={require('../../assets/icon.png')}
              style={styles.brandIcon}
            />
            <Text style={[styles.brandTitle, { color: theme.foreground }]}>
              Ziegel
            </Text>
            {busy ? (
              <ActivityIndicator
                size="small"
                color={theme.primary}
                style={{ marginLeft: 'auto' }}
              />
            ) : null}
          </View>

          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: theme.foreground }]}>
              Synced workspaces
            </Text>
            {session ? (
              <Pressable
                disabled={busy}
                onPress={() => {
                  setBusy(true);
                  void device
                    .logout()
                    .then(() => setSession(null))
                    .catch((error) => setError(String(error)))
                    .finally(() => setBusy(false));
                }}
                style={({ pressed }) => [
                  styles.ghostButton,
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Text
                  style={[
                    styles.ghostButtonText,
                    { color: theme.mutedForeground },
                  ]}
                >
                  Sign out
                </Text>
              </Pressable>
            ) : (
              <PrimaryButton
                title="Sign in"
                disabled={busy}
                onPress={() => setDialog('login')}
              />
            )}
          </View>

          {session ? (
            <Text
              style={[styles.accountEmail, { color: theme.mutedForeground }]}
            >
              {session.user.email}
            </Text>
          ) : null}

          <View style={styles.list}>
            {hosted.map((ref) => (
              <Pressable
                key={ref.id}
                disabled={busy}
                onPress={() => void openRef(ref, true)}
                style={({ pressed }) => [
                  styles.entryRow,
                  {
                    backgroundColor: pressed ? theme.accent : theme.card,
                    borderColor: theme.border,
                  },
                ]}
              >
                <Icon name="cloud" size={18} color={theme.mutedForeground} />
                <Text
                  numberOfLines={1}
                  style={[styles.entryTitle, { color: theme.foreground }]}
                >
                  {ref.name}
                </Text>
                <Icon
                  name="chevron.right"
                  size={14}
                  color={theme.mutedForeground}
                />
              </Pressable>
            ))}
          </View>

          <View style={[styles.sectionHeader, { marginTop: 28 }]}>
            <Text style={[styles.sectionTitle, { color: theme.foreground }]}>
              On this device
            </Text>
            <IconButton
              icon="plus"
              label="New workspace"
              disabled={busy}
              onPress={() => setDialog('create')}
            />
          </View>

          <View style={styles.list}>
            {local.map((ref) => (
              <Pressable
                key={ref.id}
                disabled={busy}
                onPress={() => void openRef(ref, false)}
                style={({ pressed }) => [
                  styles.entryRow,
                  {
                    backgroundColor: pressed ? theme.accent : theme.card,
                    borderColor: theme.border,
                  },
                ]}
              >
                <Icon name="folder" size={18} color={theme.mutedForeground} />
                <Text
                  numberOfLines={1}
                  style={[styles.entryTitle, { color: theme.foreground }]}
                >
                  {ref.name}
                </Text>
                <Icon
                  name="chevron.right"
                  size={14}
                  color={theme.mutedForeground}
                />
              </Pressable>
            ))}

            {!local.length ? (
              <Pressable
                disabled={busy}
                onPress={() => setDialog('create')}
                style={({ pressed }) => [
                  styles.entryRow,
                  {
                    backgroundColor: pressed ? theme.accent : theme.card,
                    borderColor: theme.border,
                  },
                ]}
              >
                <Icon
                  name="folder.badge.plus"
                  size={18}
                  color={theme.primary}
                />
                <Text style={[styles.entryTitle, { color: theme.foreground }]}>
                  Create a local workspace
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </ScrollView>

      {dialog === 'create' ? (
        <NameSheet
          title="New workspace"
          placeholder="Workspace name"
          onClose={() => setDialog('')}
          onSave={(name) =>
            void openRef({ id: crypto.randomUUID(), name }, false, true)
          }
        />
      ) : null}

      {dialog === 'login' ? (
        <LoginSheet
          onClose={() => setDialog('')}
          onDone={(next) => {
            setSession(next);
            setDialog('');
          }}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  content: {
    paddingHorizontal: 24,
    paddingVertical: 32,
    alignItems: 'center',
  },
  container: {
    width: '100%',
    maxWidth: 520,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    marginBottom: 32,
  },
  brandIcon: {
    width: 44,
    height: 44,
    borderRadius: 11,
  },
  brandTitle: {
    fontSize: 28,
    fontWeight: '600',
    letterSpacing: -0.4,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  accountEmail: {
    fontSize: 13,
    marginBottom: 10,
  },
  ghostButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  ghostButtonText: {
    fontSize: 13,
    fontWeight: '500',
  },
  list: {
    gap: 8,
  },
  entryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  entryTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: '500',
  },
});
