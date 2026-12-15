<script lang="ts">
  import type { HighlightColor } from '@ziegel/shared';
  import Swatches from '@ziegel/ui/Swatches.svelte';
  import { colors } from './colors';
  let { color, choose }: { color: HighlightColor; choose: (color: HighlightColor) => void } = $props();
</script>

<div class="row swatches"><Swatches {color} {choose} palette={colors} /></div>
