<script lang="ts">
  import type {
    InvitePreviewResponse,
    MemberRole,
    ProjectInvite,
    ProjectMember,
  } from '@ziegel-app/sync-protocol';
  import { Check, Copy, FolderOpen, Trash2 } from 'lucide-svelte';
  import { untrack } from 'svelte';
  import type { SyncAccount, SyncStatus } from '../../../../shared/ipc';
  import { billingPlanSummary } from '../../lib/billing-copy';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import Input from '../ui/Input.svelte';
  import Select from '../ui/Select.svelte';

  const roleOptions: { value: MemberRole; label: string }[] = [
    { value: 'editor', label: 'Editor' },
    { value: 'viewer', label: 'Viewer' },
  ];

  interface Props {
    open?: boolean;
    mode?: 'share' | 'join';
    initialToken?: string;
    initialTokenNonce?: number;
  }

  let {
    open = $bindable(false),
    mode = $bindable<'share' | 'join'>('share'),
    initialToken = '',
    initialTokenNonce = 0,
  }: Props = $props();

  const api = window.ziegel.sync;
  let account = $state<SyncAccount>();
  let status = $state<SyncStatus>({ state: 'unlinked' });
  let email = $state('');
  let code = $state('');
  let authMethod = $state<'email' | 'passkey'>();
  let busy = $state(false);
  let error = $state('');
  let previewSeq = 0;
  let pendingReload = false;

  // Share mode state
  let inviteRole = $state<MemberRole>('editor');
  let copiedInvite = $state(false);
  let members = $state<ProjectMember[]>([]);
  let invites = $state<ProjectInvite[]>([]);

  // Join mode state
  let inviteInput = $state('');
  let preview = $state<InvitePreviewResponse>();
  let previewedInput = $state('');
  let useCustomFolder = $state(false);
  let customFolderPath = $state('');
  let joinOfflinePdfs = $state(false);

  let linked = $derived(Boolean(status.remoteProjectId));
  let isOwner = $derived(status.role === 'owner');
  let billing = $derived(account?.billing?.enabled ? account.billing : undefined);
  let billingBlocked = $derived(Boolean(billing && !billing.entitled));
  let billingNeedsPaymentFix = $derived(
    Boolean(
      billing?.hasCustomer &&
        (billing.status === 'past_due' || billing.status === 'unpaid'),
    ),
  );
  let keepPdfs = $derived(status.blobPolicy === 'offline-all');
  let title = $derived(mode === 'join' ? 'Join synced project' : 'Share & sync');
  let statusLabel = $derived(
    {
      unlinked: 'Local project',
      offline: 'Offline',
      'signed-out': 'Sign in to sync',
      paused: 'Paused',
      'billing-paused': 'Paused (billing)',
      connecting: 'Connecting…',
      backoff: 'Reconnecting…',
      'catching-up': 'Syncing…',
      ready: 'Connected',
      revoked: 'Access removed',
      'fenced-update-required': 'Update required',
      failed: 'Sync failed',
    }[status.state],
  );

  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      await action();
    } catch (cause) {
      if (!pendingReload) error = errorMessage(cause);
    } finally {
      busy = false;
      if (pendingReload && open) {
        pendingReload = false;
        void run(load);
      }
    }
  }

  function scheduleLoad() {
    previewSeq += 1;
    if (busy) {
      pendingReload = true;
      return;
    }
    void run(load);
  }

  function isInviteActive(invite: ProjectInvite, now = Date.now()) {
    return (
      !invite.revokedAt &&
      invite.uses < invite.maxUses &&
      Date.parse(invite.expiresAt) > now
    );
  }

  async function refreshRemoteLists() {
    if (!account?.user || !status.remoteProjectId) {
      members = [];
      invites = [];
      return;
    }
    const [memberRes, inviteRes] = await Promise.all([
      api.listMembers().catch(() => ({ members: [] })),
      status.role === 'owner'
        ? api.listInvites().catch(() => ({ invites: [] }))
        : Promise.resolve({ invites: [] }),
    ]);
    const now = Date.now();
    members = memberRes.members;
    invites = inviteRes.invites.filter((invite) => isInviteActive(invite, now));
  }

  async function previewInviteToken(value: string, expectedSeq: number) {
    const nextPreview = await api.previewInvite(value);
    if (expectedSeq !== previewSeq || inviteInput.trim() !== value) return;
    preview = nextPreview;
    previewedInput = value;
  }

  async function load() {
    const seq = ++previewSeq;
    const [nextAccount, nextStatus] = await Promise.all([
      api.refreshAccount().catch(() => api.getAccount()),
      api.getStatus(),
    ]);
    account = nextAccount;
    status = nextStatus;
    await refreshRemoteLists();
    if (seq !== previewSeq) return;
    const value = inviteInput.trim();
    if (mode === 'join' && account?.user && value && value !== previewedInput) {
      await previewInviteToken(value, seq);
    }
  }

  $effect(() => {
    if (!open) {
      pendingReload = false;
      return;
    }
    const currentMode = mode;
    const token = initialToken;
    void initialTokenNonce;
    untrack(() => {
      error = '';
      copiedInvite = false;
      if (currentMode === 'join' && token) {
        inviteInput = token;
        preview = undefined;
        previewedInput = '';
      }
      scheduleLoad();
    });
    const offStatus = window.ziegel.events.onSyncStatusUpdated((next) => {
      const projectChanged = status.remoteProjectId !== next.remoteProjectId;
      status = next;
      if (projectChanged) {
        copiedInvite = false;
        void refreshRemoteLists();
      }
    });
    const offAccount = window.ziegel.events.onSyncAccountUpdated?.((next) => {
      account = next;
    });
    const offDeepLink = window.ziegel.events.onSyncDeepLink((event) => {
      if (event.kind === 'auth-completed') {
        account = event.account;
        authMethod = undefined;
        code = '';
        scheduleLoad();
      } else if (event.kind === 'billing-return') {
        account = event.account;
        scheduleLoad();
      } else if (event.kind === 'auth-error' || event.kind === 'billing-error') {
        error = event.message;
      }
    });
    return () => {
      offStatus();
      offAccount?.();
      offDeepLink();
    };
  });

  async function completeSignIn() {
    account =
      authMethod === 'passkey'
        ? await api.completePasskeySignIn(code)
        : await api.verifyOtp(email, code);
    authMethod = undefined;
    code = '';
    await load();
  }

  async function copyInviteLink() {
    const result = await api.createInvite({
      role: inviteRole,
      maxUses: 1,
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    const url = new URL(`/join/${result.token}`, account?.endpointUrl).href;
    await navigator.clipboard.writeText(url);
    copiedInvite = true;
    await refreshRemoteLists();
    setTimeout(() => {
      copiedInvite = false;
    }, 2000);
  }

  async function pickFolder() {
    const picked = await api.pickJoinFolder();
    if (picked) {
      customFolderPath = picked;
      useCustomFolder = true;
    }
  }

  async function submitJoin() {
    const tokenOrUrl = previewedInput || inviteInput.trim();
    if (!tokenOrUrl) return;
    const joined = await workbench.changeProject(() =>
      api.joinProject({
        tokenOrUrl,
        ...(useCustomFolder && customFolderPath
          ? { customFolderPath }
          : {}),
        blobPolicy: joinOfflinePdfs ? 'offline-all' : 'lazy',
      }),
    );
    if (joined) {
      inviteInput = '';
      preview = undefined;
      previewedInput = '';
      customFolderPath = '';
      useCustomFolder = false;
      open = false;
    }
  }
</script>

<Dialog bind:open {title} {busy}>
  <div class="grid gap-3 text-sm">
    {#if account?.user}
      <div class="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span class="truncate">{account.user.name || account.user.email}</span>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onclick={() =>
            void run(async () => {
              account = await api.signOut();
              members = [];
              invites = [];
            })}
        >
          Sign out
        </Button>
      </div>
    {/if}

    {#if account && !account.user}
      {#if authMethod}
        <form
          class="grid gap-2"
          onsubmit={(event) => {
            event.preventDefault();
            if (code.trim()) void run(completeSignIn);
          }}
        >
          <Input
            aria-label={authMethod === 'email'
              ? 'Email sign-in code'
              : 'Browser sign-in code'}
            placeholder={authMethod === 'email'
              ? '6-digit code'
              : 'Code from browser'}
            inputmode={authMethod === 'email' ? 'numeric' : 'text'}
            autocomplete="one-time-code"
            bind:value={code}
            disabled={busy}
          />
          <div class="flex justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onclick={() => {
                authMethod = undefined;
                code = '';
              }}
            >
              Back
            </Button>
            <Button
              type="submit"
              size="sm"
              variant="default"
              disabled={busy || !code.trim()}
            >
              Sign in
            </Button>
          </div>
        </form>
      {:else}
        <form
          class="grid gap-2"
          onsubmit={(event) => {
            event.preventDefault();
            if (email.trim()) {
              void run(async () => {
                await api.requestOtp(email);
                authMethod = 'email';
              });
            }
          }}
        >
          <Input
            aria-label="Email address"
            type="email"
            placeholder="Email address"
            autocomplete="email"
            bind:value={email}
            disabled={busy}
          />
          <div class="flex justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onclick={() =>
                void run(async () => {
                  await api.startPasskeySignIn();
                  authMethod = 'passkey';
                })}
            >
              Use passkey
            </Button>
            <Button
              type="submit"
              size="sm"
              variant="default"
              disabled={busy || !email.trim()}
            >
              Send code
            </Button>
          </div>
        </form>
      {/if}
    {:else if account?.user && mode === 'share'}
      {#if !workbench.snapshot}
        <p class="text-xs text-muted-foreground">Open a project to share it.</p>
      {:else if !linked}
        <div class="grid gap-2.5 border-t pt-3">
          <div class="flex items-center justify-between gap-2">
            <span class="truncate text-xs text-muted-foreground">
              {workbench.snapshot.project.meta.name}
            </span>
            <Button
              variant="default"
              disabled={busy || billingBlocked}
              onclick={() =>
                void run(async () => {
                  await api.shareActiveProject();
                  await load();
                })}
            >
              Share project
            </Button>
          </div>
          {#if billingBlocked}
            <div class="flex flex-wrap items-center justify-between gap-2 rounded-sm border bg-muted/40 px-2.5 py-2">
              <span class="text-xs text-muted-foreground">
                {billing ? billingPlanSummary(billing) : 'Subscription required to start syncing'}
              </span>
              <div class="flex items-center gap-1.5">
                {#if billingNeedsPaymentFix}
                  <Button
                    size="sm"
                    variant="default"
                    disabled={busy}
                    onclick={() => void run(api.billingPortal)}
                  >
                    Update payment method
                  </Button>
                {:else}
                  <Button
                    size="sm"
                    variant="default"
                    disabled={busy}
                    onclick={() => void run(() => api.billingCheckout('monthly'))}
                  >
                    Monthly
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onclick={() => void run(() => api.billingCheckout('yearly'))}
                  >
                    Yearly
                  </Button>
                {/if}
              </div>
            </div>
          {/if}
        </div>
      {:else}
        <div class="flex items-center justify-between gap-2 border-t pt-3">
          <span class="text-xs text-muted-foreground" role="status">
            {statusLabel}{status.role ? ` · ${status.role[0].toUpperCase()}${status.role.slice(1)}` : ''}
          </span>
          {#if status.state === 'paused'}
            <Button
              size="sm"
              variant="default"
              disabled={busy}
              onclick={() => void run(api.resumePaused)}
            >
              Resume
            </Button>
          {:else if status.state === 'billing-paused'}
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onclick={() => void run(api.resumePaused)}
            >
              Retry sync
            </Button>
          {/if}
        </div>

        {#if status.state === 'billing-paused' && !isOwner}
          <p class="text-xs text-muted-foreground">
            Sync is paused until the project owner restores billing.
          </p>
        {:else if isOwner && billing && (billing.status === 'past_due' || !billing.entitled)}
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-sm border bg-muted/40 px-2.5 py-2">
            <span
              class="text-xs {billing.status === 'past_due'
                ? 'text-ziegel-warning'
                : 'text-muted-foreground'}"
            >
              {billingPlanSummary(billing)}
            </span>
            <div class="flex items-center gap-1.5">
              {#if billingNeedsPaymentFix}
                <Button
                  size="sm"
                  variant="default"
                  disabled={busy}
                  onclick={() => void run(api.billingPortal)}
                >
                  Update payment method
                </Button>
              {:else}
                <Button
                  size="sm"
                  variant="default"
                  disabled={busy}
                  onclick={() => void run(() => api.billingCheckout('monthly'))}
                >
                  Monthly
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onclick={() => void run(() => api.billingCheckout('yearly'))}
                >
                  Yearly
                </Button>
              {/if}
            </div>
          </div>
        {/if}

        {#if isOwner}
          <div class="flex items-center gap-2 border-t pt-3">
            <Select
              label="Invite role"
              options={roleOptions}
              bind:value={inviteRole}
              disabled={busy || status.state === 'billing-paused'}
              class="h-7 w-28 text-xs"
            />
            <Button
              variant={status.state === 'paused' || status.state === 'billing-paused' ? 'outline' : 'default'}
              class="ml-auto gap-1.5"
              disabled={busy || status.state === 'billing-paused'}
              onclick={() => void run(copyInviteLink)}
            >
              {#if copiedInvite}
                <Check size={13} strokeWidth={1.75} />
                Copied
              {:else}
                <Copy size={13} strokeWidth={1.75} />
                Copy invite link
              {/if}
            </Button>
          </div>

          {#if invites.length}
            <div class="grid gap-1 border-t pt-3">
              <span class="text-xs font-medium text-muted-foreground">
                Active invites
              </span>
              {#each invites as inv (inv.id)}
                <div class="flex h-7 items-center justify-between gap-2 text-xs">
                  <span class="truncate text-muted-foreground">
                    {inv.role === 'editor' ? 'Editor' : 'Viewer'} · {inv.uses}/{inv.maxUses} uses
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onclick={() =>
                      void run(async () => {
                        await api.revokeInvite(inv.id);
                        await refreshRemoteLists();
                      })}
                  >
                    Revoke
                  </Button>
                </div>
              {/each}
            </div>
          {/if}
        {/if}

        {#if members.length}
          <div class="grid gap-1 border-t pt-3">
            <span class="text-xs font-medium text-muted-foreground">Members</span>
            {#each members as member (member.userId)}
              {@const self = member.userId === account.user.id}
              <div class="flex h-7 items-center justify-between gap-2 text-xs">
                <span class="min-w-0 truncate">
                  {member.name}
                </span>
                <div class="flex shrink-0 items-center gap-1">
                  {#if isOwner && !self && member.role !== 'owner'}
                    <Select
                      label={`Role for ${member.name}`}
                      options={roleOptions}
                      value={member.role}
                      disabled={busy}
                      class="h-6 w-24 rounded-sm text-xs"
                      onValueChange={(nextValue) => {
                        const nextRole = nextValue as MemberRole;
                        if (nextRole === member.role) return;
                        void run(async () => {
                          await api.updateMemberRole(member.userId, nextRole);
                          await refreshRemoteLists();
                        });
                      }}
                    />
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={`Remove ${member.name}`}
                      disabled={busy}
                      onclick={() =>
                        void run(async () => {
                          await api.removeMember(member.userId);
                          await refreshRemoteLists();
                        })}
                    >
                      <Trash2 size={13} strokeWidth={1.75} />
                    </Button>
                  {:else}
                    <span class="text-muted-foreground">
                      {member.role[0].toUpperCase()}{member.role.slice(1)}
                    </span>
                  {/if}
                </div>
              </div>
            {/each}
          </div>
        {/if}

        <div class="border-t pt-3">
          <Checkbox
            label="Download all synced PDFs automatically"
            disabled={busy}
            bind:checked={
              () => keepPdfs,
              (checked) =>
                void run(() =>
                  api.setBlobPolicy(checked ? 'offline-all' : 'lazy'),
                )
            }
          />
        </div>

        <div class="flex items-center justify-end gap-1 border-t pt-3">
          {#if isOwner}
            <Button
              size="sm"
              variant="ghost"
              class="mr-auto text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={busy}
              onclick={() =>
                void run(async () => {
                  if (await api.deleteActiveProject()) {
                    await load();
                    void workbench.refreshRemoteProjects(true);
                  }
                })}
            >
              Delete from server
            </Button>
          {:else}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onclick={() =>
                void run(async () => {
                  await api.leaveActiveProject();
                  await load();
                })}
            >
              Leave project
            </Button>
          {/if}
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onclick={() =>
              void run(async () => {
                await api.unlinkActiveProject();
                await load();
              })}
          >
            Unlink folder
          </Button>
        </div>
      {/if}
    {:else if account?.user && mode === 'join'}
      <form
        class="grid gap-3 border-t pt-3"
        onsubmit={(event) => {
          event.preventDefault();
          if (preview && inviteInput.trim() === previewedInput) {
            void run(submitJoin);
          } else if (inviteInput.trim()) {
            void run(async () => {
              const seq = ++previewSeq;
              const value = inviteInput.trim();
              await previewInviteToken(value, seq);
            });
          }
        }}
      >
        <div class="flex items-center gap-2">
          <Input
            aria-label="Invite link or token"
            placeholder="Invite link or token"
            bind:value={inviteInput}
            disabled={busy}
          />
          {#if !preview || inviteInput.trim() !== previewedInput}
            <Button
              type="submit"
              size="sm"
              variant="default"
              disabled={busy || !inviteInput.trim()}
            >
              Preview
            </Button>
          {/if}
        </div>

        {#if preview && inviteInput.trim() === previewedInput}
          <div class="flex items-center justify-between gap-2 rounded-md border bg-muted/40 px-2.5 py-2 text-xs">
            <span class="truncate font-medium">{preview.projectName}</span>
            <span class="shrink-0 text-muted-foreground">
              {preview.role === 'editor' ? 'Editor' : 'Viewer'}
            </span>
          </div>

          <div class="grid gap-1.5">
            <div class="flex items-center gap-1.5">
              <Button
                size="sm"
                variant={!useCustomFolder ? 'outline' : 'ghost'}
                disabled={busy}
                onclick={() => {
                  useCustomFolder = false;
                }}
              >
                Managed folder
              </Button>
              <Button
                size="sm"
                variant={useCustomFolder ? 'outline' : 'ghost'}
                class="gap-1.5"
                disabled={busy}
                onclick={() => void run(pickFolder)}
              >
                <FolderOpen size={13} strokeWidth={1.75} />
                Custom folder…
              </Button>
            </div>
            {#if useCustomFolder && customFolderPath}
              <p class="truncate font-mono text-2xs text-muted-foreground" title={customFolderPath}>
                {customFolderPath}
              </p>
            {/if}
          </div>

          <Checkbox
            label="Download all synced PDFs automatically"
            disabled={busy}
            bind:checked={joinOfflinePdfs}
          />

          <div class="flex justify-end gap-2">
            <Button
              variant="outline"
              disabled={busy}
              onclick={() => {
                open = false;
              }}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="default"
              disabled={busy || (useCustomFolder && !customFolderPath)}
            >
              Join project
            </Button>
          </div>
        {/if}
      </form>
    {/if}

    {#if error || (mode === 'share' && status.reason)}
      <p role="alert" class="wrap-break-word text-xs text-destructive">
        {error || status.reason}
      </p>
    {/if}
  </div>
</Dialog>
