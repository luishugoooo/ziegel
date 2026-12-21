<script lang="ts">
  import { BookDown, Cloud, FolderOpen, Loader2, Plus, Trash2, X } from 'lucide-svelte';
  import { tick } from 'svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import Button from '@ziegel/ui/Button.svelte';
  import Checkbox from '@ziegel/ui/Checkbox.svelte';
  import Input from '@ziegel/ui/Input.svelte';
  import ZiegelMark from '@ziegel/ui/ZiegelMark.svelte';

  let {
    openProject,
    importFromZotero,
  }: { openProject: () => void; importFromZotero: () => void } = $props();
  let creating = $state(false);
  let name = $state('');
  let syncNewProject = $state(true);
  let nameInput = $state<HTMLInputElement | null>(null);
  let syncSignedIn = $derived(Boolean(workbench.syncAccount?.user));

  function createProject(customFolder = false) {
    const value = name.trim();
    if (!value || workbench.project.loading) return;
    const options = {
      ...(customFolder ? { customFolder: true } : {}),
      ...(syncSignedIn ? { sync: syncNewProject } : {}),
    };
    void workbench.project.changeProject(() =>
      Object.keys(options).length
        ? window.ziegel.projects.create(value, options)
        : window.ziegel.projects.create(value));
  }

  async function startCreate() {
    creating = true;
    syncNewProject = true;
    await tick();
    nameInput?.focus();
  }
</script>

<main class="grid min-h-0 flex-1 place-items-center overflow-auto px-6 py-8">
  <div class="grid w-full max-w-88 gap-5">
    <h1 class="flex items-center gap-2 text-xl font-semibold tracking-[-0.01em]">
      <ZiegelMark size={20} /> Ziegel
    </h1>
    <div class="grid gap-2">
      {#if creating}
        <form class="flex gap-2" onsubmit={(event) => { event.preventDefault(); createProject(); }}>
          <Input aria-label="Project name" placeholder="Project name" bind:ref={nameInput} bind:value={name} required onkeydown={(event) => { if (event.key === 'Escape') creating = false; }} />
          <Button type="submit" variant="default" disabled={workbench.project.loading || !name.trim()}>Create</Button>
          <Button size="icon" aria-label="Cancel new project" onclick={() => { creating = false; }}><X size={14} strokeWidth={1.75} /></Button>
        </form>
        {#if syncSignedIn}
          <div class="px-0.5 text-xs text-muted-foreground">
            <Checkbox label="Sync project" bind:checked={syncNewProject} disabled={workbench.project.loading} />
          </div>
        {/if}
        <Button variant="outline" class="justify-start" disabled={workbench.project.loading || !name.trim()} onclick={() => createProject(true)}>Choose custom folder…</Button>
      {:else}
        <Button variant="default" disabled={workbench.project.loading} class="justify-start" onclick={() => void startCreate()}><Plus size={14} strokeWidth={1.75} /> Create new project</Button>
      {/if}
      <Button variant="outline" disabled={workbench.project.loading} class="justify-start" onclick={openProject}><FolderOpen size={14} strokeWidth={1.75} /> Open existing project</Button>
      <Button variant="outline" disabled={workbench.project.loading} class="justify-start" onclick={importFromZotero}><BookDown size={14} strokeWidth={1.75} /> Import from Zotero…</Button>
      {#if workbench.project.error}<div role="alert" class="text-xs text-destructive">{workbench.project.error}</div>{/if}
    </div>
    {#if workbench.project.recentProjects.length}
      <section class="grid gap-1" aria-label="Recent projects">
        <h2 class="text-xs font-semibold text-muted-foreground">Recent projects</h2>
        <ul>
          {#each workbench.project.recentProjects as entry (entry.id)}
            <li class="group flex h-7 items-center gap-1 rounded-sm pr-0.5 hover:bg-accent/60">
              <button title={entry.path} disabled={workbench.project.loading} onclick={() => void workbench.project.changeProject(() => window.ziegel.projects.openRecent(entry.id))} class="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-sm px-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/60">
                <FolderOpen size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
                <span class="truncate">{entry.name}</span>
              </button>
              <Button size="compact" title={entry.managed ? 'Move to Trash' : 'Forget recent project'} aria-label={entry.managed ? `Move ${entry.name} to Trash` : `Forget ${entry.name}`} disabled={workbench.project.loading} class="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100" onclick={() => void workbench.project.run(async () => {
                if (entry.managed) await window.ziegel.projects.delete(entry.id);
                else await window.ziegel.projects.forget(entry.id);
                await workbench.project.refreshRecents();
              })}>
                {#if entry.managed}<Trash2 size={12} strokeWidth={1.75} />{:else}<X size={12} strokeWidth={1.75} />{/if}
              </Button>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
    {#if workbench.remoteProjects.length}
      <section class="grid gap-1" aria-label="Synced projects">
        <h2 class="text-xs font-semibold text-muted-foreground">Synced projects</h2>
        <ul>
          {#each workbench.remoteProjects as entry (entry.id)}
            {const opening = $derived(workbench.openingRemoteProjectId === entry.id)}
            {const billingPaused = $derived(entry.syncAvailability === 'billing_paused')}
            <li class="group flex h-7 items-center gap-1 rounded-sm pr-0.5 hover:bg-accent/60">
              <button
                title={billingPaused
                  ? entry.role === 'owner'
                    ? 'Restore your subscription to open this project'
                    : 'Sync is paused until the project owner restores billing'
                  : entry.role !== 'owner'
                    ? `${entry.name} (${entry.role})`
                    : entry.name}
                disabled={workbench.project.loading || billingPaused}
                onclick={() => void workbench.openRemoteProject(entry.id)}
                class="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-sm px-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-60"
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
                  title="Delete synced project"
                  aria-label="Delete {entry.name} from sync server"
                  disabled={workbench.project.loading}
                  class="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
                  onclick={() => void workbench.deleteRemoteProject(entry.id, entry.name)}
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
