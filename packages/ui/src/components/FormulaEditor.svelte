<script lang="ts">
  import { Search, X } from 'lucide-svelte';
  import { tick } from 'svelte';
  import {
    applyFormulaTemplate,
    FORMULA_CATEGORIES,
    FORMULA_ITEMS,
    filterFormulaItems,
    type FormulaApplyResult,
    type FormulaCategoryId,
    type FormulaItem,
    type FormulaSyntax,
    type LatexConversionResult,
    shiftTabStops,
    type TabStop,
    templateSyntaxHint,
  } from '../formula';

  interface Props {
    syntax?: FormulaSyntax;
    initialValue?: string;
    initialDisplay?: boolean;
    editing?: boolean;
    renderPreview?: (source: string, display: boolean) => string | undefined;
    convertLatex?: (raw: string) => LatexConversionResult | undefined;
    onApply: (result: FormulaApplyResult) => void;
    onClose: () => void;
  }

  let {
    syntax = 'typst',
    initialValue = '',
    initialDisplay = false,
    editing = false,
    renderPreview,
    convertLatex,
    onApply,
    onClose,
  }: Props = $props();

  let value = $state('');
  let display = $state(false);
  let category = $state<FormulaCategoryId>('structures');
  let filter = $state('');
  let hovered = $state<FormulaItem | null>(null);
  let tabStops = $state<TabStop[]>([]);
  let lastValidHtml = $state<string | undefined>(undefined);
  let pasteUndo = $state<{
    rawValue: string;
    rawCaret: number;
    previousDisplay: boolean;
  } | null>(null);

  let textarea = $state<HTMLTextAreaElement | null>(null);
  let searchInput = $state<HTMLInputElement | null>(null);
  let tabsEl = $state<HTMLDivElement | null>(null);
  let tabsWidth = $state(0);
  let tabsFadeRight = $state(false);
  let prevValue = '';
  let prevSelectionStart = 0;
  let prevSelectionEnd = 0;

  function updateTabsFade() {
    if (!tabsEl) return;
    tabsFadeRight = tabsEl.scrollWidth - tabsEl.clientWidth - tabsEl.scrollLeft > 1;
  }

  $effect(() => {
    void tabsWidth;
    void tabsEl;
    updateTabsFade();
  });

  $effect(() => {
    value = initialValue;
    prevValue = initialValue;
    display = initialDisplay;
    tabStops = [];
    pasteUndo = null;
    lastValidHtml = undefined;
    void tick().then(() => {
      if (!textarea) return;
      textarea.focus();
      const end = textarea.value.length;
      textarea.setSelectionRange(end, end);
      syncTextareaHeight();
    });
  });

  const trimmed = $derived(value.trim());
  const renderedHtml = $derived(
    trimmed && renderPreview ? renderPreview(trimmed, display) : undefined,
  );

  $effect(() => {
    if (!trimmed) {
      lastValidHtml = undefined;
    } else if (renderedHtml) {
      lastValidHtml = renderedHtml;
    }
  });

  const previewHtml = $derived(renderedHtml ?? lastValidHtml);
  const previewStale = $derived(Boolean(trimmed && !renderedHtml && lastValidHtml));
  const previewUnavailable = $derived(
    Boolean(trimmed && renderPreview && !renderedHtml && !lastValidHtml),
  );

  const visibleItems = $derived(
    filter.trim()
      ? filterFormulaItems(filter, syntax)
      : FORMULA_ITEMS.filter((item) => item.category === category),
  );

  function syncTextareaHeight() {
    if (!textarea) return;
    textarea.style.height = 'auto';
    const next = Math.min(Math.max(textarea.scrollHeight, 26), 112);
    textarea.style.height = `${next}px`;
  }

  $effect(() => {
    void value;
    syncTextareaHeight();
  });

  function snapshotSelection() {
    if (!textarea) return;
    prevSelectionStart = textarea.selectionStart ?? value.length;
    prevSelectionEnd = textarea.selectionEnd ?? value.length;
  }

  function handleInput() {
    const delta = value.length - prevValue.length;
    if (tabStops.length) {
      tabStops = shiftTabStops(tabStops, prevSelectionStart, prevSelectionEnd, delta);
    }
    pasteUndo = null;
    prevValue = value;
    snapshotSelection();
  }

  function insertItem(item: FormulaItem) {
    const start = textarea?.selectionStart ?? value.length;
    const end = textarea?.selectionEnd ?? value.length;
    const wasEmpty = !value.trim();
    const template = item[syntax];
    const next = applyFormulaTemplate(value, start, end, template);

    value = next.value;
    prevValue = next.value;
    tabStops = next.tabStops;
    pasteUndo = null;
    if (wasEmpty && (item.id === 'aligned' || item.id === 'cases')) {
      display = true;
    }

    void tick().then(() => {
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(next.selectionStart, next.selectionEnd);
      snapshotSelection();
      syncTextareaHeight();
    });
  }

  function handlePaste(event: ClipboardEvent) {
    if (syntax !== 'typst' || !convertLatex || !textarea) return;
    const raw = event.clipboardData?.getData('text/plain');
    if (!raw) return;
    const converted = convertLatex(raw);
    if (!converted || converted.source === raw) return;

    event.preventDefault();
    const start = textarea.selectionStart ?? value.length;
    const end = textarea.selectionEnd ?? value.length;
    const before = value.slice(0, start);
    const after = value.slice(end);
    const wasEmpty = !value.trim();
    const previousDisplay = display;

    const rawValue = `${before}${raw}${after}`;
    const rawCaret = start + raw.length;
    const nextValue = `${before}${converted.source}${after}`;
    const nextCaret = start + converted.source.length;

    value = nextValue;
    prevValue = nextValue;
    tabStops = [];
    pasteUndo = { rawValue, rawCaret, previousDisplay };
    if (wasEmpty && converted.display !== undefined) {
      display = converted.display;
    }

    void tick().then(() => {
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(nextCaret, nextCaret);
      snapshotSelection();
      syncTextareaHeight();
    });
  }

  function revertPaste() {
    if (!pasteUndo) return;
    const { rawValue, rawCaret, previousDisplay } = pasteUndo;
    value = rawValue;
    prevValue = rawValue;
    display = previousDisplay;
    tabStops = [];
    pasteUndo = null;
    void tick().then(() => {
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(rawCaret, rawCaret);
      snapshotSelection();
      syncTextareaHeight();
    });
  }

  function apply() {
    if (!trimmed) return;
    onApply({ source: trimmed, display });
  }

  function handleTextareaKeydown(event: KeyboardEvent) {
    snapshotSelection();
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === 'Tab' && !event.shiftKey && tabStops.length > 0) {
      event.preventDefault();
      const [nextStop, ...rest] = tabStops;
      tabStops = rest;
      textarea?.setSelectionRange(nextStop.start, nextStop.end);
      snapshotSelection();
      return;
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey || !event.shiftKey)) {
      event.preventDefault();
      apply();
    }
  }

  function handleSearchKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (filter) {
        filter = '';
      } else {
        textarea?.focus();
      }
      return;
    }
    if (event.key === 'Enter' && visibleItems.length > 0) {
      event.preventDefault();
      insertItem(visibleItems[0]);
      filter = '';
    }
  }

  function handlePanelKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && document.activeElement !== searchInput) {
      event.preventDefault();
      onClose();
    }
  }
