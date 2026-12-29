<script lang="ts">
  import { BookDown, Cloud, FolderOpen, FolderPlus, Loader2, Plus, Trash2, X } from 'lucide-svelte';
  import { tick } from 'svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Input from '../ui/Input.svelte';
  import ZiegelMark from '@ziegel/ui/ZiegelMark.svelte';

  let {
    openWorkspace,
    importFromZotero,
  }: { openWorkspace: () => void; importFromZotero: () => void } = $props();
  let creating = $state(false);
  let name = $state('');
  let syncNewWorkspace = $state(true);
  let nameInput = $state<HTMLInputElement | null>(null);
  let syncSignedIn = $derived(Boolean(workbench.syncAccount?.user));

  function createWorkspace(customFolder = false) {
    const value = name.trim();
    if (!value || workbench.workspace.loading) return;
    const options = {
      ...(customFolder ? { customFolder: true } : {}),
      ...(syncSignedIn ? { sync: syncNewWorkspace } : {}),
    };
    void workbench.workspace.changeWorkspace(() =>
      Object.keys(options).length
        ? window.ziegel.workspaces.create(value, options)
        : window.ziegel.workspaces.create(value));
  }

  async function startCreate() {
    creating = true;
    syncNewWorkspace = true;
    await tick();
    nameInput?.focus();
  }
</script>

<main class="grid min-h-0 flex-1 place-items-center overflow-auto px-6 py-8">
  <div class="grid w-full max-w-88 gap-5">
    <h1 class="flex items-center gap-2 text-xl font-semibold tracking-[-0.01em]">
      <ZiegelMark size={24} /> Ziegel
    </h1>
    <div class="grid gap-2">
      {#if creating}
        <form class="flex items-center gap-2" onsubmit={(event) => { event.preventDefault(); createWorkspace(); }}>
          <Input aria-label="Workspace name" placeholder="Workspace name" bind:ref={nameInput} bind:value={name} required onkeydown={(event) => { if (event.key === 'Escape') creating = false; }} />
          <Button type="submit" variant="default" disabled={workbench.workspace.loading || !name.trim()}>Create</Button>
          <Button size="icon" aria-label="Cancel new workspace" onclick={() => { creating = false; }}><X size={14} strokeWidth={1.75} /></Button>
        </form>
        {#if syncSignedIn}
          <div class="px-0.5 text-xs text-muted-foreground">
            <Checkbox label="Sync workspace" bind:checked={syncNewWorkspace} disabled={workbench.workspace.loading} />
          </div>
        {/if}
        <Button variant="outline" class="justify-start" disabled={workbench.workspace.loading || !name.trim()} onclick={() => createWorkspace(true)}><FolderPlus size={14} strokeWidth={1.75} /> Choose custom folder…</Button>
      {:else}
        <Button variant="default" disabled={workbench.workspace.loading} class="justify-start border border-transparent" onclick={() => void startCreate()}><Plus size={14} strokeWidth={1.75} /> New workspace</Button>
      {/if}
      <Button variant="outline" disabled={workbench.workspace.loading} class="justify-start" onclick={openWorkspace}><FolderOpen size={14} strokeWidth={1.75} /> Open workspace</Button>
      <Button variant="outline" disabled={workbench.workspace.loading} class="justify-start" onclick={importFromZotero}><BookDown size={14} strokeWidth={1.75} /> Import from Zotero…</Button>
      {#if workbench.workspace.error}<div role="alert" class="text-xs text-destructive">{workbench.workspace.error}</div>{/if}
    </div>
    {#if workbench.workspace.recentWorkspaces.length}
      <section class="grid gap-1" aria-label="Recent workspaces">
        <h2 class="text-xs font-semibold text-muted-foreground">Recent workspaces</h2>
        <ul>
          {#each workbench.workspace.recentWorkspaces as entry (entry.id)}
            <li class="group flex h-7 items-center gap-1 rounded-sm pr-0.5 hover:bg-accent/60">
              <button title={entry.path} disabled={workbench.workspace.loading} onclick={() => void workbench.workspace.changeWorkspace(() => window.ziegel.workspaces.openRecent(entry.id))} class="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-sm border border-transparent px-2.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/60">
                <FolderOpen size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
                <span class="truncate">{entry.name}</span>
              </button>
              <Button size="compact" title={entry.managed ? 'Move to Trash' : 'Forget recent workspace'} aria-label={entry.managed ? `Move ${entry.name} to Trash` : `Forget ${entry.name}`} disabled={workbench.workspace.loading} class="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100" onclick={() => void workbench.workspace.run(async () => {
                if (entry.managed) await window.ziegel.workspaces.delete(entry.id);
                else await window.ziegel.workspaces.forget(entry.id);
                await workbench.workspace.refreshRecents();
              })}>
                {#if entry.managed}<Trash2 size={12} strokeWidth={1.75} />{:else}<X size={12} strokeWidth={1.75} />{/if}
              </Button>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
    {#if workbench.remoteWorkspaces.length}
      <section class="grid gap-1" aria-label="Synced workspaces">
        <h2 class="text-xs font-semibold text-muted-foreground">Synced workspaces</h2>
        <ul>
          {#each workbench.remoteWorkspaces as entry (entry.id)}
            {const opening = $derived(workbench.openingRemoteWorkspaceId === entry.id)}
            {const billingPaused = $derived(entry.syncAvailability === 'billing_paused')}
            <li class="group flex h-7 items-center gap-1 rounded-sm pr-0.5 hover:bg-accent/60">
              <button
                title={billingPaused
                  ? entry.role === 'owner'
                    ? 'Restore billing to open this workspace'
                    : 'Sync is paused until the workspace owner restores billing'
                  : entry.role !== 'owner'
                    ? `${entry.name} (${entry.role})`
                    : entry.name}
                disabled={workbench.workspace.loading || billingPaused}
                onclick={() => void workbench.openRemoteWorkspace(entry.id)}
                class="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-sm border border-transparent px-2.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {#if opening}
                  <Loader2 size={14} strokeWidth={1.75} class="shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" />
                {:else}
                  <Cloud size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
                {/if}
                <span class="truncate">{entry.name}</span>
                {#if billingPaused}
                  <span class="ml-auto shrink-0 text-2xs text-ziegel-warning">Paused</span>
                {/if}
              </button>
              {#if entry.role === 'owner'}
                <Button
                  size="compact"
                  title="Delete synced workspace"
                  aria-label="Delete {entry.name} from sync server"
                  disabled={workbench.workspace.loading}
                  class="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
                  onclick={() => void workbench.deleteRemoteWorkspace(entry.id, entry.name)}
                >
                  <Trash2 size={12} strokeWidth={1.75} />
                </Button>
              {/if}
            </li>
          {/each}
        </ul>
      </section>
    {/if}
  </div>
</main>
