import { ZIEGEL_PREVIEW_SOURCE } from '../shared/typst-preview-bridge';

/**
 * Self-contained mock Typst preview document served at `/__harness/preview.html`.
 * Implements the real `ZIEGEL_PREVIEW_SOURCE` postMessage protocol so TypstPreview
 * zoom, page counter, theme tokens, scroll sync, shortcuts, and link clicks work
 * interactively in a normal browser without launching Tinymist.
 */
export function renderMockPreviewHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Ziegel Mock Typst Preview</title>
    <style>
      :root {
        --ziegel-canvas: #ece7df;
        --ziegel-paper: #fefdf9;
        --ziegel-shadow-paper: 0 1px 3px rgba(0, 0, 0, 0.14);
        --ziegel-page-filter: none;
        --ziegel-scrollbar: rgba(40, 30, 22, 0.22);
        --ziegel-pdf-selection: rgba(167, 68, 48, 0.22);
        --ziegel-primary: #a74430;
      }
      * {
        box-sizing: border-box;
      }
      html,
      body {
        margin: 0;
        height: 100%;
        background: var(--ziegel-canvas);
        color: #1f1915;
        font-family: Georgia, "Times New Roman", serif;
      }
      #scroll {
        height: 100%;
        overflow: auto;
        padding: 24px;
        scrollbar-width: thin;
        scrollbar-color: var(--ziegel-scrollbar) transparent;
      }
      #pages {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 16px;
      }
      .page {
        width: 595px;
        height: 760px;
        padding: 48px 52px 24px;
        background: var(--ziegel-paper);
        box-shadow: var(--ziegel-shadow-paper);
        filter: var(--ziegel-page-filter);
        transform-origin: top center;
        display: flex;
        flex-direction: column;
        overflow: hidden;
      }
      .page-wrap {
        display: flex;
        justify-content: center;
      }
      .page h1 {
        margin: 0 0 8px;
        font-size: 21px;
        line-height: 1.25;
      }
      .page h2 {
        margin: 18px 0 8px;
        font-size: 15px;
        line-height: 1.3;
      }
      .page p {
        margin: 0 0 10px;
        font-size: 12.5px;
        line-height: 1.55;
      }
      .page pre {
        margin: 8px 0 12px;
        padding: 10px 12px;
        border-radius: 4px;
        background: rgba(120, 100, 80, 0.08);
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 10.5px;
        line-height: 1.45;
        white-space: pre-wrap;
        word-break: break-word;
        flex: 0 1 auto;
        min-height: 0;
        overflow: auto;
      }
      .page a {
        color: var(--ziegel-primary);
        text-decoration: underline;
      }
      .jump-block {
        cursor: pointer;
        border-radius: 3px;
        transition: background 120ms ease;
      }
      .jump-block:hover {
        background: rgba(167, 68, 48, 0.07);
      }
      .meta {
        font-family: system-ui, sans-serif;
        font-size: 11px;
        color: #6b5e54;
        margin-bottom: 14px;
      }
      .footer {
        margin-top: auto;
        padding-top: 12px;
        border-top: 1px solid rgba(120, 100, 80, 0.14);
        display: flex;
        justify-content: space-between;
        font-family: system-ui, sans-serif;
        font-size: 10px;
        color: #7d7066;
        flex-shrink: 0;
      }
      .sync-pill {
        position: fixed;
        right: 12px;
        bottom: 10px;
        font-family: system-ui, sans-serif;
        font-size: 10px;
        padding: 2px 7px;
        border-radius: 999px;
        background: rgba(0, 0, 0, 0.55);
        color: #fff;
        pointer-events: none;
        opacity: 0.78;
      }
      ::selection {
        background: var(--ziegel-pdf-selection);
      }
    </style>
  </head>
  <body>
    <main id="scroll">
      <div id="pages">
        <div class="page-wrap">
          <article class="page" data-page-number="1">
            <div class="meta" id="doc-path">typst/main.typ</div>
            <h1 id="doc-title">Unified Local-First Academic Workspaces</h1>
            <p class="jump-block" data-line="7">
              Local computers are fast enough that navigating citations, reading
              annotated PDFs, and compiling structured manuscripts should feel
              instantaneous [1].
            </p>
            <h2>Live Source Snapshot</h2>
            <pre id="source-preview"></pre>
            <p>
              Reference specification:
              <a
                id="external-ref-link"
                href="https://typst.app/docs/"
                data-external-link="https://typst.app/docs/"
                >Typst Documentation</a
              >
            </p>
            <div class="footer">
              <span>Mock Typst Preview</span>
              <span>1 / 2</span>
            </div>
          </article>
        </div>
        <div class="page-wrap">
          <article class="page" data-page-number="2">
            <h2>2. Methodology &amp; References</h2>
            <p class="jump-block" data-line="15">
              Click any highlighted paragraph to test preview-to-editor source
              jumping via <code>showDocument</code>.
            </p>
            <p>
              [1] E. Vance, M. Chen, and P. Subramanian. Literate Academic
              Workflows in Unified Local-First Workspaces, 2025.
            </p>
            <p>
              [2] D. E. Knuth. Literate Programming. The Computer Journal,
              27(2):97-111, 1984.
            </p>
            <div class="footer">
              <span>Mock Typst Preview</span>
              <span>2 / 2</span>
            </div>
          </article>
        </div>
      </div>
    </main>
    <div class="sync-pill" id="sync-pill">scroll-sync: on</div>
    <script>
      (() => {
        const SOURCE = ${JSON.stringify(ZIEGEL_PREVIEW_SOURCE)};
        const params = new URLSearchParams(window.location.search);
        const filePath = params.get('path') || 'typst/main.typ';
        const scrollEl = document.getElementById('scroll');
        const syncPill = document.getElementById('sync-pill');
        const sourcePreview = document.getElementById('source-preview');
        const docPathEl = document.getElementById('doc-path');
        const docTitleEl = document.getElementById('doc-title');
        const pageEls = [...document.querySelectorAll('.page')];
        const BASE_WIDTH = 595;
        const BASE_HEIGHT = 760;

        let zoomMode = 'width';
        let requestedZoom = 100;
        let scrollSync = true;
        let lastStateKey = '';

        docPathEl.textContent = filePath;

        function send(type, payload = {}) {
          window.parent.postMessage({ source: SOURCE, type, ...payload }, '*');
        }

        function refreshContent() {
          try {
            const harness = window.parent.__ziegelHarness;
            const text = harness?.getState?.().typst?.[filePath];
            if (typeof text === 'string') {
              const heading = /^=\\s+(.+)$/m.exec(text)?.[1]?.trim();
              if (heading) docTitleEl.textContent = heading;
              sourcePreview.textContent = text.trim() || '(empty Typst document)';
            }
          } catch {
            // Cross-origin fallback: leave static text in place.
          }
        }

        function computeFitPercent() {
          const available = Math.max(240, scrollEl.clientWidth - 48);
          return Math.max(40, Math.min(250, Math.round((available / BASE_WIDTH) * 100)));
        }

        function applyScale() {
          const percent = zoomMode === 'width' ? computeFitPercent() : requestedZoom;
          const scale = percent / 100;
          for (const page of pageEls) {
            page.style.transform = 'scale(' + scale + ')';
            const wrap = page.parentElement;
            if (wrap) {
              wrap.style.width = Math.round(BASE_WIDTH * scale) + 'px';
              wrap.style.height = Math.round(BASE_HEIGHT * scale) + 'px';
            }
          }
          emitState(percent);
        }

        function emitState(zoomPercent) {
          const anchor = scrollEl.getBoundingClientRect().top + scrollEl.clientHeight * 0.35;
          let activeIndex = pageEls.findIndex((page) => page.getBoundingClientRect().bottom > anchor);
          if (activeIndex < 0) activeIndex = pageEls.length - 1;
          const state = {
            pageNumber: activeIndex + 1,
            totalPages: pageEls.length,
            zoomPercent,
            zoomMode,
          };
          const key = JSON.stringify(state);
          if (key !== lastStateKey) {
            lastStateKey = key;
            send('state', state);
          }
        }

        window.addEventListener('message', (event) => {
          if (event.source !== window.parent || event.data?.source !== SOURCE) return;
          const msg = event.data;
          if (msg.type === 'theme' && msg.tokens) {
            const rootStyle = document.documentElement.style;
            const map = {
              canvas: '--ziegel-canvas',
              paper: '--ziegel-paper',
              shadowPaper: '--ziegel-shadow-paper',
              pageFilter: '--ziegel-page-filter',
              scrollbar: '--ziegel-scrollbar',
              pdfSelection: '--ziegel-pdf-selection',
              primary: '--ziegel-primary',
            };
            for (const [k, cssVar] of Object.entries(map)) {
              if (msg.tokens[k]) rootStyle.setProperty(cssVar, msg.tokens[k]);
            }
            if (!msg.tokens.dark || !msg.tokens.dimPagesInDark) {
              rootStyle.setProperty('--ziegel-page-filter', 'none');
            }
            rootStyle.colorScheme = msg.tokens.dark ? 'dark' : 'light';
          } else if (msg.type === 'zoom') {
            zoomMode = msg.mode;
            if (msg.mode === 'percent' && typeof msg.value === 'number' && msg.value > 0) {
              requestedZoom = Math.max(50, Math.min(400, Math.round(msg.value)));
            }
            applyScale();
          } else if (msg.type === 'scroll-sync') {
            scrollSync = Boolean(msg.enabled);
            syncPill.textContent = 'scroll-sync: ' + (scrollSync ? 'on' : 'off');
          } else if (msg.type === 'jump-page') {
            const target = pageEls[(msg.page || 1) - 1];
            target?.scrollIntoView({ block: 'start' });
            applyScale();
          }
        });

        window.addEventListener('keydown', (event) => {
          const key = event.key.toLowerCase();
          const mod = /mac/i.test(navigator.platform) ? event.metaKey : event.ctrlKey;
          if (
            mod &&
            !event.altKey &&
            ((!event.shiftKey && ['s', 'k', 'p', 'b', 'n', 'w', ',', '\\\\'].includes(key)) ||
              (event.shiftKey && key === 'v'))
          ) {
            event.preventDefault();
            send('shortcut', { key, shiftKey: event.shiftKey, altKey: event.altKey });
          }
        });

        document.addEventListener('click', (event) => {
          const link = event.target instanceof Element ? event.target.closest('a[data-external-link]') : null;
          if (link) {
            event.preventDefault();
            const href = link.getAttribute('data-external-link');
            if (href) {
              void window.parent.ziegel?.shell.openExternal(href);
            }
            return;
          }
          const jump = event.target instanceof Element ? event.target.closest('[data-line]') : null;
          if (jump) {
            const line = Number(jump.getAttribute('data-line')) || 1;
            window.parent.__ziegelHarness?.emit.showDocument(filePath, line, 1);
          }
        });

        window.parent.addEventListener('ziegel-harness:typst-saved', (event) => {
          if (!event.detail || event.detail.path === filePath) refreshContent();
        });

        scrollEl.addEventListener('scroll', () => {
          const percent = zoomMode === 'width' ? computeFitPercent() : requestedZoom;
          emitState(percent);
        }, { passive: true });
        window.addEventListener('resize', applyScale);

        refreshContent();
        send('ready');
        send('render-status', { ready: true });
        applyScale();
      })();
    </script>
  </body>
</html>`;
}