</script>

<div
  class="formula-popover"
  role="dialog"
  tabindex={-1}
  aria-label={editing ? 'Edit formula' : 'Insert formula'}
  onkeydown={handlePanelKeydown}
>
  <div class="preview-band">
    <div class="mode-toggle" role="radiogroup" aria-label="Equation display style">
      <button
        type="button"
        role="radio"
        aria-checked={!display}
        class="mode-option"
        data-active={!display ? '' : undefined}
        onmousedown={(event) => event.preventDefault()}
        onclick={() => { display = false; }}
      >
        Inline
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={display}
        class="mode-option"
        data-active={display ? '' : undefined}
        onmousedown={(event) => event.preventDefault()}
        onclick={() => { display = true; }}
      >
        Display
      </button>
    </div>

    <div class={['preview-stage', display && 'is-display']}>
      {#if previewHtml}
        <div class={['preview-math', previewStale && 'is-stale']}>
          {@html previewHtml}
        </div>
      {:else if previewUnavailable}
        <span class="preview-note">Preview unavailable</span>
      {:else}
        <span class="preview-placeholder" aria-hidden="true">f(x)</span>
      {/if}
    </div>
  </div>

  <div class="input-band">
    <textarea
      bind:this={textarea}
      bind:value
      rows={1}
      spellcheck={false}
      autocomplete="off"
      autocapitalize="off"
      class="source-input"
      aria-label={syntax === 'typst' ? 'Typst math expression' : 'LaTeX math expression'}
      placeholder={syntax === 'typst'
        ? 'Typst math or paste LaTeX…'
        : 'LaTeX math…'}
      oninput={handleInput}
      onpaste={handlePaste}
      onkeydown={handleTextareaKeydown}
      onselect={snapshotSelection}
      onclick={snapshotSelection}
    ></textarea>
  </div>

  <div class="palette-band">
    <div class="palette-bar">
      <div
        bind:this={tabsEl}
        bind:clientWidth={tabsWidth}
        onscroll={updateTabsFade}
        class={['category-tabs', tabsFadeRight && 'fade-right']}
        role="tablist"
        aria-label="Symbol categories"
      >
        {#each FORMULA_CATEGORIES as tab (tab.id)}
          <button
            type="button"
            role="tab"
            aria-selected={!filter.trim() && category === tab.id}
            class="category-tab"
            data-active={!filter.trim() && category === tab.id ? '' : undefined}
            onmousedown={(event) => event.preventDefault()}
            onclick={() => {
              filter = '';
              category = tab.id;
            }}
          >
            {tab.label}
          </button>
        {/each}
      </div>

      <label class="search-box">
        <Search size={11} strokeWidth={1.75} class="search-icon" />
        <input
          bind:this={searchInput}
          bind:value={filter}
          type="text"
          class="search-input"
          placeholder="Filter"
          aria-label="Filter formula symbols"
          onkeydown={handleSearchKeydown}
        />
        {#if filter}
          <button
            type="button"
            class="search-clear"
            aria-label="Clear filter"
            onmousedown={(event) => event.preventDefault()}
            onclick={() => {
              filter = '';
              textarea?.focus();
            }}
          >
            <X size={10} strokeWidth={1.75} />
          </button>
        {/if}
      </label>
    </div>

    <div class="tile-grid" role="group" aria-label="Formula templates and symbols">
      {#each visibleItems as item (item.id)}
        {const syntaxHint = $derived(templateSyntaxHint(item[syntax]))}
        <button
          type="button"
          class="tile"
          title={`${item.label} (${syntaxHint})`}
          aria-label={item.label}
          onmousedown={(event) => event.preventDefault()}
          onpointerenter={() => { hovered = item; }}
          onpointerleave={() => { if (hovered?.id === item.id) hovered = null; }}
          onfocus={() => { hovered = item; }}
          onblur={() => { if (hovered?.id === item.id) hovered = null; }}
          onclick={() => insertItem(item)}
        >
          {#if item.visual.kind === 'frac'}
            <span class="vis-frac" aria-hidden="true">
              <span>{item.visual.num}</span>
              <span class="vis-frac-bar"></span>
              <span>{item.visual.den}</span>
            </span>
          {:else if item.visual.kind === 'script'}
            <span class="vis-script" aria-hidden="true">
              <span class="vis-italic">{item.visual.base}</span>{#if item.visual.sup}<sup>{item.visual.sup}</sup>{/if}{#if item.visual.sub}<sub>{item.visual.sub}</sub>{/if}
            </span>
          {:else if item.visual.kind === 'root'}
            {#if item.visual.index}
              <svg class="vis-svg" width="22" height="16" viewBox="0 0 22 16" aria-hidden="true">
                <text x="3.2" y="6.8" text-anchor="middle" fill="currentColor" font-family="var(--font-serif)" font-style="italic" font-size="7.5">{item.visual.index}</text>
                <path d="M3.5 9.8 L5.6 8.8 L8.5 13.8 L11.5 2.8 L20.5 2.8" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round" />
                <text x="15.8" y="12.5" text-anchor="middle" fill="currentColor" font-family="var(--font-serif)" font-style="italic" font-size="11.5">{item.visual.body}</text>
              </svg>
            {:else}
              <svg class="vis-svg" width="20" height="16" viewBox="0 0 20 16" aria-hidden="true">
                <path d="M2 9.2 L4.2 8.2 L7.2 13.6 L10.2 2.8 L18.5 2.8" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round" />
                <text x="14.2" y="12.5" text-anchor="middle" fill="currentColor" font-family="var(--font-serif)" font-style="italic" font-size="11.5">{item.visual.body}</text>
              </svg>
            {/if}
          {:else if item.visual.kind === 'accent'}
            <svg class="vis-svg" width="16" height="18" viewBox="0 0 16 18" aria-hidden="true">
              {#if item.visual.mark === '^'}
                <path d="M4.2 5.4 L8 2.3 L11.8 5.4" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />
              {:else if item.visual.mark === '¯'}
                <path d="M3.8 4.4 L12.2 4.4" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" />
              {:else if item.visual.mark === '→'}
                <path d="M3.2 4.4 L12.4 4.4 M10 2.3 L12.6 4.4 L10 6.5" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round" />
              {:else}
                <text x="8" y="6" text-anchor="middle" fill="currentColor" font-family="var(--font-sans)" font-size="8">{item.visual.mark}</text>
              {/if}
              <text x="8" y="14.2" text-anchor="middle" fill="currentColor" font-family="var(--font-serif)" font-style="italic" font-size="13">{item.visual.base}</text>
            </svg>
          {:else if item.visual.kind === 'matrix'}
            <span class="vis-matrix" aria-hidden="true">
              <span class="vis-delim">{item.visual.left}</span>
              <span
                class="vis-matrix-dots"
                style:grid-template-columns={`repeat(${item.visual.cols}, 3px)`}
              >
                {#each Array(item.visual.rows * item.visual.cols) as _}
                  <span class="vis-dot"></span>
                {/each}
              </span>
              <span class="vis-delim">{item.visual.right}</span>
            </span>
          {:else if item.visual.kind === 'cases'}
            <span class="vis-cases" aria-hidden="true">
              <span class="vis-delim">{'{'}</span>
              <span class="vis-case-lines">
                <span></span>
                <span></span>
              </span>
            </span>
          {:else if item.visual.kind === 'align'}
            <span class="vis-align" aria-hidden="true">&=</span>
          {:else}
            <span
              class={['vis-text', item.visual.italic && 'vis-italic', item.visual.bold && 'vis-bold']}
              aria-hidden="true"
            >
              {item.visual.text}
            </span>
          {/if}
        </button>
      {:else}
        <p class="empty">No matching symbols.</p>
      {/each}
    </div>
  </div>

  <div class="footer">
    <div class="status">
      {#if hovered}
        <span class="hint-label">{hovered.label}</span>
        <code class="hint-code">{templateSyntaxHint(hovered[syntax])}</code>
      {:else if pasteUndo}
        <span class="hint-muted">Converted from LaTeX</span>
        <button
          type="button"
          class="link-action"
          onmousedown={(event) => event.preventDefault()}
          onclick={revertPaste}
        >
          Keep raw
        </button>
      {:else if tabStops.length > 0}
        <span class="hint-muted">Next field</span>
        <kbd aria-hidden="true">⇥</kbd>
      {/if}
    </div>

    <div class="actions">
      <button
        type="button"
        class="btn-ghost"
        onmousedown={(event) => event.preventDefault()}
        onclick={onClose}
      >
        Cancel
      </button>
      <button
        type="button"
        class="btn-primary"
        disabled={!trimmed}
        onmousedown={(event) => event.preventDefault()}
        onclick={apply}
      >
        {editing ? 'Update' : 'Insert'}
        <kbd class="kbd-primary" aria-hidden="true">↵</kbd>
      </button>
    </div>
  </div>
</div>

<style>
  .formula-popover {
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--popover);
    color: var(--popover-foreground);
    box-shadow: var(--ziegel-shadow-popover);
    font-family: var(--font-sans);
    animation: formula-pop-in 150ms var(--ziegel-ease-snappy);
  }

  @keyframes formula-pop-in {
    from {
      opacity: 0;
      scale: 0.98;
    }
    to {
      opacity: 1;
      scale: 1;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .formula-popover {
      animation: none;
    }
  }

  .preview-band {
    position: relative;
    display: flex;
    flex-direction: column;
    min-height: 72px;
    max-height: 152px;
    border-bottom: 1px solid var(--border);
    background: color-mix(in oklab, var(--muted) 42%, var(--popover));
  }

  .mode-toggle {
    position: absolute;
    top: 6px;
    right: 6px;
    z-index: 1;
    display: inline-flex;
    gap: 2px;
    padding: 2px;
    border-radius: 5px;
    background: color-mix(in oklab, var(--muted) 85%, transparent);
    border: 1px solid color-mix(in oklab, var(--border) 80%, transparent);
  }

  .mode-option {
    height: 20px;
    padding: 0 7px;
    border-radius: 3px;
    font-size: 0.6875rem;
    line-height: 1;
    color: var(--muted-foreground);
    transition: background-color 100ms, color 100ms;
  }

  .mode-option:hover {
    color: var(--foreground);
  }

  .mode-option[data-active] {
    background: var(--background);
    color: var(--foreground);
    font-weight: 500;
  }

  .preview-stage {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 72px;
    padding: 16px 14px;
    overflow: auto;
  }

  .preview-math {
    max-width: 100%;
    color: var(--foreground);
    font-size: 0.9375rem;
    transition: opacity 100ms;
  }

  .preview-stage.is-display .preview-math {
    font-size: 1rem;
  }

  .preview-math :global(.katex-display) {
    margin: 0;
  }

  .preview-math.is-stale {
    opacity: 0.42;
  }

  .preview-placeholder {
    font-family: var(--font-serif);
    font-style: italic;
    font-size: 1.0625rem;
    color: var(--muted-foreground);
    opacity: 0.3;
    user-select: none;
  }

  .preview-note {
    font-size: 0.75rem;
    color: var(--muted-foreground);
  }

  .input-band {
    padding: 7px 10px;
    border-bottom: 1px solid var(--border);
    background: var(--background);
  }

  .source-input {
    display: block;
    width: 100%;
    min-height: 24px;
    max-height: 112px;
    padding: 2px 0;
    resize: none;
    border: 0;
    outline: none;
    background: transparent;
    color: var(--foreground);
    font-family: var(--font-mono);
    font-size: 0.8125rem;
    line-height: 1.5;
    font-variant-ligatures: none;
  }

  .source-input::placeholder {
    color: var(--muted-foreground);
    opacity: 0.75;
  }

  .palette-band {
    padding: 6px 8px 8px;
  }

  .palette-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-bottom: 6px;
  }

  .category-tabs {
    display: flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
  }

  .category-tabs.fade-right {
    mask-image: linear-gradient(to right, black calc(100% - 14px), transparent);
  }

  .category-tabs::-webkit-scrollbar {
    display: none;
  }

  .category-tab {
    flex-shrink: 0;
    height: 22px;
    padding: 0 6px;
    border-radius: 4px;
    font-size: 0.6875rem;
    color: var(--muted-foreground);
    transition: background-color 100ms, color 100ms;
  }

  .category-tab:hover {
    color: var(--foreground);
    background: color-mix(in oklab, var(--accent) 60%, transparent);
  }

  .category-tab[data-active] {
    background: var(--accent);
    color: var(--foreground);
    font-weight: 500;
  }

  .search-box {
    position: relative;
    display: flex;
    align-items: center;
    flex-shrink: 0;
    width: 84px;
    height: 22px;
    padding: 0 4px 0 20px;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--background);
    transition: border-color 100ms;
  }

  .search-box:focus-within {
    border-color: var(--ring);
  }

  .search-box :global(.search-icon) {
    position: absolute;
    left: 6px;
    color: var(--muted-foreground);
    pointer-events: none;
  }

  .search-input {
    width: 100%;
    min-width: 0;
    border: 0;
    outline: none;
    background: transparent;
    color: var(--foreground);
    font-size: 0.6875rem;
    line-height: 1;
  }

  .search-input::placeholder {
    color: var(--muted-foreground);
  }

  .search-clear {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    border-radius: 3px;
    color: var(--muted-foreground);
  }

  .search-clear:hover {
    background: var(--accent);
    color: var(--foreground);
  }

  .tile-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(36px, 1fr));
    gap: 3px;
    max-height: 112px;
    overflow-y: auto;
  }

  .tile {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 30px;
    padding: 0 4px;
    border: 1px solid transparent;
    border-radius: 4px;
    color: var(--foreground);
    font-family: var(--font-serif);
    font-size: 0.875rem;
    line-height: 1;
    transition: background-color 100ms, border-color 100ms;
  }

  .tile:hover,
  .tile:focus-visible {
    background: var(--accent);
    border-color: color-mix(in oklab, var(--border) 70%, transparent);
    outline: none;
  }

  .vis-text {
    font-size: 0.9375rem;
  }

  .vis-italic {
    font-style: italic;
  }

  .vis-bold {
    font-weight: 600;
  }

  .vis-frac {
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    gap: 1px;
    font-size: 0.625rem;
    font-style: italic;
    line-height: 1;
  }

  .vis-frac-bar {
    width: 12px;
    height: 1px;
    background: currentColor;
  }

  .vis-script {
    font-size: 0.875rem;
  }

  .vis-script sup,
  .vis-script sub {
    font-size: 0.5625rem;
    font-style: italic;
  }

  .vis-svg {
    display: block;
    overflow: visible;
  }

  .vis-matrix {
    display: inline-flex;
    align-items: center;
    gap: 2px;
  }

  .vis-delim {
    font-family: var(--font-sans);
    font-size: 0.875rem;
    font-weight: 400;
    line-height: 1;
  }

  .vis-matrix-dots {
    display: grid;
    gap: 3px;
  }

  .vis-dot {
    width: 3px;
    height: 3px;
    border-radius: 999px;
    background: currentColor;
    opacity: 0.8;
  }

  .vis-cases {
    display: inline-flex;
    align-items: center;
    gap: 2px;
  }

  .vis-case-lines {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .vis-case-lines span {
    width: 8px;
    height: 1.5px;
    border-radius: 1px;
    background: currentColor;
    opacity: 0.8;
  }

  .vis-align {
    font-family: var(--font-mono);
    font-size: 0.75rem;
  }

  .empty {
    grid-column: 1 / -1;
    padding: 10px 4px;
    text-align: center;
    font-family: var(--font-sans);
    font-size: 0.75rem;
    color: var(--muted-foreground);
  }

  .footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 8px;
    border-top: 1px solid var(--border);
    background: color-mix(in oklab, var(--muted) 25%, var(--popover));
  }

  .status {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1;
    overflow: hidden;
    font-size: 0.6875rem;
    line-height: 1rem;
  }

  .hint-label {
    flex-shrink: 0;
    color: var(--muted-foreground);
  }

  .hint-code {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    color: var(--syn-math);
  }

  .hint-muted {
    color: var(--muted-foreground);
    white-space: nowrap;
  }

  .link-action {
    flex-shrink: 0;
    color: var(--ziegel-link);
    font-size: 0.6875rem;
    font-weight: 500;
  }

  .link-action:hover {
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .actions {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }

  .btn-ghost {
    height: 24px;
    padding: 0 8px;
    border-radius: 5px;
    font-size: 0.75rem;
    color: var(--muted-foreground);
    transition: background-color 100ms, color 100ms;
  }

  .btn-ghost:hover {
    background: var(--accent);
    color: var(--foreground);
  }

  .btn-primary {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 24px;
    padding: 0 9px;
    border-radius: 5px;
    background: var(--primary);
    color: var(--primary-foreground);
    font-size: 0.75rem;
    font-weight: 500;
    transition: opacity 100ms;
  }

  .btn-primary:hover:enabled {
    opacity: 0.92;
  }

  .btn-primary:disabled {
    opacity: 0.45;
  }

  kbd {
    padding: 0 4px;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--popover);
    color: var(--muted-foreground);
    font-size: 0.6875rem;
  }

  .kbd-primary {
    border-color: color-mix(in oklab, var(--primary-foreground) 30%, transparent);
    background: color-mix(in oklab, var(--primary-foreground) 14%, transparent);
    color: var(--primary-foreground);
  }
</style>
