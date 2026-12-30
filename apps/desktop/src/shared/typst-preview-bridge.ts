import {
  createWheelScroll,
  MAX_ZOOM,
  MIN_ZOOM,
  READING_LINE,
  wheelZoomFactor,
} from './document-wheel';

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
  const MIN_ZOOM = ${MIN_ZOOM}, MAX_ZOOM = ${MAX_ZOOM};
  const readingLine = ${READING_LINE};
  const createWheelScroll = ${createWheelScroll};
  const wheelZoomFactor = ${wheelZoomFactor};
  const clampZoom = value => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value));
  const theme = { canvas:'canvas', paper:'paper', shadowPaper:'shadow-paper', pageFilter:'page-filter',
    scrollbar:'scrollbar', pdfSelection:'pdf-selection', primary:'primary' };
  let mode = 'width', percent = 100, requested = 100, sync = true, frame = 0, previous = '', rendered;
  let zoomTimer, clickTimer, down = null, dragged = false;
  let layout, scrollWheel, pendingZoom, gapAnchor;
  const configured = new WeakSet();
  const byId = (id) => document.getElementById(id);
  // Tinymist replaces page geometry on document patches. Scrolling and
  // pinching must not walk the SVG glyphs or copy page info out of WASM.
  function metrics() {
    const main = byId('typst-container-main'), container = byId('typst-container');
    if (!main || !container) return null;
    const doc = container.documents?.at(-1), renderer = doc?.impl ?? doc;
    const app = byId('typst-app'), root = app?.firstElementChild;
    if (!layout || layout.doc !== doc || layout.root !== root) {
      const svg = root?.tagName === 'svg';
      const pages = svg
        ? Array.from(root.children).filter(el => el.classList.contains('typst-page-inner'))
        : document.querySelectorAll('#typst-app .typst-doc[data-render-mode="canvas"] .typst-page');
      const info = svg ? [] : doc?.kModule?.retrievePagesInfo() ?? [];
      const width = svg ? Number(root.getAttribute('data-width')) : Math.max(0,
        ...info.map(page => page.width),
        ...Array.from(pages, page => Number((page.firstElementChild ?? page).getAttribute('data-page-width'))));
      layout = { doc, root, svg, pages, width, totalPages: info.length || pages.length };
    }
    const { width } = layout;
    const availableWidth = Math.max(1, main.clientWidth - 48);
    const fit = width ? 100 * availableWidth / (width * 4 / 3) : 100;
    if (renderer && width && !configured.has(doc)) {
      const retrieve = renderer.retrieveDOMState.bind(renderer);
      renderer.retrieveDOMState = () => { const state = retrieve(); return { ...state, width: Math.max(1, state.width - 48) }; };
      configured.add(doc);
    }
    return { ...layout, main, app, renderer, availableWidth, fit };
  }
  function pageAt(pages, y) {
    let low = 0, high = pages.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (pages[mid].getBoundingClientRect().top <= y) low = mid;
      else high = mid - 1;
    }
    return low;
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
  function anchorZoom(m, point, transient) {
    const { main, pages, app, root, renderer } = m;
    const view = main.getBoundingClientRect();
    const px = point?.x ?? view.left + view.width / 2;
    const py = point?.y ?? view.top + view.height / 3;
    const index = pageAt(pages, point?.y ?? view.top + main.clientHeight * readingLine);
    const target = pages[index];
    const before = target?.getBoundingClientRect();
    const synced = canRescale(renderer);
    gapAnchor = undefined;
    let maxLeft = Infinity;
    if (transient && m.svg && synced && m.width) {
      // Scale the composited layer until the gesture ends. Changing the SVG
      // dimensions on every frame forces layout and paint of its contents.
      const scale = requested / m.fit / renderer.currentScaleRatio;
      const width = root.width.baseVal.value;
      // CSS transforms can extend scroll bounds but cannot shrink them.
      maxLeft = Math.max(0, width * scale - m.availableWidth);
      const left = Math.max(0, (m.availableWidth - width * scale) / 2);
      const oldLeft = Math.max(0, (m.availableWidth - width) / 2);
      app.style.willChange = 'transform';
      app.style.translate = (left - oldLeft * scale) + 'px';
      app.style.scale = String(scale);
      // Transformed overflow by itself would swallow the scroller's padding.
      app.style.marginRight = Math.max(0, width * (scale - 1)) + 'px';
    } else {
      if (app?.style?.scale) {
        app.style.willChange = app.style.scale = app.style.translate = app.style.marginRight = '';
      }
      applyScale(m, true);
    }
    if (!before?.width || !before.height) return;
    const rx = (px - before.left) / before.width, ry = (py - before.top) / before.height;
    const applyScroll = () => {
      const after = target.getBoundingClientRect();
      const pageTop = after.top + main.scrollTop;
      main.scrollLeft = Math.min(maxLeft, main.scrollLeft + after.left + after.width * rx - px);
      main.scrollTop += after.top + after.height * ry - py;
      // The next SVG patch restores fixed-size gaps between pages. Preserve
      // the page's position in the document, including any intervening scroll.
      if (!transient && m.svg) gapAnchor = { index, top: pageTop };
    };
    if (synced) applyScroll();
    else requestAnimationFrame(applyScroll);
  }
  function commitZoom(m, point) {
    pendingZoom = undefined;
    zoomTimer = undefined;
    anchorZoom(m, point, false);
    if (canRescale(m.renderer)) m.doc.addViewportChange();
    schedule();
  }
  function deferZoom(point) {
    if (zoomTimer !== undefined) clearTimeout(zoomTimer);
    pendingZoom = point;
    schedule();
    zoomTimer = setTimeout(() => {
      const m = metrics();
      if (!m) return;
      requested = Math.round(requested);
      commitZoom(m, point);
    }, point ? 140 : 120);
  }
  const clearClick = () => { if (clickTimer !== undefined) { clearTimeout(clickTimer); clickTimer = undefined; } };
  function update() {
    frame = 0;
    const m = metrics();
    if (!m) return;
    const { main, pages, totalPages, fit } = m;
    percent = mode === 'width' ? Math.round(fit) : Math.round(requested);
    if (pendingZoom !== undefined) {
      anchorZoom(m, pendingZoom, true);
      pendingZoom = undefined;
    } else if (zoomTimer === undefined) applyScale(m, false);
    const anchor = main.getBoundingClientRect().top + main.clientHeight * readingLine;
    const index = pageAt(pages, anchor), page = pages[index];
    const pageNumber = Number(page?.getAttribute('data-page-number') ?? index) + 1;
    const state = { pageNumber, totalPages, zoomMode: mode, zoomPercent: percent };
    const key = JSON.stringify(state);
    if (key !== previous) { previous = key; send('state', state); }
    const ready = pages.length > 0;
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
      const dimPages = Boolean(data.tokens.dark && data.tokens.dimPagesInDark);
      document.documentElement.toggleAttribute?.('data-dim-pages', dimPages);
      if (!dimPages) style.setProperty('--ziegel-page-filter', 'none');
      style.colorScheme = data.tokens.dark ? 'dark' : 'light';
    } else if (data.type === 'zoom') {
      mode = data.mode;
      requested = data.value > 0 ? clampZoom(data.value) : percent;
      const m = metrics();
      if (!m) return;
      if (mode === 'percent' && m.svg && canRescale(m.renderer)) deferZoom(null);
      else {
        if (zoomTimer !== undefined) clearTimeout(zoomTimer);
        commitZoom(m, null);
      }
    } else if (data.type === 'scroll-sync') sync = data.enabled;
  });
  addEventListener('keydown', event => {
    if (event.isComposing) return;
    const key = event.key.toLowerCase(), mod = /mac/i.test(navigator.platform) ? event.metaKey : event.ctrlKey;
    const isCtrlTab = event.ctrlKey && !event.metaKey && !event.altKey && key === 'tab';
    const isPaneMove = mod && event.altKey && !event.shiftKey && (key === 'arrowleft' || key === 'arrowright');
    const isModShortcut = mod && !event.altKey && ((!event.shiftKey && ['s','p','n','w',',','\\\\','1','2','3','4','5','6','7','8','9'].includes(key))
        || ['=', '+', '-', '0'].includes(key)
        || (event.shiftKey && (['b','p','t','v'].includes(key) || event.code === 'BracketLeft' || event.code === 'BracketRight')));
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
    scrollWheel?.(event);
    if (!event.ctrlKey) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (!event.deltaY) return;
    const current = mode === 'width' ? metrics()?.fit : requested;
    if (!current) return;
    const next = clampZoom(current * wheelZoomFactor(event.deltaY, event.deltaMode));
    if (Math.abs(next - current) < 0.001 && mode === 'percent') return;
    mode = 'percent';
    requested = next;
    deferZoom({ x: event.clientX, y: event.clientY });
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
    if (app) {
      let observedChild = null;
      const onStructureChange = () => {
        layout = undefined;
        if (gapAnchor) {
          const { index, top } = gapAnchor;
          gapAnchor = undefined;
          const page = metrics()?.pages[index];
          if (page) main.scrollTop += page.getBoundingClientRect().top + main.scrollTop - top;
        }
        schedule();
      };
      const childObserver = new MutationObserver(onStructureChange);
      const syncChildObserver = () => {
        const nextChild = app.firstElementChild;
        if (nextChild === observedChild) return;
        childObserver.disconnect?.();
        observedChild = nextChild;
        if (observedChild) {
          childObserver.observe(observedChild, {
            childList: true,
            attributes: true,
            attributeFilter: ['data-width', 'data-height', 'viewBox'],
          });
        }
      };
      new MutationObserver(() => {
        syncChildObserver();
        onStructureChange();
      }).observe(app, { childList: true });
      syncChildObserver();
    }
    if (main) scrollWheel = createWheelScroll(main);
    main?.addEventListener('scroll', schedule, { passive: true });
    addEventListener('resize', schedule);
    send('ready'); schedule();
  });
})();
</script>`;
