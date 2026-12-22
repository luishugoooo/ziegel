<script lang="ts">
  import type { SourceItem } from '@ziegel/shared';
  import {
    Book,
    BookCheck,
    BookOpen,
    BookOpenCheck,
    File,
    FileCheck,
    Globe,
  } from 'lucide-svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import { cn } from '../ui/utils';

  let {
    source,
    size = 14,
    strokeWidth = 1.75,
    class: className = '',
  }: {
    source: SourceItem;
    size?: number;
    strokeWidth?: number;
    class?: string;
  } = $props();

  let read = $derived(workbench.sources.isSourceRead(source));
  let primary = $derived(source.attachments[0]);
  let isGlobe = $derived(
    primary?.kind === 'snapshot' || (!primary && source.type === 'webpage'),
  );
  let Icon = $derived.by(() => {
    if (isGlobe) return Globe;
    if (primary) return read ? BookOpenCheck : BookOpen;
    if (source.type === 'book') return read ? BookCheck : Book;
    return read ? FileCheck : File;
  });
  let iconClass = $derived(
    cn(
      'shrink-0',
      read ? 'text-ziegel-success' : 'text-muted-foreground',
      className,
    ),
  );
</script>

{#if isGlobe && read}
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
    class={iconClass}
  >
    <path
      d="M2 12h20A10 10 0 1 1 12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 4-10"
    />
    <path d="m15 6 2 2 4-4" />
  </svg>
{:else}
  <Icon {size} {strokeWidth} class={iconClass} />
{/if}
