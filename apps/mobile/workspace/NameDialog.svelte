<script lang="ts">
  import Input from '@ziegel/ui/Input.svelte';
  import Dialog from './Dialog.svelte';
  let { title, close, save }: { title: string; close: () => void; save: (name: string) => void } =
    $props();
  let name = $state('');
</script>

<Dialog {title} {close}>
  <form
    onsubmit={(e) => {
      e.preventDefault();
      if (name.trim()) {
        save(name.trim());
        close();
      }
    }}
  >
    <Input bind:value={name} name="name" aria-label="Name" placeholder="Name" required maxlength={180} />
    <button type="submit" class="primary">Create</button>
  </form>
</Dialog>
