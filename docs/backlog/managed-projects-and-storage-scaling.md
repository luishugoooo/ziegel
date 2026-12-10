# Managed Projects & Storage Scaling

**Status:** Implemented

**Goal:** Keep Ziegel's portable, Git-friendly, DB-less project model fast up to thousands of sources while making casual multi-project workflows (courses, reading lists, papers) as low-friction as Zotero collections.

## Phase 1 — DB-less Storage & Query Optimizations

Eliminate the hot-path recomputation and full-disk re-reads that currently limit smooth performance around ~150–300 indexed PDFs—without changing `.ziegel/project.json` or adding a database.

- **Decouple document saves from `project.json` & snapshots:** In `ProjectManager.writeDocument`, skip rewriting `.ziegel/project.json` on note/Typst autosaves unless `source.notePath` actually changes. Cache `noteSummary` (`title` + `mtimeMs`) per active project so `snapshot()` avoids re-reading every file in `notes/` on each save, and skip refreshing the citation graph in `workbench.svelte.ts` when `sources` did not change.
- **In-memory semantic cache & `O(S * R)` citation graph:** Cache parsed `.ziegel/cache/<sha256>.json` indices in memory inside `SemanticIndexService` (cleared on project switch / invalidated on reindex). Pre-index `sources` into DOI, arXiv, ISBN, and first-author maps inside `buildCitationGraph` instead of rescanning all sources per reference, and cache the computed `ProjectCitationGraph` until sources or indices change.
- **Incremental in-memory fulltext search:** Maintain a lazily-built in-memory inverted index in `SemanticIndexService` over cached PDF zones, highlights, and notes—updated incrementally on note save, highlight edit, and PDF index completion—replacing the full linear regex scan in `searchSemanticProject`.
- **UI list scaling:** Virtualize rows in `LibraryTable.svelte` and cap/filter rendered source items in `CommandPalette.svelte`.

## Phase 2 — Managed Projects & Fast Switching

Remove folder-picker friction for casual projects while keeping every project a standard, self-contained directory on disk.

- **Managed projects root:** Add `projectsDir?: string` to `SettingsStore` (`settings.json`), defaulting to a visible user directory (`<Documents>/Ziegel`) and configurable in `SettingsDialog.svelte`. Managed projects share the exact same on-disk layout as custom-folder projects so they remain inspectable, backup-friendly, and Git-ready.
- **One-step project creation:** Update `projects.create(name, options?)` (`WelcomeScreen.svelte`, *New project* dialog in `App.svelte`, and `ipc-handlers.ts`) so creating a project defaults to a slugified folder inside `projectsDir` with zero folder picker, keeping *Choose custom folder…* as a secondary option for existing repos.
- **Auto-discovery:** Discover valid `.ziegel/project.json` folders inside `projectsDir` alongside `recent-projects.json` so managed projects remain listed even if the recents registry is cleared.
- **First-class switching & tab persistence:** Add project switching directly to `Cmd/Ctrl+Shift+P` (`CommandPalette.svelte`), and persist open tabs, active pane, and split ratio per `projectId` in `localStorage` so switching between papers and courses preserves context instantaneously.

## Phase 3 — Cross-Project Source Reuse

Cover paper reuse across projects (e.g., pulling an annotated seminar paper into a manuscript project) without introducing a shared global library database.

- **Copy source from another project:** Add `projects.listSources(projectId)` and `sources.copyFromProject({ fromProjectId, sourceIds, includeHighlights, includeNote, targetCollectionId })` in `ProjectManager` and `ipc-handlers.ts`.
- **Self-contained copy semantics:** Copy bibliographic metadata, PDF into `sources/`, cached `.ziegel/cache/<sha256>.json` (avoiding re-parsing with Nosco), and optionally highlights + linked note (`notes/<citekey>.md` and referenced `notes/assets/*.png`), applying the destination project's citekey and duplicate-detection logic.
- **UI entry point:** Surface *Copy from another project…* inside `AddSourceDialog.svelte` and the Command Palette.

## Guardrails

- **No format split:** Managed and custom-folder projects remain 100% identical on disk (`.ziegel/project.json`, `sources/`, `notes/`, `typst/`, `references.bib`); moving a managed project into a Git repo requires no migration.
- **Future escape hatch:** If a single project ever needs >5,000–10,000+ sources, introduce SQLite + FTS5 strictly as a rebuildable cache under `.ziegel/cache/`, preserving plain files as the canonical source of truth.
