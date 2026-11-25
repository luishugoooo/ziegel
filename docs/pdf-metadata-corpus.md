# PDF metadata corpus

The [public corpus extension](../apps/desktop/test/fixtures/pdf-metadata-corpus.json) adds 12 cases to the existing metadata evaluation corpus. It includes historic ACL scans, a workshop paper with a compound surname, agency reports with dates and titles embedded in cover text, withdrawal notices linking to a different edition, and RFCs in modern and legacy layouts. Each entry points to the PDF and the publication record used for its expected fields. The SHA-256 pins the specific edition and layout.

Run from the Ziegel repository root with a Nosco binary and its models installed.

```sh
bun run build:shared
NOSCO_BIN=/path/to/nosco NOSCO_MODELS=/path/to/models \
  bun apps/desktop/scripts/evaluate-pdf-metadata.mjs /tmp/ziegel-pdf-corpus
```

The evaluator downloads missing PDFs and prints JSON with the extracted fields and per-field matches. It uses the same local extraction path as desktop PDF import. Set `ZIEGEL_CORPUS_PDFJS_ONLY=1` to exercise the PDF.js path on its own or `ZIEGEL_CORPUS_ONLINE=1` to score provider consolidation too. Provider responses can change between runs.

Pass a second argument to use an existing corpus manifest with the same entry format. The scores flag imperfect cases for comparison, including the historical papers where a title, venue, or date can be absent or damaged in the PDF text layer.
