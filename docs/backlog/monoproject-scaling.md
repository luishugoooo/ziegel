# Monoproject Scaling (3,000–10,000+ Sources)

**Status:** Planned

**Goal:** Keep single large "monoproject" libraries (thousands of sources, highlights, notes, and multiple papers under `typst/**`) feeling instant on cold open, edits, and full-text search—building on `managed-projects-and-storage-scaling.md` while keeping plain files as the canonical source of truth.

## Scope

- **Incremental IPC deltas & dirty-source tracking:** Replace whole-project `structuredClone(project.data)` snapshots and full-library `isDeepStrictEqual` scans in `ProjectManager.save()` / `snapshot()` with explicit dirty `sourceIds` tracking and incremental renderer update events (`sourceUpserted`, `sourceRemoved`, `metaUpdated`, `typstUpdated`), keeping highlight and metadata edits `O(1)` as library size grows.
- **Selective, debounced `references.bib` regeneration:** Skip rewriting `references.bib` when only non-BibTeX fields change (highlights, `collectionIds`, `tags`, `notePath`), and debounce regeneration during bulk imports to avoid unnecessary disk I/O and Tinymist re-parses.
- **Rebuildable SQLite + FTS5 local cache:** Add a gitignored SQLite + FTS5 cache under `.ziegel/cache/` synced incrementally by file mtime/hash against `.ziegel/sources/<id>.json`, `notes/*.md`, and `.ziegel/cache/<sha256>.json`, eliminating multi-thousand-file cold-open latency (especially on Windows NTFS) and keeping full-text search instant past 5,000–10,000+ sources.

## Guardrails

- **Plain files remain canonical:** `.ziegel/project.json`, `.ziegel/sources/<id>.json`, `sources/`, `notes/`, and `typst/` stay the sole source of truth; deleting `.ziegel/cache/` must always cleanly rebuild with zero data loss.
- **Split and monoproject parity:** Monoprojects stay fast for users who prefer one master library, while *Copy source from another project* remains the clean path for spinning off focused per-paper or collaborative projects.
