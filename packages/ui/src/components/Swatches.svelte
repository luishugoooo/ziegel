<script lang="ts">
  import { highlightColors, type HighlightColor } from '@ziegel/shared';
  let {color, choose, buttonClass, disabled = false, palette}:
    {color?: HighlightColor; choose: (value: HighlightColor) => void; buttonClass?: string;
      disabled?: boolean; palette?: Record<HighlightColor, string>} = $props();
</script>

{#each highlightColors as swatch (swatch)}
  <button type="button" class={buttonClass} title={swatch} {disabled}
    aria-label={palette ? swatch : `Highlight in ${swatch}`}
    aria-pressed={color === swatch} onclick={() => choose(swatch)}>
    <span class="hl-dot" data-active={color === swatch ? '' : undefined}
      style:--dot={`var(--hl-${swatch})`} style:background-color={palette?.[swatch]}></span>
  </button>
{/each}
