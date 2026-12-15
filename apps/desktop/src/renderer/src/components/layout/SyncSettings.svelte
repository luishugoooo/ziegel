<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { SyncAccount } from '../../../../shared/ipc';
  import { statusLabel, syncStore } from '../../lib/stores/sync.svelte';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import Button from '@ziegel/ui/Button.svelte';
  import BillingActionBar from './BillingActionBar.svelte';
  import SyncAuthForm from './SyncAuthForm.svelte';
  import SyncStorageIndicator from './SyncStorageIndicator.svelte';
  import Input from '@ziegel/ui/Input.svelte';

  let { onOpenProject }: { onOpenProject: () => void } = $props();
  const api = window.ziegel.sync;
  const account = $derived(syncStore.account);
  const status = $derived(syncStore.status);
  let endpoint = $state('');
  let nickname = $state('');
  let emailChangeStep = $state<'email' | 'code'>();
  let newEmail = $state('');
  let pendingEmail = $state('');
  let emailChangeCode = $state('');
  let busy = $state(false);
  let error = $state('');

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

  onMount(() => { void run(() => syncStore.refreshAccount()); });

  let previous: SyncAccount | null = null;
  $effect(() => {
    const next = account;
    untrack(() => {
      if (!next) return;
      if (previous?.endpointUrl !== next.endpointUrl) endpoint = next.endpointUrl;
      if (previous?.user?.id !== next.user?.id || previous?.user?.email !== next.user?.email ||
          previous?.user?.name !== next.user?.name) syncNicknameDraft(next);
      previous = next;
    });
  });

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
    syncStore.account = await api.verifyEmailChange(pendingEmail, emailChangeCode);
    syncNicknameDraft(syncStore.account ?? undefined);
    resetEmailChange();
    workbench.project.notify('Email address updated', 'success');
  }

  async function saveNickname(value: string | null) {
    syncStore.account = await api.updateNickname(value);
    syncNicknameDraft(syncStore.account ?? undefined);
    workbench.project.notify(
      value?.trim() ? 'Nickname saved' : 'Using default name from email',
      'success',
    );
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
                  syncStore.account = await api.signOut();
                  resetEmailChange();
                } finally {
                  await syncStore.refreshAccount();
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
    {#key account.endpointUrl}
      <SyncAuthForm {busy} {run} />
    {/key}
  {/if}

  {#if account?.user && account.billing?.enabled}
    <div class="border-t pt-4"><BillingActionBar {busy} {run} /></div>
  {/if}

  {#if account?.user && account.storage}
    <div class="border-t pt-4">
      <SyncStorageIndicator storage={account.storage} />
    </div>
  {/if}

  {#if workbench.project.snapshot}
    <section aria-label="Current project sync" class="flex items-center justify-between gap-2 border-t pt-4">
      <span class="text-xs text-muted-foreground" role="status">{statusLabel[status.state]}</span>
      <Button size="sm" variant="outline" onclick={() => {
        onOpenProject();
        syncStore.openProjectSettings();
      }}>Current project sync</Button>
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
              syncStore.account = await api.setEndpointUrl(endpoint);
              endpoint = syncStore.account.endpointUrl;
              syncNicknameDraft(syncStore.account ?? undefined);
              resetEmailChange();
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
