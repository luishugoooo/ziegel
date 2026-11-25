# Browser Extension Capture v2

**Status:** Planned

**Goal:** Bring Ziegel Connector (Chromium & Firefox) up to full parity with `docs/design-spec.md` §4.8 for multi-result academic pages, non-PDF webpages, and deep-linking back into the desktop app.

## Scope
- **Multi-item capture:** Detect multiple citations on search/listing pages (Google Scholar, PubMed search, arXiv listings, journal TOCs) and switch the popup into a compact scrollable checklist (`N items · Select all` + `Save K items`).
- **Webpage snapshot archiving:** When no PDF URL is present on a webpage, offer a *Save snapshot* option (single-file HTML or Reader-mode Markdown saved alongside the source in the project folder).
- **`ziegel://` deep-link handler:** Register the `ziegel://` custom URL protocol in Electron main (`app.setAsDefaultProtocolClient('ziegel')`, `open-url` on macOS, `second-instance` argv on Linux/Windows) so the extension's *Saved · Open in Ziegel* link focuses the desktop window and opens the captured source or highlight.
- **Extension release packaging:** Add build scripts for store-ready Chromium `.zip` and signed/unsigned Firefox `.xpi` bundles.
