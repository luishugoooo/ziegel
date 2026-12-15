<script lang="ts">
  import { onMount } from 'svelte';
  import { markPaths } from '@ziegel/ui/brand-mark';
  import { ChevronRight, Cloud, Folder, Plus } from 'lucide-svelte';
  import type { Session } from '../src/api';
  import { device } from './bridge';
  import { accountKey, Project, type ProjectRef } from './project';
  import NameDialog from './NameDialog.svelte';
  import Tool from './Tool.svelte';
  import Workspace from './Workspace.svelte';
  import Login from './Login.svelte';

  let local = $state.raw<ProjectRef[]>([]);
  let hosted = $state.raw<ProjectRef[]>([]);
  let session = $state.raw<Session | null>(null);
  let project = $state.raw<Project>();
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
        const list = await device.projects();
        if (cancelled) return;
        hosted = list;
        await device.write('home', [[key, JSON.stringify(list)]]);
      } catch {
        if (!cancelled) error = 'Could not refresh projects. Saved projects are available offline.';
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  });
  async function open(ref: ProjectRef, remote = false, create = false) {
    busy = true;
    error = '';
    try {
      const p = new Project(ref, remote ? session : null, device);
      await p.open(create);
      if (create) {
        const next = [ref, ...local];
        await device.write('home', [['local', JSON.stringify(next)]]);
        local = next;
      }
      project = p;
    } finally {
      busy = false;
    }
  }
</script>

{#snippet list(refs: ProjectRef[], remote: boolean)}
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
{#if project}
  <Workspace
    {project}
    exit={() => {
      project?.close();
      project = undefined;
    }}
  />
{:else}
  <main class="home">
    <h1>
      <svg viewBox="0 0 64 64" width="46" height="46" fill="currentColor" aria-hidden="true">
        {#each markPaths as path (path)}
          <path d={path} fill-rule="evenodd" />
        {/each}
      </svg>
      Ziegel
    </h1>
    <header>
      <strong>Synced projects</strong>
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
      <Tool label="New project" icon={Plus} disabled={busy} onclick={() => (dialog = 'create')} />
    </header>
    {@render list(local, false)}
    {#if !local.length}
      <button type="button" disabled={busy} class="entry" onclick={() => (dialog = 'create')}>
        <Folder size={19} />
        Create a local project
      </button>
    {/if}
    {#if dialog === 'create'}
      <NameDialog
        title="New project"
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
