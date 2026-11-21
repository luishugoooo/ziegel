# Workbench & PDF Ergonomics

**Status:** Partial (drag-and-drop PDF import and project-wide search implemented; external PDF open and modifier-click pane routing remaining)

**Goal:** Close the small day-to-day friction gaps across the sidebar, PDF reader, notes, and project search.

## Scope
- **Drag-and-drop PDF import:** Drop one or more `.pdf` files directly onto the Sources sidebar or a specific collection row to copy into `sources/`, assign to that collection, and run lightweight local metadata extraction (PDF metadata dictionary + first-page DOI/arXiv scan) as an immediate bridge until `local-semantic-pdf-engine.md` lands.
- **Open PDF externally:** Add a path-validated `sources.openPdfExternal(sourceId)` IPC handler (`shell.openPath`) and surface *Open externally* in `PdfReader`'s overflow menu and `SourceInspector`.
- **Modifier-click pane routing:** Honor `Cmd/Ctrl+click` on `maple://` page-jump links and `@citekey` references to open the target PDF in a new tab in the **current** pane instead of the sibling pane (per `docs/design-spec.md` §4.6).
- **Project-wide search:** Add fast in-project search across Markdown notes, PDF highlights/annotations, and source metadata inside `Ctrl/Cmd+K` (or a dedicated search mode) with jump-to-match—laying the query UI that `local-semantic-pdf-engine.md` Phase 3 extends with PDF body zones.
