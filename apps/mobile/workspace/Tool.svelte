<script lang="ts">
  import type { X } from 'lucide-svelte';
  import type { Component } from 'svelte';
  let {
    icon: Icon,
    label,
    active,
    onclick,
    disabled,
  }: {
    icon: typeof X | Component<{ size?: number; strokeWidth?: number }>;
    label: string;
    active?: boolean;
    onclick: () => void;
    disabled?: boolean;
  } = $props();
</script>

<button type="button" class="tool" aria-label={label} title={label} aria-pressed={active} {disabled} {onclick}>
  <Icon size={19} strokeWidth={1.75} />
</button>
