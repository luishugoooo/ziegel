<script lang="ts">
  let { size = 16, class: cls = "" }: { size?: number; class?: string } = $props();
</script>
<svg viewBox="0 0 16 16" width={size} height={size} fill="currentColor" aria-hidden="true" class="text-maple-leaf {cls}">
  <path d="M8 .5 9.5 3.5 11 2.75 10.25 6.75 13.25 4.25 13.5 5.75 15.5 5.5 13.75 8.5 14.75 9.25 11.25 11 11.75 12.25 8.625 11.5V15.25H7.375V11.5L4.25 12.25 4.75 11 1.25 9.25 2.25 8.5.5 5.5 2.5 5.75 2.75 4.25 5.75 6.75 5 2.75 6.5 3.5Z"/>
</svg>
