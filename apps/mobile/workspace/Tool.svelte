<script lang="ts">
  import type { X } from 'lucide-svelte';
  let {
    icon: Icon,
    label,
    active,
    onclick,
    disabled,
  }: {
    icon: typeof X;
    label: string;
    active?: boolean;
    onclick: () => void;
    disabled?: boolean;
  } = $props();
</script>

<button type="button" class="tool" aria-label={label} title={label} aria-pressed={active} {disabled} {onclick}>
  <Icon size={20} strokeWidth={1.7} />
</button>
