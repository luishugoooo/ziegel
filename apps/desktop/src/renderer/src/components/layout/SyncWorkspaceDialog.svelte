<script lang="ts">
  import {
    formatInviteCode,
    INVITE_CODE_TTL_MS,
    type InvitePreviewResponse,
    type MemberRole,
    type WorkspaceInvite,
    type WorkspaceMember,
  } from '@ziegel-app/sync-protocol';
  import { Check, Copy, FolderOpen, KeyRound, Trash2 } from 'lucide-svelte';
  import { untrack } from 'svelte';
  import { statusLabel, syncStore } from '../../lib/stores/sync.svelte';
  import BillingActionBar from './BillingActionBar.svelte';
  import SyncAuthForm from './SyncAuthForm.svelte';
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
  const account = $derived(syncStore.account);
  const status = $derived(syncStore.status);
  const userId = $derived(account?.user?.id);
  const remoteWorkspaceId = $derived(status.remoteWorkspaceId);
  const workspaceRole = $derived(status.role);
  let busy = $state(false);
  let error = $state('');
  let previewSeq = 0;
  let pendingReload = false;

  // Share mode state
  let inviteRole = $state<MemberRole>('editor');
  let copiedInvite = $state(false);
  let copiedCode = $state(false);
  let activeCode = $state<{
    id: string;
    code: string;
    expiresAt: number;
    role: MemberRole;
  } | null>(null);
  let nowTick = $state(Date.now());
  let members = $state<WorkspaceMember[]>([]);
  let invites = $state<WorkspaceInvite[]>([]);

  // Join mode state
  let inviteInput = $state('');
  let preview = $state<InvitePreviewResponse>();
  let previewedInput = $state('');
  let useCustomFolder = $state(false);
  let customFolderPath = $state('');
  let joinOfflinePdfs = $state(false);

  let linked = $derived(Boolean(status.remoteWorkspaceId));
  let isOwner = $derived(status.role === 'owner');
  let billing = $derived(account?.billing?.enabled ? account.billing : undefined);
  let billingBlocked = $derived(Boolean(billing && !billing.entitled));
  let keepPdfs = $derived(status.blobPolicy === 'offline-all');
  let title = $derived(mode === 'join' ? 'Join synced workspace' : 'Share & sync');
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

  function isInviteActive(invite: WorkspaceInvite, now = Date.now()) {
    return (
      !invite.revokedAt &&
      invite.uses < invite.maxUses &&
      Date.parse(invite.expiresAt) > now
    );
  }

  const MAX_SHORT_CODE_MINUTES = Math.floor(INVITE_CODE_TTL_MS / 60_000);

  function shortCodeMinutesLeft(expiresAt: string, now: number) {
    return Math.min(
      MAX_SHORT_CODE_MINUTES,
      Math.max(1, Math.ceil((Date.parse(expiresAt) - now) / 60_000)),
    );
  }

  async function refreshRemoteLists() {
    if (!account?.user || !status.remoteWorkspaceId) {
      members = [];
      invites = [];
      return;
    }
    const userId = account.user.id;
    const workspaceId = status.remoteWorkspaceId;
    const role = status.role;
    const [memberRes, inviteRes] = await Promise.all([
      api.listMembers().catch(() => ({ members: [] })),
      role === 'owner'
        ? api.listInvites().catch(() => ({ invites: [] }))
        : Promise.resolve({ invites: [] }),
    ]);
    if (!open || account?.user?.id !== userId || status.remoteWorkspaceId !== workspaceId || status.role !== role) return;
    const now = Date.now();
    nowTick = now;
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
    await refreshRemoteLists();
    if (seq !== previewSeq) return;
    const value = inviteInput.trim();
    if (mode === 'join' && account?.user && value && value !== previewedInput) {
      await previewInviteToken(value, seq);
    }
  }

  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let codeCopyTimer: ReturnType<typeof setTimeout> | undefined;
  let handledShare = 0;
  let codeRemainingSec = $derived(
    activeCode
      ? Math.max(0, Math.ceil((activeCode.expiresAt - nowTick) / 1000))
      : 0,
  );
  let codeCountdown = $derived(
    `${Math.floor(codeRemainingSec / 60)}:${String(codeRemainingSec % 60).padStart(2, '0')}`,
  );
  let hasActiveShortCode = $derived(
    Boolean(activeCode) || invites.some((inv) => inv.kind === 'code'),
  );
  $effect(() => {
    if (!open || !hasActiveShortCode) return;
    nowTick = Date.now();
    const timer = setInterval(() => {
      nowTick = Date.now();
      let expired = false;
      if (activeCode && activeCode.expiresAt <= nowTick) {
        activeCode = null;
        expired = true;
      }
      if (invites.some((inv) => !isInviteActive(inv, nowTick))) {
        invites = invites.filter((inv) => isInviteActive(inv, nowTick));
        expired = true;
      }
      if (expired) void refreshRemoteLists();
    }, 1000);
    return () => clearInterval(timer);
  });
  $effect(() => {
    const request = syncStore.shareRequest;
    if (request === handledShare) return;
    handledShare = request;
    mode = 'share';
    open = true;
  });

  $effect(() => {
    if (!open) return;
    const token = initialToken;
    const currentMode = mode;
    void initialTokenNonce;
    untrack(() => {
      error = '';
      if (currentMode === 'join' && token) {
        inviteInput = token;
        preview = undefined;
        previewedInput = '';
      }
    });
  });

  $effect(() => {
    if (!open) return;
    untrack(() => void run(() => syncStore.refreshAccount()));
    return () => {
      pendingReload = false;
      previewSeq += 1;
    };
  });

  $effect(() => {
    if (!open) return;
    void userId;
    const workspace = remoteWorkspaceId;
    void workspaceRole;
    void mode;
    void initialTokenNonce;
    untrack(() => {
      copiedInvite = false;
      copiedCode = false;
      scheduleLoad();
    });
    return () => {
      clearTimeout(copyTimer);
      clearTimeout(codeCopyTimer);
      activeCode = null;
      if (syncStore.status.remoteWorkspaceId !== workspace) {
        members = [];
        invites = [];
      }
    };
  });

  async function copyInviteLink() {
    const seq = previewSeq;
    const result = await api.createInvite({
      kind: 'link',
      role: inviteRole,
      maxUses: 1,
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    const url = new URL(`/join/${result.token}`, account?.endpointUrl).href;
    await navigator.clipboard.writeText(url);
    if (!open || previewSeq !== seq) return;
    copiedInvite = true;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copiedInvite = false;
    }, 2000);
    await refreshRemoteLists();
  }

  async function createShortCode() {
    const seq = previewSeq;
    const result = await api.createInvite({
      kind: 'code',
      role: inviteRole,
      maxUses: 1,
    });
    const code = formatInviteCode(result.token);
    await navigator.clipboard.writeText(code);
    if (!open || previewSeq !== seq) return;
    nowTick = Date.now();
    const parsedExpiry = Date.parse(result.expiresAt);
    activeCode = {
      id: result.id,
      code,
      expiresAt: Number.isFinite(parsedExpiry)
        ? Math.min(parsedExpiry, nowTick + INVITE_CODE_TTL_MS)
        : nowTick + INVITE_CODE_TTL_MS,
      role: result.role,
    };
    copiedCode = true;
    clearTimeout(codeCopyTimer);
    codeCopyTimer = setTimeout(() => {
      copiedCode = false;
    }, 2000);
    await refreshRemoteLists();
  }

  async function copyActiveCode() {
    if (!activeCode) return;
    await navigator.clipboard.writeText(activeCode.code);
    copiedCode = true;
    clearTimeout(codeCopyTimer);
    codeCopyTimer = setTimeout(() => {
      copiedCode = false;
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
    const joined = await workbench.workspace.changeWorkspace(() =>
      api.joinWorkspace({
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
              syncStore.account = await api.signOut();
              members = [];
              invites = [];
            })}
        >
          Sign out
        </Button>
      </div>
    {/if}

    {#if account && !account.user}
      <SyncAuthForm {busy} {run} />
    {:else if account?.user && mode === 'share'}
      {#if !workbench.workspace.snapshot}
        <p class="text-xs text-muted-foreground">Open a workspace to share it.</p>
      {:else if !linked}
        <div class="grid gap-2.5 border-t pt-3">
          <div class="flex items-center justify-between gap-2">
            <span class="truncate text-xs text-muted-foreground">
              {workbench.workspace.snapshot.workspace.meta.name}
            </span>
            <Button
              variant="default"
              disabled={busy || billingBlocked}
              onclick={() =>
                void run(async () => {
                  await api.shareActiveWorkspace();
                  await load();
                })}
            >
              Share workspace
            </Button>
          </div>
          {#if billingBlocked}<BillingActionBar {busy} {run} />{/if}
        </div>
      {:else}
        <div class="flex items-center justify-between gap-2 border-t pt-3">
          <span class="text-xs text-muted-foreground" role="status">
            {statusLabel[status.state]}{status.role ? ` · ${status.role[0].toUpperCase()}${status.role.slice(1)}` : ''}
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
            Sync is paused until the workspace owner restores billing.
          </p>
        {:else if isOwner && billing && (billing.status === 'past_due' || !billing.entitled)}
          <BillingActionBar {busy} {run} />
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
            <div class="ml-auto flex items-center gap-1.5">
              <Button
                variant="outline"
                class="gap-1.5"
                disabled={busy || status.state === 'billing-paused'}
                onclick={() => void run(createShortCode)}
              >
                <KeyRound size={13} strokeWidth={1.75} />
                Short code
              </Button>
              <Button
                variant={status.state === 'paused' || status.state === 'billing-paused' ? 'outline' : 'default'}
                class="gap-1.5"
                disabled={busy || status.state === 'billing-paused'}
                onclick={() => void run(copyInviteLink)}
              >
                {#if copiedInvite}
                  <Check size={13} strokeWidth={1.75} />
                  Copied
                {:else}
                  <Copy size={13} strokeWidth={1.75} />
                  Copy link
                {/if}
              </Button>
            </div>
          </div>

          {#if activeCode}
            <div class="flex items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2">
              <div class="grid gap-0.5">
                <span class="font-mono text-sm font-semibold tracking-widest tabular-nums select-all">
                  {activeCode.code}
                </span>
                <span class="text-xs text-muted-foreground tabular-nums">
                  {activeCode.role === 'editor' ? 'Editor' : 'Viewer'} · Expires in {codeCountdown}
                </span>
              </div>
              <Button
                size="sm"
                variant="ghost"
                class="gap-1.5"
                onclick={() => void copyActiveCode()}
              >
                {#if copiedCode}
                  <Check size={13} strokeWidth={1.75} />
                  Copied
                {:else}
                  <Copy size={13} strokeWidth={1.75} />
                  Copy
                {/if}
              </Button>
            </div>
          {/if}

          {#if invites.length}
            <div class="grid gap-1 border-t pt-3">
              <span class="text-xs font-medium text-muted-foreground">
                Active invites
              </span>
              {#each invites as inv (inv.id)}
                <div class="flex h-7 items-center justify-between gap-2 text-xs">
                  <span class="truncate text-muted-foreground tabular-nums">
                    {inv.kind === 'code' ? 'Code' : 'Link'} · {inv.role === 'editor' ? 'Editor' : 'Viewer'} · {inv.uses}/{inv.maxUses} uses{#if inv.kind === 'code'} · {shortCodeMinutesLeft(inv.expiresAt, nowTick)}m left{/if}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onclick={() =>
                      void run(async () => {
                        await api.revokeInvite(inv.id);
                        if (activeCode?.id === inv.id) activeCode = null;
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
              {const self = $derived(member.userId === account.user.id)}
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
                  if (await api.deleteActiveWorkspace()) {
                    await load();
                    void workbench.refreshRemoteWorkspaces(true);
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
                  await api.leaveActiveWorkspace();
                  await load();
                })}
            >
              Leave workspace
            </Button>
          {/if}
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onclick={() =>
              void run(async () => {
                await api.unlinkActiveWorkspace();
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
            aria-label="Invite link or code"
            placeholder="Invite link or code"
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
            <span class="truncate font-medium">{preview.workspaceName}</span>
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
                Default folder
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
              Join workspace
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
