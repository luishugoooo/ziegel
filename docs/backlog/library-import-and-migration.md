# Library Import & Migration

**Status:** Implemented

**Goal:** Make migrating existing libraries from Zotero, JabRef, or reference exports into a Ziegel project painless and lossless.

## Scope
- **Import formats:** Parsers in `@ziegel/shared` for BibTeX (`.bib`), RIS (`.ris`), and CSL-JSON (`.json`), with combined file-picker and pasted-text import inside *Add source* (`AddSourceDialog.svelte`).
- **1-click local Zotero import:** Cross-platform profile discovery (`profiles.ini` / `prefs.js` / `~/Zotero`), safe read-only SQLite snapshots via built-in `node:sqlite`, and direct import of PDF/EPUB/HTML webpage snapshots, PDF highlights + freehand ink + EPUB/snapshot highlights, child & standalone notes (HTML → Markdown), Better BibTeX citekeys, ZotFile/ZotMoov linked files, manual vs automatic tags, and nested collections.
- **Import modes:** `per-library`, `per-collection` (`top-level` or `every`), `monoproject`, and `current-project`, accessible from Welcome, Titlebar, Sidebar, Command Palette, and *Add source*.
- **Deduplication & conflict handling:** O(1) bulk deduplication across DOI, arXiv ID, PMID, PMCID, ISBN, SHA-256 attachment hashes, and fuzzy metadata with `skip`, `merge`, or `keep-both` policies that preserve existing highlights and user-edited linked notes.
