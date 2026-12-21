<script lang="ts">
  import type { HighlightColor } from '@ziegel/shared';
  import Swatches from '@ziegel/ui/Swatches.svelte';
  let { color, choose }: { color: HighlightColor; choose: (color: HighlightColor) => void } = $props();
</script>

<div class="row swatches"><Swatches {color} {choose} touch /></div>
