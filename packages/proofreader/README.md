# Ziegel Proofreader

Pure-Rust offline grammar and spellchecking library for English, German, and French.

- Setup language data: `bun setup.ts`
- Test: `cargo test --locked` (or `cargo test --locked --no-default-features` without language data)
- Release archives: `python3 release.py` (produces `proofreader-data.tar.gz`, `proofreader-sources.tar.gz`, and `SHA256SUMS`)

See [notices/README.md](notices/README.md) for dictionary and lexicon provenance and licenses.
