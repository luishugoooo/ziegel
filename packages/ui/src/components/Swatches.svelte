<script lang="ts">
  import { highlightColors, type HighlightColor } from '@ziegel/shared';

  let { color, choose, disabled = false, touch = false }: {
    color?: HighlightColor;
    choose: (value: HighlightColor) => void;
    disabled?: boolean;
    touch?: boolean;
  } = $props();
</script>

{#each highlightColors as swatch (swatch)}
  <button
    type="button"
    class={["swatch", { touch }]}
    title={swatch}
    {disabled}
    aria-label={`Highlight in ${swatch}`}
    aria-pressed={color === swatch}
    onclick={() => choose(swatch)}
  >
    <span style:color={`var(--hl-${swatch})`}></span>
  </button>
{/each}

<style>
  button {
    display: grid;
    place-items: center;
    flex: none;
    width: 24px;
    height: 24px;
    padding: 0;
    border-radius: 4px;
  }
  button:not(.touch):hover {
    background: var(--accent);
  }
  button:disabled {
    opacity: 0.4;
  }
  span {
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: currentColor;
    box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--foreground) 14%, transparent);
  }
  [aria-pressed="true"] span {
    outline: 1.5px solid currentColor;
    outline-offset: 1.5px;
  }
  .touch {
    width: 40px;
    height: 44px;
  }
  .touch span {
    width: 17px;
    height: 17px;
  }
  .touch[aria-pressed="true"] span {
    outline: 1.5px solid var(--foreground);
    outline-offset: 3px;
  }
</style>
