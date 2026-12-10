# Bundled Tinymist: LSP, Compilation & Live Preview Sync

**Status:** Implemented

**Goal:** Replace the external `typst` CLI + static SVG preview pipeline with a single bundled `tinymist` binary powering editor IntelliSense, PDF export, selectable text, and bidirectional source ↔ preview sync with zero user setup and native Ziegel styling.

## Architecture

- **Bundle-only `tinymist` binary (Apache-2.0):**
  - Ship a pinned platform `tinymist` binary in Electron `extraResources` (outside `asar`) for each target architecture (`darwin/arm64`, `darwin/x64`, `linux/x64`, `linux/arm64`, `win32/x64`, `win32/arm64`), accompanied by Apache-2.0 `LICENSE` and `NOTICE` files.
  - Because `tinymist` statically embeds the Typst compiler, PDF exporter, default font assets, LSP server, formatter, and preview server, no standalone `typst` binary is needed.
  - **Bundle only:** Always execute the bundled `tinymist` binary—remove `PATH` probing, custom binary path settings, and the one-click Typst downloader so the LSP, compiler, and injected preview selectors stay strictly version-locked. (In local dev, pull the pinned binary via a dev setup script.)
  - Reserve `ToolchainManager`'s one-click installer exclusively for `nosco` + GROBID models (which have a real PDF fallback).

- **Per-project `tinymist lsp` + PDF export:**
  - Spawn and supervise one `tinymist lsp` child process per active project (rooted at the project directory; respawn cleanly on project switch or crash) bridged over stdio ↔ Electron IPC.
  - Sync open/dirty `.typ` buffers (`didOpen`/`didChange`/`didSave`) and wire CodeMirror 6 in `TypstEditor.svelte` for completions (coexisting cleanly with Ziegel's `@` citation/quote picker), hover docs, signature help, go-to-definition, live diagnostics, and formatting.
  - Run final PDF export via the bundled `tinymist` (`tinymist compile --format pdf` or LSP export) so exported PDFs always match the editor/preview compiler version.

- **Electron-proxied live preview (`TypstPreview.svelte`):**
  - Start preview tasks via `tinymist.doStartPreview` with `--task-id=<file>` (isolating multiple open `.typ` tabs), `--data-plane-host=127.0.0.1:0`, and `--invert-colors=never`. Call `tinymist.doKillPreview` when closing tabs or switching projects.
  - Serve the preview through a lightweight Electron main-process HTTP + WebSocket proxy on `127.0.0.1:0` gated by a per-launch random path token:
    - Fetches Tinymist's bundled preview HTML, hides Tinymist's built-in floating toolbar, and injects Ziegel's theme stylesheet (`--ziegel-canvas`, `--ziegel-paper`, `--ziegel-shadow-paper`, `--ziegel-page-filter`, `--ziegel-scrollbar`, `--ziegel-pdf-selection`) so dark mode uses Ziegel's warm dimming instead of harsh color inversion.
    - Injects a thin `postMessage` bridge script (~60–80 LOC) to push theme/dimming/zoom/scroll updates into the iframe, report `pageNumber` / `totalPages` / zoom back to Ziegel's own toolbar in `TypstPreview.svelte`, and forward Ziegel global shortcuts (`Mod+S`, `Mod+Shift+P`, `Mod+Shift+V`, etc.) out of the iframe while leaving native `Mod+C` / `Mod+A` text selection and copy intact.
    - Proxies WebSocket upgrades to Tinymist with the expected loopback `Origin` header, while keeping preview content isolated inside a sandboxed `<iframe>` with no access to `window.ziegel`.

## Sync Scope
- **Preview → source jump:** Clicking text in `TypstPreview` receives Tinymist's `window/showDocument` LSP request and moves the caret in `TypstEditor` to the corresponding `.typ` file, line, and column.
- **Source → preview highlight:** Moving the caret in `TypstEditor` sends `tinymist.scrollPreview` / cursor updates so the preview scrolls if needed and flashes the matching region with a subtle ziegel outline fading over 900 ms (per `docs/design-spec.md` §4.7).
- **Sync scroll toggle:** Wire the `link-2` toolbar toggle in `TypstPreview` to enable/disable synchronized scrolling.
- **Text selection:** Preserve native text selection and copy in the preview using Tinymist's overlaid HTML text layer styled with `--ziegel-pdf-selection`.
- **Resilient error handling:** Retain the last valid preview and surface live LSP diagnostics non-blockingly when the active buffer has syntax/compile errors.

## Explicit Cleanup
Removing legacy Typst code paths is explicitly part of this work (do not keep parallel fallbacks around):
- Remove SVG preview compilation (`--format svg`, `page-{p}.svg` temp-dir reading, Blob URL `<img>` rendering, and last-SVG-build caching) from `TypstService` and `TypstPreview.svelte`.
- Remove Typst CLI `PATH` probing, `shell-env` Typst retry logic, custom Typst binary overrides, and missing-Typst / inline "Install Typst" UI states from `TypstService`, `TypstPreview.svelte`, Settings, and IPC.
- Remove Typst manifest entries, download/extraction helpers, and tests from `ToolchainManager` (`apps/desktop/src/main/toolchain-manager.ts`) so `ToolchainManager` handles only `nosco` + GROBID models.
- Simplify or remove hand-rolled Typst diagnostic/syntax workarounds in `typst-language.ts` that are superseded by `tinymist lsp` (keeping Ziegel's custom `@` citation and quote-note authoring UX).

