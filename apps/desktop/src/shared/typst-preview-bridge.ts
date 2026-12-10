export const ZIEGEL_PREVIEW_SOURCE = 'ziegel-typst-preview' as const;

export interface PreviewThemeTokens {
  dark: boolean;
  dimPagesInDark: boolean;
  canvas: string;
  paper: string;
  shadowPaper: string;
  pageFilter: string;
  scrollbar: string;
  pdfSelection: string;
  primary: string;
}

/** Messages sent from TypstPreview.svelte -> injected iframe bridge. */
export type HostToPreviewMessage =
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'theme';
      tokens: PreviewThemeTokens;
    }
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'zoom';
      mode: 'width' | 'percent';
      value?: number;
    }
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'scroll-sync';
      enabled: boolean;
    };

/** Messages sent from injected iframe bridge -> TypstPreview.svelte. */
export type PreviewToHostMessage =
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'ready';
    }
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'state';
      pageNumber: number;
      totalPages: number;
      zoomPercent: number;
      zoomMode: 'width' | 'percent';
    }
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'open-external';
      url: string;
    }
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'shortcut';
      key: string;
      code?: string;
      ctrlKey?: boolean;
      metaKey?: boolean;
      shiftKey: boolean;
      altKey: boolean;
      repeat?: boolean;
    }
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'render-status';
      ready: boolean;
    };

