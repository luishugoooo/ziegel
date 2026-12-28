<script lang="ts">
  import { onMount } from 'svelte';
  import ZiegelMark from '@ziegel/ui/ZiegelMark.svelte';
  import { ChevronRight, Cloud, Folder, Plus } from 'lucide-svelte';
  import type { Session } from '../src/api';
  import { device } from './bridge';
  import { accountKey, Workspace, type WorkspaceRef } from './workspace';
  import NameDialog from './NameDialog.svelte';
  import Tool from './Tool.svelte';
  import WorkspaceView from './Workspace.svelte';
  import Login from './Login.svelte';

  let local = $state.raw<WorkspaceRef[]>([]);
  let hosted = $state.raw<WorkspaceRef[]>([]);
  let session = $state.raw<Session | null>(null);
  let workspace = $state.raw<Workspace>();
  let dialog = $state.raw('');
  let error = $state.raw('');
  let busy = $state.raw(true);
  onMount(() => {
    const report = (e: ErrorEvent) => (error = e.message);
    const rejected = (e: PromiseRejectionEvent) => (error = String(e.reason));
    window.addEventListener('error', report);
    window.addEventListener('unhandledrejection', rejected);
    void Promise.all([device.read('home', 'local'), device.session()])
      .then(([savedLocal, savedSession]) => {
        local = JSON.parse(savedLocal ?? '[]');
        session = savedSession;
      })
      .finally(() => (busy = false));
    return () => {
      window.removeEventListener('error', report);
      window.removeEventListener('unhandledrejection', rejected);
    };
  });
  $effect(() => {
    if (!session) {
      hosted = [];
      return;
    }
    let cancelled = false;
    const key = accountKey(session);
    async function load() {
      const cache = await device.read('home', key);
      if (cancelled) return;
      hosted = JSON.parse(cache ?? '[]');
      try {
        const list = await device.workspaces();
        if (cancelled) return;
        hosted = list;
        await device.write('home', [[key, JSON.stringify(list)]]);
      } catch {
        if (!cancelled) error = 'Could not refresh workspaces. Saved workspaces are available offline.';
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  });
  async function open(ref: WorkspaceRef, remote = false, create = false) {
    busy = true;
    error = '';
    try {
      const p = new Workspace(ref, remote ? session : null, device);
      await p.open(create);
      if (create) {
        const next = [ref, ...local];
        await device.write('home', [['local', JSON.stringify(next)]]);
        local = next;
      }
      workspace = p;
    } finally {
      busy = false;
    }
  }
</script>

{#snippet list(refs: WorkspaceRef[], remote: boolean)}
  {#each refs as ref (ref.id)}
    <button type="button" class="entry" disabled={busy} onclick={() => open(ref, remote)}>
      {#if remote}
        <Cloud size={19} />
      {:else}
        <Folder size={19} />
      {/if}
      <strong>{ref.name}</strong>
      <ChevronRight size={17} />
    </button>
  {/each}
{/snippet}

{#if error}
  <button type="button" class="error" onclick={() => (error = '')}>
    {error}
  </button>
{/if}
{#if workspace}
  <WorkspaceView
    {workspace}
    exit={() => {
      workspace?.close();
      workspace = undefined;
    }}
  />
{:else}
  <main class="home">
    <h1>
      <ZiegelMark size={46} />
      Ziegel
    </h1>
    <header>
      <strong>Synced workspaces</strong>
      {#if session}
        <button
          type="button"
          onclick={async () => {
            await device.logout();
            session = null;
          }}
        >
          Sign out
        </button>
      {:else}
        <button type="button" disabled={busy} class="primary" onclick={() => (dialog = 'login')}>
          Sign in
        </button>
      {/if}
    </header>
    {#if session}
      <small>{session.user.email}</small>
    {/if}
    {@render list(hosted, true)}
    <header>
      <strong>On this device</strong>
      <Tool label="New workspace" icon={Plus} disabled={busy} onclick={() => (dialog = 'create')} />
    </header>
    {@render list(local, false)}
    {#if !local.length}
      <button type="button" disabled={busy} class="entry" onclick={() => (dialog = 'create')}>
        <Folder size={19} />
        Create a local workspace
      </button>
    {/if}
    {#if dialog === 'create'}
      <NameDialog
        title="New workspace"
        close={() => (dialog = '')}
        save={(name) => void open({ id: crypto.randomUUID(), name }, false, true)}
      />
    {/if}
    {#if dialog === 'login'}
      <Login
        done={(s) => {
          session = s;
          dialog = '';
        }}
        close={() => (dialog = '')}
      />
    {/if}
  </main>
{/if}
