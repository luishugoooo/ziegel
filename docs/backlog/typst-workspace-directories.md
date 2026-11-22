# Typst Workspace Directories & Assets

**Status:** Implemented

**Goal:** Support nested folders and arbitrary project assets (`.png`, `.svg`, `.pdf`, `.csl`, data files, etc.) under `typst/**` with full tree management in the sidebar, while staying compatible with `realtime-sync-server.md` and `typst-preview-sync.md`.

## Scope

- **Path validation & filesystem ops (`project-files.ts`, `project-manager.ts`):**
  - Generalize `projectPath` to accept directory paths and arbitrary non-`.typ` assets under `typst/**` (preserving symlink and traversal guards).
  - Return folders (including empty ones) and assets alongside `.typ` files in `ProjectSnapshot`.
  - Add folder creation, binary-safe file/folder rename and move (with self/descendant-cycle guards), recursive folder deletion, and external asset import (`copyFile` into target folder).
- **IPC & preload (`ipc.ts`, `ipc-handlers.ts`, `preload/index.ts`):**
  - Expose Typst folder CRUD, binary-safe move/delete, OS file picker import, and asset read/reveal actions.
- **Sidebar tree & drag-and-drop (`Sidebar.svelte`, `App.svelte`):**
  - Replace the flat Typst list with a collapsible folder/file tree (`typst/main.typ` pinned first in `font-medium`; `.typ` vs. asset icons per `docs/design-spec.md` §4.4).
  - Add section `+` menu (*New Typst file…*, *New folder…*, *Import files…*) and folder/file context menus (*New file here…*, *New subfolder…*, *Import files…*, *Rename…*, *Delete…*).
  - Support internal drag-and-drop to move files/folders and external OS drops onto Typst folders (stopping propagation so dropped `.pdf` figures do not trigger the window-level Source PDF importer).
- **Tabs & workbench (`workbench.svelte.ts`, `TabBar.svelte`):**
  - Remap open `typst:` / `typst-preview:` tabs, unsaved buffers, and build state on file/folder rename or move instead of closing them; guard/warn on dirty tabs before folder deletion.
  - Disambiguate duplicate tab filenames across folders (e.g., `chapters/intro.typ` vs. `appendix/intro.typ`) and define non-`.typ` asset click behavior (inline image preview or OS open/reveal).

## Notes

- **Phase 0 synergy:** Completes the `typst/**` generalization prerequisite in `docs/backlog/realtime-sync-server.md` Phase 0.
- **Deferred to other backlog items:** Multi-file live dependency recompilation is handled natively by `tinymist` (`docs/backlog/typst-preview-sync.md`); continuous external FS watching (`chokidar`) lands with `docs/backlog/realtime-sync-server.md` Phase 1.
