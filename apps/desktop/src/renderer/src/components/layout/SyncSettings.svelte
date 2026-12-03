<script lang="ts">
  import { onMount } from 'svelte';
  import type { InvitePreviewResponse } from '@ziegel-app/sync-protocol';
  import type { SyncAccount, SyncStatus } from '../../../../shared/ipc';
  import { billingPlanSummary } from '../../lib/billing-copy';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Input from '../ui/Input.svelte';

  const api = window.ziegel.sync;
  let account = $state<SyncAccount>();
  let status = $state<SyncStatus>({ state: 'unlinked' });
  let endpoint = $state('');
  let nickname = $state('');
  let email = $state('');
  let code = $state('');
  let method = $state<'email' | 'passkey'>();
  let emailChangeStep = $state<'email' | 'code'>();
  let newEmail = $state('');
  let pendingEmail = $state('');
  let emailChangeCode = $state('');
  let invite = $state('');
  let preview = $state<InvitePreviewResponse>();
  let previewedInvite = $state('');
  let copied = $state(false);
  let busy = $state(false);
  let error = $state('');

  let keepPdfs = $derived(status.blobPolicy === 'offline-all');
  let linked = $derived(Boolean(status.remoteProjectId));
  let billing = $derived(account?.billing?.enabled ? account.billing : undefined);
  let billingBlocked = $derived(Boolean(billing && !billing.entitled));
  let billingNeedsPaymentFix = $derived(
    Boolean(
      billing?.hasCustomer &&
        (billing.status === 'past_due' || billing.status === 'unpaid'),
    ),
  );
  let defaultNickname = $derived(
    account?.user
      ? account.user.email.split('@')[0] || account.user.email
      : '',
  );
  let savedNickname = $derived(
    account?.user && account.user.name !== defaultNickname
      ? account.user.name
      : '',
  );
  let nicknameChanged = $derived(nickname.trim() !== savedNickname);
  let endpointDirty = $derived(
    account ? endpoint !== account.endpointUrl : false,
  );
  let roleLabel = $derived(
    status.role
      ? status.role[0].toUpperCase() + status.role.slice(1)
      : undefined,
  );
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

  function syncNicknameDraft(next?: SyncAccount) {
    if (!next?.user) {
      nickname = '';
      return;
    }
    const fallback = next.user.email.split('@')[0] || next.user.email;
    nickname = next.user.name && next.user.name !== fallback ? next.user.name : '';
  }

  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      await action();
    } catch (cause) {
      error = errorMessage(cause);
    } finally {
      busy = false;
    }
  }

  async function load() {
    [account, status] = await Promise.all([
      api.refreshAccount().catch(() => api.getAccount()),
      api.getStatus(),
    ]);
    endpoint = account.endpointUrl;
    syncNicknameDraft(account);
  }

  onMount(() => {
    const unsubscribe = window.ziegel.events.onSyncStatusUpdated((next) => {
      if (status.remoteProjectId !== next.remoteProjectId) copied = false;
      status = next;
    });
    const offAccount = window.ziegel.events.onSyncAccountUpdated?.((next) => {
      const userChanged = account?.user?.id !== next.user?.id;
      const endpointChanged = account?.endpointUrl !== next.endpointUrl;
      const keepEndpoint = endpointDirty && !endpointChanged;
      const keepNickname = nicknameChanged && !userChanged;
      account = next;
      if (!keepEndpoint) endpoint = next.endpointUrl;
      if (!keepNickname) syncNicknameDraft(next);
    });
    const offDeepLink = window.ziegel.events.onSyncDeepLink?.((event) => {
      if (event.kind === 'auth-completed') {
        account = event.account;
        syncNicknameDraft(event.account);
        resetEmailChange();
        method = undefined;
        code = '';
        void run(load);
      } else if (event.kind === 'billing-return') {
        account = event.account;
        void run(load);
      } else if (event.kind === 'auth-error' || event.kind === 'billing-error') {
        error = event.message;
      }
    });
    void run(load);
    return () => {
      unsubscribe();
      offAccount?.();
      offDeepLink?.();
    };
  });

  async function signIn() {
    account =
      method === 'passkey'
        ? await api.completePasskeySignIn(code)
        : await api.verifyOtp(email, code);
    syncNicknameDraft(account);
    method = undefined;
    code = '';
  }

  function resetEmailChange() {
    emailChangeStep = undefined;
    newEmail = '';
    pendingEmail = '';
    emailChangeCode = '';
  }

  async function requestEmailChange() {
    const target = newEmail.trim();
    await api.requestEmailChange(target);
    pendingEmail = target;
    emailChangeCode = '';
    emailChangeStep = 'code';
  }

  async function verifyEmailChange() {
    account = await api.verifyEmailChange(pendingEmail, emailChangeCode);
    syncNicknameDraft(account);
    resetEmailChange();
    workbench.notify('Email address updated', 'success');
  }

  async function saveNickname(value: string | null) {
    account = await api.updateNickname(value);
    syncNicknameDraft(account);
    workbench.notify(
      value?.trim() ? 'Nickname saved' : 'Using default name from email',
      'success',
    );
  }

  async function copyInvite() {
    const result = await api.createInvite({
      role: 'editor',
      maxUses: 1,
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    await navigator.clipboard.writeText(
      new URL('/join/' + result.token, account?.endpointUrl).href,
    );
    copied = true;
  }
</script>

<div class="grid gap-4">
  {#if account?.user}
    <div class="grid gap-3">
      <div class="flex items-center justify-between gap-2">
        <span class="truncate text-xs text-muted-foreground">
          {account.user.email}
        </span>
        <div class="flex shrink-0 items-center gap-1.5">
          {#if !emailChangeStep}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onclick={() => {
                error = '';
                newEmail = '';
                pendingEmail = '';
                emailChangeCode = '';
                emailChangeStep = 'email';
              }}
            >
              Change email
            </Button>
          {/if}
          <Button
            size="sm"
            disabled={busy}
            onclick={() =>
              void run(async () => {
                try {
                  account = await api.signOut();
                  resetEmailChange();
                } finally {
                  await load();
                }
              })}
          >
            Sign out
          </Button>
        </div>
      </div>

      {#if emailChangeStep === 'email'}
        <form
          class="flex items-center gap-2"
          onsubmit={(event) => {
            event.preventDefault();
            if (newEmail.trim()) void run(requestEmailChange);
          }}
        >
          <Input
            aria-label="New email address"
            type="email"
            placeholder="New email address"
            autocomplete="email"
            class="w-auto flex-1"
            bind:value={newEmail}
            disabled={busy}
          />
          <Button
            type="submit"
            size="sm"
            variant="default"
            disabled={busy || !newEmail.trim()}
          >
            Send code
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onclick={() => {
              error = '';
              resetEmailChange();
            }}
          >
            Cancel
          </Button>
        </form>
      {:else if emailChangeStep === 'code'}
        <div class="grid gap-1.5">
          <span class="truncate text-xs text-muted-foreground">
            Code sent to {pendingEmail}
          </span>
          <form
            class="flex items-center gap-2"
            onsubmit={(event) => {
              event.preventDefault();
              if (emailChangeCode.trim()) void run(verifyEmailChange);
            }}
          >
            <Input
              aria-label="Email change verification code"
              placeholder="Six-digit code"
              inputmode="numeric"
              autocomplete="one-time-code"
              class="w-auto flex-1"
              bind:value={emailChangeCode}
              disabled={busy}
            />
            <Button
              type="submit"
              size="sm"
              variant="default"
              disabled={busy || !emailChangeCode.trim()}
            >
              Verify
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onclick={() => {
                error = '';
                emailChangeStep = 'email';
                emailChangeCode = '';
              }}
            >
              Back
            </Button>
          </form>
        </div>
      {/if}

      <form
        class="flex items-center gap-2"
        onsubmit={(event) => {
          event.preventDefault();
          if (nicknameChanged) void run(() => saveNickname(nickname.trim() || null));
        }}
      >
        <label for="sync-nickname" class="shrink-0 text-sm">Nickname</label>
        <Input
          id="sync-nickname"
          aria-label="Nickname"
          placeholder={defaultNickname}
          maxlength={80}
          class="ml-auto max-w-52"
          bind:value={nickname}
          disabled={busy}
        />
        <Button
          type="submit"
          size="sm"
          variant={nicknameChanged ? 'outline' : 'ghost'}
          disabled={busy || !nicknameChanged}
        >
          Save
        </Button>
      </form>
    </div>
  {:else if account}
    {#if method}
      <div class="flex items-center gap-2">
        <Input
          aria-label={method === 'email'
            ? 'Email sign-in code'
            : 'Browser sign-in code'}
          placeholder={method === 'email'
            ? 'Six-digit email code'
            : 'Code from browser'}
          inputmode={method === 'email' ? 'numeric' : 'text'}
          autocomplete="one-time-code"
          bind:value={code}
        />
        <Button
          size="sm"
          variant="default"
          disabled={busy || !code.trim()}
          onclick={() => void run(signIn)}
        >
          Sign in
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onclick={() => {
            method = undefined;
            code = '';
          }}
        >
          Back
        </Button>
      </div>
    {:else}
      <div class="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Sync account email"
          type="email"
          placeholder="Email address"
          autocomplete="email"
          class="w-auto flex-1"
          bind:value={email}
        />
        <Button
          size="sm"
          variant="default"
          disabled={busy || !email.trim()}
          onclick={() =>
            void run(async () => {
              await api.requestOtp(email);
              method = 'email';
            })}
        >
          Send code
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onclick={() =>
            void run(async () => {
              await api.startPasskeySignIn();
              method = 'passkey';
            })}
        >
          Use passkey
        </Button>
      </div>
    {/if}
  {/if}

  {#if account?.user}
    {#if billing}
      <section aria-label="Subscription" class="grid gap-2 border-t pt-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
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
            {:else if billing.entitled}
              {#if billing.hasCustomer}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onclick={() => void run(api.billingPortal)}
                >
                  Manage billing
                </Button>
              {/if}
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
              {#if billing.hasCustomer}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onclick={() => void run(api.billingPortal)}
                >
                  Manage billing
                </Button>
              {/if}
            {/if}
          </div>
        </div>
      </section>
    {/if}

    {#if workbench.snapshot}
      <section aria-label="Current project sync" class="grid gap-2.5 border-t pt-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-xs text-muted-foreground" role="status">
            {statusLabel}{linked && roleLabel ? ` · ${roleLabel}` : ''}
          </span>
          <div class="flex items-center gap-1.5">
            {#if linked}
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
              {#if status.role === 'owner'}
                <Button
                  size="sm"
                  disabled={busy || status.state === 'billing-paused'}
                  onclick={() => void run(copyInvite)}
                >
                  {copied ? 'Invite copied' : 'Copy editor invite'}
                </Button>
              {:else}
                <Button
                  size="sm"
                  disabled={busy}
                  onclick={() => void run(api.leaveActiveProject)}
                >
                  Leave
                </Button>
              {/if}
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onclick={() => void run(api.unlinkActiveProject)}
              >
                Unlink folder
              </Button>
              {#if status.role === 'owner'}
                <Button
                  size="sm"
                  variant="ghost"
                  class="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  disabled={busy}
                  onclick={() =>
                    void run(async () => {
                      if (await api.deleteActiveProject()) {
                        void workbench.refreshRemoteProjects(true);
                      }
                    })}
                >
                  Delete
                </Button>
              {/if}
            {:else}
              <Button
                size="sm"
                variant="outline"
                disabled={busy || billingBlocked}
                onclick={() => void run(api.shareActiveProject)}
              >
                Share project
              </Button>
            {/if}
          </div>
        </div>
        {#if linked && status.state === 'billing-paused' && status.role !== 'owner'}
          <p class="text-xs text-muted-foreground">
            Sync is paused until the project owner restores billing.
          </p>
        {:else if !linked && billingBlocked}
          <p class="text-xs text-muted-foreground">
            Subscribe above to start syncing new projects. You can still join shared projects below.
          </p>
        {/if}
        {#if linked}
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
        {/if}
      </section>
    {/if}

    <section aria-label="Join synced project" class="grid gap-2 border-t pt-4">
      <div class="flex items-center gap-2">
        <Input
          aria-label="Project invite"
          placeholder="Invite link or token"
          bind:value={invite}
        />
        {#if preview && invite.trim() === previewedInvite}
          <Button
            size="sm"
            variant="default"
            disabled={busy}
            onclick={() =>
              void run(async () => {
                if (
                  await workbench.changeProject(() =>
                    api.joinProject({ tokenOrUrl: previewedInvite }),
                  )
                ) {
                  invite = '';
                  preview = undefined;
                }
              })}
          >
            Join
          </Button>
        {:else}
          <Button
            size="sm"
            disabled={busy || !invite.trim()}
            onclick={() =>
              void run(async () => {
                const value = invite.trim();
                preview = await api.previewInvite(value);
                previewedInvite = value;
              })}
          >
            Preview invite
          </Button>
        {/if}
      </div>
      {#if preview && invite.trim() === previewedInvite}
        <div class="text-xs text-muted-foreground">
          {preview.projectName} · {preview.role === 'editor' ? 'Editor' : 'Viewer'}
        </div>
      {/if}
    </section>
  {/if}

  {#if account}
    <details class="border-t pt-4 text-xs text-muted-foreground">
      <summary class="w-fit cursor-pointer rounded-sm">Sync server</summary>
      <div class="mt-2 flex items-center gap-2">
        <Input aria-label="Sync server URL" type="url" bind:value={endpoint} />
        <Button
          size="sm"
          disabled={busy || endpoint === account.endpointUrl}
          onclick={() =>
            void run(async () => {
              account = await api.setEndpointUrl(endpoint);
              endpoint = account.endpointUrl;
              syncNicknameDraft(account);
              resetEmailChange();
              method = undefined;
              code = '';
              preview = undefined;
            })}
        >
          Save
        </Button>
      </div>
    </details>
  {/if}

  {#if error || status.reason}
    <p role="alert" class="wrap-break-word text-xs text-destructive">
      {error || status.reason}
    </p>
  {/if}
</div>
