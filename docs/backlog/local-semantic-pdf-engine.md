# Local Semantic PDF Engine (`grobid-rust`)

**Status:** Implemented (Phases 1–3 via `nosco` CLI; installer bundling & asset license audit pending)

**Goal:** Turn every PDF dropped into Ziegel from a flat page image into a structured, coordinate-mapped research object—locally, offline, in milliseconds, with zero cloud dependency.

By bundling a pure-Rust GROBID sidecar (`grobid-cli` + compacted `.gcrf`/`.glex` assets; ~25–50 ms cold start, ~50–100 MB RSS, ~10 MB compressed installer footprint) alongside Ziegel's existing `pdfjs-dist` renderer and metadata resolvers, Ziegel can own the entire document lifecycle from ingestion to citation authoring.

## Architecture

- **Sidecar binary:** Invoked on demand from the Electron main process (matching the existing `typst` CLI pattern)—zero idle daemon RAM, crash-isolated, cross-platform.
- **Cached document index:** Background full-document parses cache structured JSON (sections, paragraphs, parsed references, inline callouts, figure/table bounding boxes) under `.ziegel/cache/` keyed by PDF content hash.
- **Layered extraction pipeline:**
  1. **Local parse (`grobid-rust` header + `pdfjs` XMP/links):** Extract structured title, split authors, year, abstract, DOI/arXiv/ISBN, and venue hints in ~50–150 ms.
  2. **Online consolidation (`@ziegel/shared`):** Resolve DOI/arXiv/ISBN via Crossref, arXiv, DataCite, or Open Library; when no identifier is present, query Crossref/OpenAlex with the extracted title + first author behind a strict title/author similarity gate to fill canonical volume, issue, pages, publisher, and published-version upgrades.
  3. **Safety nets:** Fall back to `pdfjs-dist` identifier/text heuristics on malformed legacy PDFs, and reserve an optional vision-LLM / OCR hook strictly for scanned image-only PDFs.

## Phased Superpowers

### Phase 1 — Effortless Ingestion & Canonical Citations
- **Zero-touch PDF import:** Dragging and dropping any born-digital PDF onto the Sources sidebar, a collection, or the import dialog produces publication-grade metadata, citekey, and abstract offline, then silently upgrades to canonical bibliographic fields when online.
- **Paste any citation string:** Expose the standalone `citation` model inside *Add by identifier…* so pasting an unformatted reference from a syllabus, footnote, or webpage parses directly into a `SourceItem` + BibTeX entry.
- **Preprint & duplicate detection:** Detect when an imported PDF duplicates an existing source or represents the published version of an arXiv preprint already in the project.

### Phase 2 — Semantic PDF Reader
- **Live inline citation cards:** Hover or click `[12]` / `(Smith, 2021)` in the PDF to inspect the parsed reference inline—with one-click **Open PDF** (if already in the project) or **Add to project** (auto-resolving metadata + OA PDF).
- **Figure & table peek:** Hover `"Fig. 3"` or `"Table 2"` mentions anywhere in the text to preview the cropped target region in a popover without losing reading position.
- **Guaranteed PDF Outline:** Populate the PDF side panel's Outline tab from `fulltext` section headings and page coordinates whenever a PDF ships without bookmarks.
- **Clean highlights & quotes:** Reconcile `pdfjs` selections against de-hyphenated, column-ordered body text so synced Markdown highlight blocks and Typst `#quote[...]` insertions never carry broken hyphens, split columns, or running headers.

### Phase 3 — Local Citation Graph, Authoring & Deep Search
- **One-click reference snowballing:** Browse a paper's parsed bibliography, see which references are already in the project, and import missing papers into collections in one click.
- **In-project "Cited by" with context:** Automatically link every paper in a project to every other paper that cites it—jumping directly to the exact paragraph and callout where it is discussed.
- **Primary-source nudges:** Detect inline citations inside a highlighted passage so Ziegel can surface or import the primary source before you secondary-cite in Typst.
- **Direct figure/table capture:** Clip a detected figure with its parsed caption into a linked note, or copy a parsed table region straight into Markdown or Typst `#table(...)`.
- **Section-aware notes & quotes:** Tag highlights with their enclosing section (`Methods`, `Results`, `Limitations`) to filter inside the `Ctrl+Shift+Q` Quote Inserter or group synced notes.
- **Zone-aware `Ctrl+K` fulltext search:** Extend project-wide search (notes, highlights, sources) by indexing PDF **Abstract**, **Body**, **Captions**, and **References** separately so queries return high-signal body passages with section + page-jump links instead of bibliography noise.
- **Structured context for optional AI:** If Ziegel later adds opt-in cross-paper synthesis, pass clean section slices (`Methods`, `Results`) instead of raw PDF dumps.

## Prerequisites & Guardrails
- **Upstream readiness:** Complete and benchmark `grobid-rust` end-to-end (`grobid-pdf` + `grobid-features` + `grobid-engine`) against GROBID's gold corpora and real-world scholarly PDFs.
- **Header-first bundle option:** Support shipping the slim header model subset first, then enabling the full cascade once fulltext/reference UI ships.
- **Asset license audit:** Verify redistribution notices for every lexicon file packed into `.glex` alongside Apache-2.0 `.gcrf` models before shipping packaged installers.
- **Quiet UI discipline:** Every overlay, hover card, and sidebar cue follows `docs/design-spec.md`—progressive disclosure on hover/click, zero passive chrome clutter.