// Runs in the preview iframe, before Tinymist's module installs its event handlers.
export const typstPreviewBridgeHtml = `<script id="ziegel-preview-bridge">
(() => {
  const source = ${JSON.stringify(ZIEGEL_PREVIEW_SOURCE)};
  const send = (type, data = {}) => parent.postMessage({ source, type, ...data }, '*');
  const MIN_ZOOM = 50, MAX_ZOOM = 400;
  const clampZoom = value => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value));
  const theme = { canvas:'canvas', paper:'paper', shadowPaper:'shadow-paper', pageFilter:'page-filter',
    scrollbar:'scrollbar', pdfSelection:'pdf-selection', primary:'primary' };
  let mode = 'width', percent = 100, requested = 100, sync = true, frame = 0, previous = '', rendered;
  let pinchTimer, clickTimer, lastPointer, down = null, dragged = false;
  const configured = new WeakSet();
  const byId = (id) => document.getElementById(id);
  const pages = () => [...document.querySelectorAll(
    '#typst-app .typst-page-inner, #typst-app .typst-doc[data-render-mode="canvas"] > .typst-page')];
  function metrics() {
    const main = byId('typst-container-main'), container = byId('typst-container');
    if (!main || !container) return null;
    const doc = container.documents?.at(-1), renderer = doc?.impl ?? doc, visiblePages = pages();
    const info = doc?.kModule?.retrievePagesInfo() ?? [];
    const width = Math.max(...info.map(page => page.width), ...visiblePages.map(page =>
      Number((page.firstElementChild ?? page).getAttribute('data-page-width'))), 0);
    const availableWidth = Math.max(1, main.clientWidth - 48);
    const fit = width ? 100 * availableWidth / (width * 4 / 3) : 100;
    if (renderer && width && !configured.has(doc)) {
      const retrieve = renderer.retrieveDOMState.bind(renderer);
      renderer.retrieveDOMState = () => { const state = retrieve(); return { ...state, width: Math.max(1, state.width - 48) }; };
      configured.add(doc);
    }
    return { main, container, doc, renderer, visiblePages, info, width, availableWidth, fit };
  }
  const canRescale = (renderer) => typeof renderer?.r?.rescale === 'function';
  const hasSelection = () => {
    const selection = typeof getSelection === 'function' ? getSelection() : null;
    return Boolean(selection && !selection.isCollapsed && selection.toString().length > 0);
  };
  function applyScale(m, syncOnly) {
    const { doc, renderer, width, availableWidth, fit } = m;
    if (!renderer || !width) return false;
    const ratio = mode === 'width' ? 1 : requested / fit;
    if (Math.abs(renderer.currentScaleRatio - ratio) <= 0.00001 && renderer.cachedDOMState?.width === availableWidth) {
      return false;
    }
    renderer.currentScaleRatio = ratio;
    if (syncOnly && canRescale(renderer)) {
      renderer.cachedDOMState = renderer.retrieveDOMState();
      renderer.r.rescale();
      return true;
    }
    doc.addViewportChange();
    return true;
  }
  function anchorZoom(m, point, syncOnly) {
    const { main } = m;
    const target = byId('typst-app')?.firstElementChild;
    const before = target?.getBoundingClientRect?.();
    const view = main.getBoundingClientRect();
    const px = point?.x ?? view.left + view.width / 2;
    const py = point?.y ?? view.top + view.height / 3;
    const rx = before && before.width > 0 ? (px - before.left) / before.width : null;
    const ry = before && before.height > 0 ? (py - before.top) / before.height : null;
    const synced = syncOnly && canRescale(m.renderer);
    applyScale(m, syncOnly);
    if (!target || rx === null || ry === null) return;
    const applyScroll = () => {
      const after = target.getBoundingClientRect();
      if (after.width > 0 && after.height > 0) {
        main.scrollLeft += after.left + after.width * rx - px;
        main.scrollTop += after.top + after.height * ry - py;
      }
    };
    if (synced) applyScroll();
    else requestAnimationFrame(applyScroll);
  }
  const clearPinch = () => { if (pinchTimer !== undefined) { clearTimeout(pinchTimer); pinchTimer = undefined; } };
  const clearClick = () => { if (clickTimer !== undefined) { clearTimeout(clickTimer); clickTimer = undefined; } };
  function update() {
    frame = 0;
    const m = metrics();
    if (!m) return;
    const { main, visiblePages, info, fit } = m;
    percent = mode === 'width' ? Math.round(fit) : Math.round(requested);
    if (!pinchTimer) applyScale(m, false);
    const anchor = main.getBoundingClientRect().top + main.clientHeight * 0.35;
    let index = visiblePages.findIndex(page => page.getBoundingClientRect().bottom > anchor);
    if (index < 0) index = Math.max(0, visiblePages.length - 1);
    const page = visiblePages[index], totalPages = info.length || visiblePages.length;
    const pageNumber = Number(page?.getAttribute('data-page-number') ?? index) + 1;
    const state = { pageNumber, totalPages, zoomMode: mode, zoomPercent: percent };
    const key = JSON.stringify(state);
    if (key !== previous) { previous = key; send('state', state); }
    const ready = visiblePages.length > 0;
    if (rendered !== ready) { rendered = ready; send('render-status', { ready }); }
  }
  const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
  addEventListener('message', ({ source: sender, data }) => {
    if (sender !== parent || data?.source !== source) return;
    if (data.type === 'theme') {
      const style = document.documentElement.style;
      for (const [key, variable] of Object.entries(theme)) style.setProperty('--ziegel-' + variable, data.tokens[key]);
      const shadow = data.tokens.shadowPaper?.split(/,(?![^()]*\\))/).map(part => 'drop-shadow(' + part.trim() + ')').join(' ');
      if (shadow) style.setProperty('--ziegel-svg-paper-shadow', shadow);
      if (!data.tokens.dark || !data.tokens.dimPagesInDark) style.setProperty('--ziegel-page-filter', 'none');
      style.colorScheme = data.tokens.dark ? 'dark' : 'light';
    } else if (data.type === 'zoom') {
      clearPinch();
      mode = data.mode;
      requested = data.value > 0 ? clampZoom(data.value) : percent;
      const m = metrics();
      if (m) {
        anchorZoom(m, null, true);
        if (canRescale(m.renderer)) m.doc?.addViewportChange?.();
      }
      schedule();
    } else if (data.type === 'scroll-sync') sync = data.enabled;
  });
  addEventListener('keydown', event => {
    if (event.isComposing) return;
    const key = event.key.toLowerCase(), mod = /mac/i.test(navigator.platform) ? event.metaKey : event.ctrlKey;
    const isCtrlTab = event.ctrlKey && !event.metaKey && !event.altKey && key === 'tab';
    const isPaneMove = mod && event.altKey && !event.shiftKey && (key === 'arrowleft' || key === 'arrowright');
    const isModShortcut = mod && !event.altKey && ((!event.shiftKey && ['s','p','n','w',',','\\\\','1','2','3','4','5','6','7','8','9'].includes(key))
        || ['=', '+', '-', '0'].includes(key)
        || (event.shiftKey && (['b','p','v'].includes(key) || event.code === 'BracketLeft' || event.code === 'BracketRight')));
    if (isModShortcut || isCtrlTab || isPaneMove) {
      event.preventDefault(); event.stopImmediatePropagation();
      send('shortcut', { key, code: event.code, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey, altKey: event.altKey, repeat: event.repeat });
    } else if (key.startsWith('arrow') || key === ' ' || ['?', 'o', 'g', 'h', 'j', 'k', 'l', 't'].includes(key)) {
      event.stopImmediatePropagation();
    }
  }, true);
  addEventListener('mousedown', event => {
    clearClick();
    if (event.button !== 0) return;
    down = { x: event.clientX, y: event.clientY };
    dragged = false;
  }, true);
  addEventListener('mousemove', event => {
    if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4) dragged = true;
  }, true);
  addEventListener('mouseup', () => { down = null; }, true);
  addEventListener('blur', () => { clearClick(); down = null; dragged = false; });
  function handleLink(event, allowNavigation) {
    const anchor = event.target?.closest?.('a');
    if (!anchor) return false;
    const href = (anchor.getAttribute('href') ?? anchor.getAttribute('xlink:href'))?.trim();
    if (href == null) return false;
    if (allowNavigation && href.startsWith('#')) return true;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (allowNavigation && /^(https?:|mailto:)/i.test(href)) send('open-external', { url: href });
    return true;
  }
  addEventListener('auxclick', event => {
    handleLink(event, event.button === 1);
  }, true);
  addEventListener('click', event => {
    clearClick();
    const suppress = dragged || hasSelection() || event.detail > 1;
    dragged = false;
    if (handleLink(event, !suppress)) return;
    const target = event.target;
    const app = target?.closest?.('#typst-app');
    if (!app) return;
    event.stopPropagation();
    if (suppress) return;
    // Delay only Tinymist's source jump so a double-click can select text.
    let root = target;
    while (root && !root.sourceMappingHandler) root = root.parentElement;
    if (!root) return;
    clickTimer = setTimeout(() => {
      clickTimer = undefined;
      if (hasSelection() || target.isConnected === false) return;
      root.sourceMappingHandler?.(event);
    }, 240);
  }, true);
  addEventListener('wheel', event => {
    if (!event.ctrlKey || !event.deltaY) return;
    event.preventDefault(); event.stopImmediatePropagation();
    const m = metrics();
    if (!m) return;
    const current = mode === 'width' ? m.fit : requested;
    const pixels = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaMode === 2 ? event.deltaY * 100 : event.deltaY;
    const clamped = Math.max(-25, Math.min(25, pixels));
    const next = clampZoom(current * Math.exp(-clamped * 0.01));
    if (Math.abs(next - current) < 0.001 && mode === 'percent') return;
    mode = 'percent';
    requested = next;
    lastPointer = { x: event.clientX, y: event.clientY };
    anchorZoom(m, lastPointer, true);
    schedule();
    clearPinch();
    pinchTimer = setTimeout(() => {
      pinchTimer = undefined;
      const settled = metrics();
      if (!settled) return;
      const rounded = Math.round(requested);
      if (Math.abs(rounded - requested) > 0.001) {
        requested = rounded;
        anchorZoom(settled, lastPointer, true);
      }
      settled.doc?.addViewportChange?.();
      schedule();
    }, 140);
  }, { capture: true, passive: false });
  document.addEventListener('DOMContentLoaded', () => {
    const container = byId('typst-container'), main = byId('typst-container-main'), app = byId('typst-app');
    container?.addEventListener?.('mousedown', event => {
      if (event.button === 0) event.stopImmediatePropagation();
    });
    if (container && typeof container.handleTypstLocation === 'function') {
      const jump = container.handleTypstLocation;
      container.handleTypstLocation = function (...args) { if (sync) return jump.apply(this, args); };
    }
    if (app) new MutationObserver(schedule).observe(app, { childList: true, subtree: true });
    main?.addEventListener('scroll', schedule, { passive: true });
    addEventListener('resize', schedule);
    send('ready'); schedule();
  });
})();
</script>`;
