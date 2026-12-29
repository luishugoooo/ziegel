<script lang="ts">
  let {
    size = 19,
    strokeWidth = 1.75,
  }: {
    size?: number;
    strokeWidth?: number;
  } = $props();
</script>

<svg
  xmlns="http://www.w3.org/2000/svg"
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width={strokeWidth}
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  <path d="m9 10-4.5 4.5v2.5h2.5L11.5 12.5" />
  <path d="m19.5 5-3-3a1.4 1.4 0 0 0-2 0L9 7.5l5 5 5.5-5.5a1.4 1.4 0 0 0 0-2Z" />
  <path d="M3.5 20.2c2.8-2.4 5.6-2.4 8.5 0s5.7 2.4 8.5 0" />
</svg>
