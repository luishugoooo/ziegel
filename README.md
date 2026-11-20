# Maple

Maple is a desktop research workbench for organizing citation sources, annotating PDFs, writing Markdown notes, and drafting and exporting Typst documents. The Maple Connector browser extension sends sources from Chromium to the running desktop app.

## Workspace

| Package | Purpose |
| --- | --- |
| `packages/shared` | Shared data types, metadata parsing, and citation utilities |
| `apps/desktop` | Electron and Svelte desktop app |
| `apps/extension` | Maple Connector for Chromium |

## Getting started

Install Bun and Node.js (22.12 or newer in the 22.x line, or 24+) for the build tools. Install the Typst CLI and make sure `typst` is on your `PATH` for preview, PDF export, and tests.

Run these commands from the repository root.

```sh
bun install
bun run dev:desktop    # Launch the desktop app with live reload
bun run dev:extension  # Rebuild the browser extension on changes
bun run build          # Build all three packages
bun run typecheck      # Check TypeScript and Svelte across the workspace
bun run test           # Run all workspace tests
bun run check          # Check formatting and lint rules
```

Create or open a project in the desktop app, then select `main.typ` in the Typst sidebar to start writing. Use **Preview** to open the compiled document beside the editor.

## Load the browser extension

1. Run `bun run build:extension` from the repository root.
2. In Chrome or Chromium, open `chrome://extensions` and turn on **Developer mode**.
3. Select **Load unpacked** and choose `apps/extension/dist`.
4. Keep Maple running with a project open when capturing sources. Use **Reload** on the extension card after rebuilding.
