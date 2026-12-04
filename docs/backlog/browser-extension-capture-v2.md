# Browser Extension Capture v2

**Status:** Snapshot capture and desktop deep links are implemented. Multi-item capture and store packaging remain open.

**Goal:** Bring Ziegel Connector (Chromium & Firefox) up to full parity with `docs/design-spec.md` §4.8 for multi-result academic pages, non-PDF webpages, and deep-linking back into the desktop app.

## Remaining work
- **Multi-item capture:** Detect multiple citations on search/listing pages (Google Scholar, PubMed search, arXiv listings, journal TOCs) and switch the popup into a compact scrollable checklist (`N items · Select all` + `Save K items`).
- **Extension release packaging:** Add build scripts for store-ready Chromium `.zip` and signed/unsigned Firefox `.xpi` bundles.

## Implemented

- **Webpage snapshots:** Save an HTML snapshot from the popup when a page has no PDF. If a PDF fails to attach, the popup can save the snapshot to the same source.
- **Desktop deep links:** The popup's “Open in Ziegel” link opens the captured source in its project.
