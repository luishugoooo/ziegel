<script module lang="ts">
  import type { NoscoBBox, NoscoBibItem } from '@ziegel/shared';
  import type { CalloutTarget } from '@ziegel/shared/semantic-overlay';
  import type { WorkspaceReferenceMatch } from '../src/workspace/referenceMatch';

  export interface ReferenceAnchor {
    left: number;
    right: number;
    top: number;
    bottom: number;
  }

  export interface ActiveReferencePopup {
    target: CalloutTarget;
    anchor: ReferenceAnchor;
    destination?: NoscoBBox | { page: number };
    references: NoscoBibItem[];
    snippet?: string;
    crop?: Promise<{ dataUrl: string }>;
    matches: (WorkspaceReferenceMatch | null)[];
  }
</script>

<script lang="ts">
  import { formatAuthorName, noscoBibItemToSourceFields } from '@ziegel/shared';
  import { ArrowUpRight, Check, Copy, ExternalLink, X } from 'lucide-svelte';

  interface Props {
    popup: ActiveReferencePopup | null;
    containerWidth: number;
    containerHeight: number;
    theme: 'Paper' | 'Sepia' | 'Night';
    labelForPage: (page: number) => string;
    onJump: (dest: NoscoBBox | { page: number }) => void;
    onOpenSource: (sourceId: string) => void;
    onOpenExternal: (url: string) => void;
    onClose: () => void;
    onPointerDownOutside: () => void;
  }

  let {
    popup,
    containerWidth,
    containerHeight,
    theme,
    labelForPage,
    onJump,
    onOpenSource,
    onOpenExternal,
    onClose,
    onPointerDownOutside,
  }: Props = $props();

  let popupEl = $state.raw<HTMLDivElement | null>(null);
  let popupWidth = $state(0);
  let popupHeight = $state(0);
  let copiedId = $state<number | null>(null);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => {
    void popup;
    copiedId = null;
    return () => clearTimeout(copyTimer);
  });

  const MARGIN = 10;
  const GAP = 8;

  const left = $derived.by(() => {
    if (!popup) return MARGIN;
    const w = popupWidth || Math.min(340, Math.max(200, containerWidth - MARGIN * 2));
    const center = (popup.anchor.left + popup.anchor.right) / 2;
    const ideal = center - w / 2;
    return Math.max(MARGIN, Math.min(ideal, Math.max(MARGIN, containerWidth - w - MARGIN)));
  });

  const top = $derived.by(() => {
    if (!popup) return MARGIN;
    const h = popupHeight || 160;
    const below = popup.anchor.bottom + GAP;
    if (below + h <= containerHeight - MARGIN) return below;
    const above = popup.anchor.top - h - GAP;
    if (above >= MARGIN) return above;
    return Math.max(MARGIN, Math.min(below, containerHeight - h - MARGIN));
  });

  function onWindowPointerDown(e: PointerEvent) {
    if (e.target instanceof Node && popupEl?.contains(e.target)) return;
    onPointerDownOutside();
  }

  async function copyReference(id: number, text: string) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const el = document.createElement('textarea');
        el.value = text;
        el.style.position = 'fixed';
        el.style.opacity = '0';
        document.body.appendChild(el);
        el.select();
        document.execCommand('copy');
        el.remove();
      }
      copiedId = id;
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copiedId = null;
      }, 1200);
    } catch {
      // Ignore if clipboard is unavailable.
    }
  }
</script>

<svelte:window onpointerdown={onWindowPointerDown} />

