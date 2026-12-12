---
name: live-browser-ui-testing
description: Visually and interactively test the desktop app's renderer UI in the live browser without launching Electron.
---

# Live Browser UI Testing

Use Ziegel's built-in dev-only UI harness for non-native desktop UI (layout, light/dark themes, responsive viewports, interactions, focus, overlays, Notes, Typst + mock preview, PDF reader, and renderer state). Skip launching Electron unless verifying native Electron, preload, or main-process behavior.

1. **Start the UI harness**:
   - Run `bun run dev:ui` in the background (`IsDaemon: true`, `WaitMsBeforeAsync: 5000`).
   - Serves `apps/desktop/src/renderer` with full HMR on port `4179` (`--strictPort`, override with `PORT=4180 bun run dev:ui` or `bun run dev:ui -- --port 4180`).
   - Automatically injects a typed in-memory `window.ziegel` mock, `window.__ziegelHarness`, and a mock Typst preview bridge at `/__harness/preview.html`.
2. **Pick a seeded scenario** via query string (or switch at runtime with `window.__ziegelHarness.loadScenario(name)`):
   - `?scenario=default` — rich project with Library, Notes with and without live embeds, multi-file Typst, and PDFs.
   - `?scenario=empty` — active project with no sources, collections, notes, or Typst files.
   - `?scenario=typst` — split pane with `typst/main.typ` (`chapter.typ`, `empty.typ`) and live mock Typst preview.
   - `?scenario=notes` — Markdown notes with live highlights and long-form writing.
   - `?scenario=pdf` — PDF reader with rendered 2-page fixture, colored highlights, semantic index, and a note with live embeds.
   - `?scenario=welcome` / `?scenario=setup` — Welcome screen or first-run Nosco setup screen.
   - Optional params: `&theme=light|dark|system`, `&latency=0` (default `20` ms), `&reset=1`.
3. **Inspect & exercise in `preview_*`**:
   - Call `preview_status`, then `preview_open` with `target: { kind: 'environment-port', port: 4179, path: '/?scenario=...' }` if no usable tab exists.
   - Use `preview_snapshot` (`includeImage: true` for visual checks), `preview_act` for real interactions, `preview_resize` and `preview_set_appearance` for narrow/wide viewports and light/dark themes, and `preview_evaluate` for assertions or `window.__ziegelHarness` hooks:
     - Push events: `window.__ziegelHarness.emit.diagnostics(path, [...])`, `.previewStatus(path, 'compiling'|'ready'|'error', msg)`, `.showDocument(path, line, col)`, `.projectUpdated()`, `.noteUpdated(path, content)`, `.toolchainProgress(...)`, `.semanticIndexUpdated(sourceId, index)`.
     - Fault injection & logs: `window.__ziegelHarness.fail('notes.write', 'Disk full', { once: true })`, `window.__ziegelHarness.logs.{savedLog, externalLinks, lspCalls}`.
4. **Iterate via HMR & clean up**:
   - Edit renderer components and verify live HMR updates.
   - Close the tab you opened (`t3_preview_close`) unless the user wants it kept open, and kill the background `bun run dev:ui` server when done.
