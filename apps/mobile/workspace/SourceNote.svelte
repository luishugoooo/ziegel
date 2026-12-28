<script lang="ts">
  import { type SourceItem } from '@ziegel/shared';

  import { type Workspace } from './workspace';
  import Dialog from './Dialog.svelte';

  let {
    source,
    workspace,
    close,
    show,
  }: {
    source: SourceItem;
    workspace: Workspace;
    close: () => void;
    show: (id: string) => void;
  } = $props();
</script>

<Dialog title="Create note from source" {close}>
  <form
    onsubmit={(event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const title = String(form.get('title')).trim();
      if (!title) return;
      show(
        workspace.createNote(title, {
          source,
          citation: form.has('citation'),
          highlights: form.has('highlights'),
        }),
      );
      close();
    }}
  >
    <label>
      Note title
      <input name="title" value={source.title} required />
    </label>
    <label>
      <input type="checkbox" name="citation" checked /> Include citation
    </label>
    <label>
      <input type="checkbox" name="highlights" checked /> Include current highlights
    </label>
    <button class="primary" type="submit"> Create </button>
  </form>
</Dialog>
