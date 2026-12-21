<script lang="ts">
  import { markPaths, markSize } from '@ziegel/ui/brand-mark';

  let { size = 16, class: cls = "" }: { size?: number; class?: string } = $props();
</script>
<svg xmlns="http://www.w3.org/2000/svg" viewBox={`0 0 ${markSize} ${markSize}`} width={size} height={size} fill="currentColor" aria-hidden="true" class={cls}>
  {#each markPaths as path, index (path)}
    <path d={path} fill-rule={index === 0 ? "evenodd" : undefined} />
  {/each}
</svg>

<style>
  @layer base {
    svg {
      color: var(--ziegel-mark);
    }
  }
</style>