{#if popup}
  {const dest = $derived(popup.destination)}
  {const headerLabel = $derived(
    popup.references.length > 1
      ? `${popup.references.length} references`
      : popup.target.callout.text || (popup.references.length ? 'Reference' : popup.target.callout.kind),
  )}
  <div
    role="dialog"
    tabindex="-1"
    aria-label={headerLabel}
    class="ref-popup"
    bind:this={popupEl}
    bind:offsetWidth={popupWidth}
    bind:offsetHeight={popupHeight}
    style:left="{left}px"
    style:top="{top}px"
    onpointerdown={(e) => e.stopPropagation()}
  >
    <div class="ref-popup-header">
      <span class="ref-popup-heading">{headerLabel}</span>
      <button
        type="button"
        class="ref-close"
        aria-label="Close reference popup"
        onclick={onClose}
      >
        <X size={16} strokeWidth={1.75} />
      </button>
    </div>

    <div class="ref-popup-body">
      {#if popup.references.length > 0}
        <div class="ref-list">
          {#each popup.references as bib, i}
            {const match = $derived(popup.matches[i])}
            {const ref = $derived(noscoBibItemToSourceFields(bib, bib.raw_citation || bib.label || 'Reference'))}
            {const meta = $derived([ref.authors?.map(formatAuthorName).join(', '), ref.year, ref.venue].filter(Boolean).join(' · '))}
            {const box = $derived(bib.bboxes?.[0])}
            <article class="ref-card">
              <p class="ref-title">
                {#if bib.label}<span class="ref-num tabular">{bib.label}</span>{/if}
                {ref.title}
              </p>
              {#if meta}<p class="ref-meta">{meta}</p>{/if}
              <div class="ref-actions">
                {#if box}
                  <button type="button" class="ref-link-btn" onclick={() => onJump(box)}>
                    <ArrowUpRight size={13} strokeWidth={1.75} />
                    <span class="tabular">p. {labelForPage(box.page)}</span>
                  </button>
                {/if}

                {#if ref.doi}
                  {const doiUrl = $derived(`https://doi.org/${encodeURI(ref.doi)}`)}
                  <button
                    type="button"
                    class="ref-link-btn"
                    onclick={() => onOpenExternal(doiUrl)}
                  >
                    DOI <ExternalLink size={11} strokeWidth={1.75} />
                  </button>
                {/if}

                {#if ref.arxivId}
                  {const arxivUrl = $derived(`https://arxiv.org/abs/${encodeURI(ref.arxivId)}`)}
                  <button
                    type="button"
                    class="ref-link-btn"
                    onclick={() => onOpenExternal(arxivUrl)}
                  >
                    arXiv <ExternalLink size={11} strokeWidth={1.75} />
                  </button>
                {/if}

                {#if !ref.doi && !ref.arxivId && ref.url && /^https?:\/\//i.test(ref.url)}
                  {const extUrl = $derived(ref.url)}
                  <button
                    type="button"
                    class="ref-link-btn"
                    onclick={() => onOpenExternal(extUrl)}
                  >
                    Link <ExternalLink size={11} strokeWidth={1.75} />
                  </button>
                {/if}

                <span class="ref-spacer"></span>

                {#if match}
                  <button
                    type="button"
                    class="ref-open-btn"
                    onclick={() => onOpenSource(match.sourceId)}
                  >
                    {match.hasPdf
                      ? `Open ${match.attachmentLabel ?? 'PDF'}`
                      : 'Open source'}
                  </button>
                {/if}

                <button
                  type="button"
                  class="ref-icon-btn"
                  aria-label="Copy reference"
                  onclick={() => void copyReference(i, bib.raw_citation || ref.title)}
                >
                  {#if copiedId === i}
                    <Check size={14} strokeWidth={1.85} />
                  {:else}
                    <Copy size={14} strokeWidth={1.75} />
                  {/if}
                </button>
              </div>
            </article>
          {/each}
        </div>
      {:else}
        {#if popup.snippet}
          <p class={popup.crop ? 'ref-snippet' : 'ref-raw'}>{popup.snippet}</p>
        {/if}
        {#if !popup.snippet && !popup.crop}
          <p class="ref-status">Preview unavailable.</p>
        {/if}
        {#if popup.crop}
          {#await popup.crop}
            <p class="ref-status" role="status">Loading preview…</p>
          {:then image}
            <div class={`ref-crop-frame ${theme}`}>
              <img
                class="ref-crop-img"
                src={image.dataUrl}
                alt={headerLabel}
              />
            </div>
          {:catch}
            {#if !popup.snippet}
              <p class="ref-status">Preview unavailable.</p>
            {/if}
          {/await}
        {/if}
        {#if dest}
          <div class="ref-actions ref-actions-bordered">
            <button
              type="button"
              class="ref-link-btn"
              onclick={() => onJump(dest)}
            >
              <ArrowUpRight size={13} strokeWidth={1.75} />
              <span class="tabular">Jump to p. {labelForPage(dest.page)}</span>
            </button>
          </div>
        {/if}
      {/if}
    </div>
  </div>
{/if}
