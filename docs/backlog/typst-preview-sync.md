# Typst Source ↔ Preview Sync

**Status:** Planned

**Goal:** Keep the Typst editor and live SVG preview tightly coupled so navigating long manuscripts feels instantaneous.

## Scope
- **Preview → source jump:** Clicking text in `TypstPreview` moves the caret in `TypstEditor` to the corresponding `.typ` file, line, and column.
- **Source → preview highlight:** Moving the caret in `TypstEditor` scrolls the preview if needed and flashes the matching region with a subtle maple outline fading over 900 ms (per `docs/design-spec.md` §4.7).
- **Sync scroll toggle:** Wire the `link-2` toolbar toggle in `TypstPreview` to synchronize vertical scroll positions proportionally/by anchor when enabled.

## Technical Notes
- Plain `typst compile --format svg` does not emit source-location spans; evaluate either `tinymist` / `typst-preview` incremental span server or a lightweight Typst compiler wrapper exposing source-to-frame jump positions.
- Preserve the existing last-good-build retention and non-blocking diagnostics workflow when compilation fails.
