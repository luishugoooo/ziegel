import { typstPreviewBridgeHtml } from '../shared/typst-preview-bridge';

/**
 * Self-contained mock Typst preview document served at `/__harness/preview.html`.
 * Supplies a deterministic document and renderer for the shared preview bridge.
 */
export function renderMockPreviewHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Ziegel Mock Typst Preview</title>
    ${typstPreviewBridgeHtml}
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
      #typst-container-main {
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
      ::selection {
        background: var(--ziegel-pdf-selection);
      }
    </style>
  </head>
  <body>
    <main id="typst-container-main">
      <div id="typst-container">
        <div id="typst-app">
          <div id="pages" class="typst-doc" data-render-mode="canvas">
            <div class="page-wrap">
              <article class="page typst-page" data-page-number="0">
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
              <article class="page typst-page" data-page-number="1">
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
        </div>
      </div>
    </main>
    <script>
      (() => {
        const filePath = new URLSearchParams(location.search).get('path') || 'typst/main.typ';
        const scroll = document.getElementById('typst-container-main');
        const container = document.getElementById('typst-container');
        const pages = [...document.querySelectorAll('.typst-page')];
        const width = 595, height = 760;
        document.getElementById('doc-path').textContent = filePath;

        // Implement the Tinymist renderer hooks consumed by the shared script.
        // The script handles protocol, zoom, links, keyboard and source mapping.
        const renderer = {
          currentScaleRatio: 1,
          retrieveDOMState: () => ({ width: scroll.clientWidth }),
          cachedDOMState: { width: 0 },
          r: {
            rescale() {
              const scale = renderer.currentScaleRatio * renderer.cachedDOMState.width / width;
              for (const page of pages) {
                page.style.transform = 'scale(' + scale + ')';
                page.parentElement.style.width = width * scale + 'px';
                page.parentElement.style.height = height * scale + 'px';
              }
            },
          },
        };
        container.documents = [{
          impl: renderer,
          kModule: { retrievePagesInfo: () => pages.map(() => ({ width: width * 3 / 4 })) },
          addViewportChange() {
            renderer.cachedDOMState = renderer.retrieveDOMState();
            renderer.r.rescale();
          },
        }];
        for (const block of document.querySelectorAll('.jump-block')) {
          block.sourceMappingHandler = () =>
            parent.__ziegelHarness?.emit.showDocument(filePath, Number(block.dataset.line) || 1, 1);
        }

        async function refreshContent() {
          try {
            const text = await parent.ziegel.typst.read(filePath);
            const heading = /^=\\s+(.+)$/m.exec(text)?.[1]?.trim();
            document.getElementById('doc-title').textContent = heading || filePath;
            document.getElementById('source-preview').textContent = text.trim() || '(empty Typst document)';
          } catch {
            // The seeded sample remains available for a standalone iframe.
          }
        }
        const onSaved = (event) => {
          if (event.detail.path === filePath) void refreshContent();
        };
        if (parent.location.origin === location.origin) {
          parent.addEventListener('ziegel-harness:typst-saved', onSaved);
          addEventListener('pagehide', () =>
            parent.removeEventListener('ziegel-harness:typst-saved', onSaved), { once: true });
        }
        void refreshContent();
      })();
    </script>
  </body>
</html>`;
}
