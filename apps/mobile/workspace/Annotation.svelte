<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { canEmbedHighlight, type SourceHighlight, scanHighlightEmbeds } from '@ziegel/shared';
  import { Trash2 } from 'lucide-svelte';

  import { type Project } from './project';
  import Dialog from './Dialog.svelte';
  import Tool from './Tool.svelte';
  import Swatches from './Swatches.svelte';

  let {
    h,
    confirmDelete,
    project,
    close,
    show,
  }: {
    h: SourceHighlight;
    confirmDelete?: boolean;
    project: Project;
    close: () => void;
    show: (id: string) => void;
  } = $props();
  const lifetime = new AbortController();
  onDestroy(() => lifetime.abort());
  let adding = $state(false);
  let color = $state.raw(untrack(() => h.color));
  let comment = $state.raw(untrack(() => h.annotation ?? ''));
  let confirm = $state.raw(untrack(() => confirmDelete));
  const s = $derived($project.projection?.project.sources.find((s) => s.id === h.sourceId));
  const saveChanges = () => {
    if (s && $project.writable && (color !== h.color || comment !== (h.annotation ?? ''))) {
      project.highlight(s, {
        ...h,
        color,
        annotation: comment,
        updatedAt: new Date().toISOString(),
      });
    }
  };
  const destinations = $derived(
    $project.noteEntries.flatMap((entry) => {
      const text = project.noteText(entry.docId);
      if (text === undefined) return [];
      const used = scanHighlightEmbeds(text).some((embed) => embed.id === h.id);
      return [
        {
          id: entry.docId,
          title: project.noteTitle(entry),
          used,
        },
      ];
    }),
  );
</script>

{#if s}
  <Dialog title="Annotation" {close}>
    <form
      onsubmit={(e) => {
        e.preventDefault();
        saveChanges();
        close();
      }}
    >
      {#if h.text}
        <blockquote>{h.text}</blockquote>
      {/if}
      {#if $project.writable}
        <Swatches {color} choose={(c) => (color = c)} />
      {/if}
      <textarea
        name="comment"
        aria-label="Comment"
        placeholder="Add a comment…"
        value={comment}
        oninput={(event) => (comment = event.currentTarget.value)}
        readonly={!$project.writable}></textarea>
      <div class="row">
        {#if $project.writable}
          {#if confirm}
            <button
              type="button"
              class="error"
              onclick={() => {
                project.highlight(s!, h, true);
                close();
              }}
            >
              Delete annotation
            </button>
          {:else}
            <Tool icon={Trash2} label="Delete annotation" onclick={() => (confirm = true)} />
          {/if}
        {/if}
        {#if $project.writable}
          <button type="submit" class="primary"> Save </button>
        {/if}
      </div>
      {#each destinations.filter((item) => item.used) as item (item.id)}
        <button
          type="button"
          class="entry"
          onclick={() => {
            saveChanges();
            show(item.id);
            close();
          }}
        >
          Show in {item.title}
        </button>
      {/each}
      {#if $project.writable && canEmbedHighlight(h) && destinations.length > 0}
        <div class="row">
          <select aria-label="Destination note" name="destination">
            {#each destinations as item (item.id)}
              <option value={item.id}>
                {item.title}
              </option>
            {/each}
          </select>
          <button
            type="button"
            disabled={adding}
            onclick={async (event) => {
              if (adding) return;
              const id = String(new FormData(event.currentTarget.form ?? undefined).get('destination'));
              saveChanges();
              adding = true;
              try {
                await project.embedInNote(id, h, lifetime.signal);
                if (lifetime.signal.aborted) return;
                show(id);
                close();
              } catch (error) {
                if (!lifetime.signal.aborted) project.fail(error);
              } finally {
                adding = false;
              }
            }}
          >
            Add to note
          </button>
        </div>
      {/if}
    </form>
  </Dialog>
{/if}
