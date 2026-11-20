# Maple

Maple is a desktop research workbench for organizing citation sources, annotating PDFs, writing Markdown notes, and drafting and exporting Typst documents. The Maple Connector browser extension sends sources from Chromium and Firefox to the running desktop app.

## Workspace

| Package | Purpose |
| --- | --- |
| `packages/shared` | Shared data types, metadata parsing, and citation utilities |
| `apps/desktop` | Electron and Svelte desktop app |
| `apps/extension` | Maple Connector for Chromium and Firefox |

## Getting started

Install Bun and Node.js (22.12 or newer in the 22.x line, or 24+) for the build tools. Install the Typst CLI and make sure `typst` is on your `PATH` for preview, PDF export, and tests.

Run these commands from the repository root.

```sh
bun install
bun run dev:desktop    # Launch the desktop app with live reload
bun run dev:extension  # Rebuild the browser extension (Chromium & Firefox) on changes
bun run build          # Build all three packages
bun run typecheck      # Check TypeScript and Svelte across the workspace
bun run test           # Run all workspace tests
bun run check          # Check formatting and lint rules
```

Create or open a project in the desktop app, then select `main.typ` in the Typst sidebar to start writing. Use **Preview** to open the compiled document beside the editor.

## Load the browser extension

Run `bun run build:extension` from the repository root (or `bun run build:extension:chromium` / `bun run build:extension:firefox` for a single browser). Keep Maple running with a project open when capturing sources.

### Chrome / Chromium

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Select **Load unpacked** and choose `apps/extension/dist/chromium`.
3. Use **Reload** on the extension card after rebuilding.

### Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Select **Load Temporary Add-on…** and choose `apps/extension/dist/firefox/manifest.json`.
3. Use **Reload** on the extension card after rebuilding.
