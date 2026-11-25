# Library Import & Migration

**Status:** Planned

**Goal:** Make migrating existing libraries from Zotero, JabRef, or reference exports into a Ziegel project painless and lossless.

## Scope
- **Import formats:** Add parsers in `@ziegel/shared` for RIS (`.ris`) and CSL-JSON (`.json`) alongside the existing BibTeX (`.bib`) parser, with file-picker import inside *Add source*.
- **Zotero migration wizard:** Import an exported Zotero BibTeX/Better BibTeX/CSL-JSON bundle including relative `file = {...}` PDF attachments (copying PDFs into `sources/`), tags, and collection hierarchy.
- **Deduplication & conflict handling:** Detect matching DOI, arXiv ID, or citekey collisions during bulk import and let the user skip, merge metadata, or keep both without clobbering existing highlights or linked notes.
