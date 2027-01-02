import { type AccountBilling, callbackCode } from '@ziegel-app/sync-protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Image,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { Session } from '../api';
import { Icon } from '../components/Icon';
import { NameSheet } from '../components/Sheets';
import { ErrorBanner, IconButton, PrimaryButton } from '../components/Ui';
import {
  device,
  invitePreview,
  joinInvite,
  login,
  openAccount,
  refreshSession,
} from '../device';
import { useTheme } from '../theme';
import {
  accountKey,
  Workspace,
  type WorkspaceRef,
} from '../workspace/workspace';

let initialLinkRead = false;

function billingStatusLabel(billing: AccountBilling | undefined): string {
  if (!billing?.enabled) return '';
  switch (billing.status) {
    case 'active':
    case 'trialing':
      return billing.plan?.kind === 'yearly-pass'
        ? 'Yearly pass'
        : 'Monthly plan';
    case 'comped':
      return 'Complimentary access';
    case 'past_due':
      return billing.entitled ? 'Payment issue' : 'Payment overdue';
    case 'unpaid':
      return 'Payment failed';
    case 'canceled':
      return 'Subscription ended';
    default:
      return 'No active plan';
  }
}

export function HomeScreen({
  onOpenWorkspace,
  pendingInvite,
}: {
  pendingInvite: string;
  onOpenWorkspace: (workspace: Workspace) => void;
}) {
  const theme = useTheme();
  const [local, setLocal] = useState<WorkspaceRef[]>([]);
  const [hosted, setHosted] = useState<WorkspaceRef[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  const [dialog, setDialog] = useState<'' | 'create'>('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [invite, setInvite] = useState(pendingInvite);
  const mountedRef = useRef(true);
  const sequenceRef = useRef(0);
  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;
  const user = session?.user;
  const details = user && 'billing' in user ? user : null;
  const billingLabel = billingStatusLabel(details?.billing);
  const needsBillingPortal =
    details?.billing.enabled &&
    (details.billing.status === 'past_due' ||
      details.billing.status === 'unpaid');

  const refresh = useCallback(() => {
    const id = ++sequenceRef.current;
    void refreshSession()
      .then((result) => {
        if (mountedRef.current && id === sequenceRef.current)
          setSession(result);
      })
      .catch((e) => {
        if (mountedRef.current)
          setError(e instanceof Error ? e.message : String(e));
      });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    function handle(url: string) {
      const code = callbackCode(url);
      if (code)
        void login
          .finish(code)
          .then((next) => {
            if (!mountedRef.current) return;
            sequenceRef.current++;
            setSession(next);
            refresh();
          })
          .catch((e) => {
            if (mountedRef.current)
              setError(e instanceof Error ? e.message : String(e));
          });
      const match = /^ziegel:\/\/join\/([A-Za-z0-9_-]{43})$/.exec(url);
      if (match) setInvite(match[1]);
      if (
        /^ziegel:\/\/billing\/return\?status=(success|cancel|portal)$/.test(url)
      )
        refresh();
    }
    const links = Linking.addEventListener('url', (event) => handle(event.url));
    const app = AppState.addEventListener('change', (value) => {
      if (value === 'active') refresh();
    });
    void Linking.getInitialURL().then((url) => {
      if (!mountedRef.current || initialLinkRead) return;
      initialLinkRead = true;
      if (url) handle(url);
    });
    return () => {
      links.remove();
      app.remove();
    };
  }, [refresh]);
  useEffect(() => {
    if (!invite || !session) return;
    setInvite('');
    void invitePreview(invite)
      .then((result) =>
        Alert.alert(
          `Join ${result.workspaceName}?`,
          `${result.role} · ${session.user.email}`,
          [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Join',
              onPress: () => {
                void joinInvite(invite)
                  .then(() => refresh())
                  .catch((e) => {
                    if (mountedRef.current)
                      setError(e instanceof Error ? e.message : String(e));
                  });
              },
            },
          ],
        ),
      )
      .catch((e) => {
        if (mountedRef.current)
          setError(e instanceof Error ? e.message : String(e));
      });
  }, [invite, session, refresh]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([device.read('home', 'local'), device.session()])
      .then(([savedLocal, savedSession]) => {
        if (cancelled) return;
        setLocal(JSON.parse(savedLocal ?? '[]') as WorkspaceRef[]);
        if (sequenceRef.current === 0) setSession(savedSession);
        if (savedSession) refresh();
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
  }, [refresh]);

  const sessionOrigin = session?.origin;
  const sessionUserId = session?.user.id;
  useEffect(() => {
    if (!sessionOrigin || !sessionUserId) {
      setHosted([]);
      return;
    }
    const current = sessionRef.current;
    if (!current) return;
    let cancelled = false;
    const key = accountKey(current);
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
      if (!cancelled)
        setError(error instanceof Error ? error.message : String(error));
    });
    return () => {
      cancelled = true;
    };
  }, [sessionOrigin, sessionUserId]);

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
              <View style={styles.headerActions}>
                <Pressable
                  disabled={busy}
                  onPress={() =>
                    void openAccount('account').catch((e) =>
                      setError(String(e)),
                    )
                  }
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
                    Account
                  </Text>
                </Pressable>
                <Pressable
                  disabled={busy}
                  onPress={() => {
                    sequenceRef.current++;
                    setBusy(true);
                    void device
                      .logout()
                      .then(() => {
                        if (mountedRef.current) setSession(null);
                      })
                      .catch((error) => {
                        if (mountedRef.current)
                          setError(
                            error instanceof Error
                              ? error.message
                              : String(error),
                          );
                      })
                      .finally(() => {
                        if (mountedRef.current) setBusy(false);
                      });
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
              </View>
            ) : (
              <PrimaryButton
                title="Sign in"
                disabled={busy}
                onPress={() => {
                  setError('');
                  setBusy(true);
                  void login
                    .start()
                    .then((result) => {
                      if (!mountedRef.current || result.status !== 'signed-in')
                        return;
                      sequenceRef.current++;
                      setSession(result.session);
                      refresh();
                    })
                    .catch((e) => {
                      if (mountedRef.current)
                        setError(e instanceof Error ? e.message : String(e));
                    })
                    .finally(() => {
                      if (mountedRef.current) setBusy(false);
                    });
                }}
              />
            )}
          </View>

          {session ? (
            <Text
              style={[styles.accountEmail, { color: theme.mutedForeground }]}
            >
              {session.user.name} · {session.user.email}
              {billingLabel ? ` · ${billingLabel}` : ''}
            </Text>
          ) : null}

          {invite && !session ? (
            <Text style={[styles.accountEmail, { color: theme.foreground }]}>
              Sign in to review the invitation.
            </Text>
          ) : null}

          {needsBillingPortal ? (
            <Pressable
              disabled={busy}
              onPress={() =>
                void openAccount('account').catch((e) => setError(String(e)))
              }
              style={({ pressed }) => [
                styles.entryRow,
                styles.billingRow,
                {
                  backgroundColor: pressed ? theme.accent : theme.card,
                  borderColor: theme.border,
                },
              ]}
            >
              <Icon name="info.circle" size={17} color={theme.primary} />
              <Text style={[styles.entryTitle, { color: theme.foreground }]}>
                Manage billing
              </Text>
              <Icon
                name="chevron.right"
                size={14}
                color={theme.mutedForeground}
              />
            </Pressable>
          ) : details?.billing.enabled && !details.billing.entitled ? (
            <Pressable
              disabled={busy}
              onPress={() =>
                void openAccount('subscribe').catch((e) => setError(String(e)))
              }
              style={({ pressed }) => [
                styles.entryRow,
                styles.billingRow,
                {
                  backgroundColor: pressed ? theme.accent : theme.card,
                  borderColor: theme.border,
                },
              ]}
            >
              <Icon name="cloud" size={17} color={theme.primary} />
              <Text style={[styles.entryTitle, { color: theme.foreground }]}>
                Subscribe to Ziegel Sync
              </Text>
              <Icon
                name="chevron.right"
                size={14}
                color={theme.mutedForeground}
              />
            </Pressable>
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
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  accountEmail: {
    fontSize: 13,
    marginBottom: 10,
  },
  billingRow: {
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
