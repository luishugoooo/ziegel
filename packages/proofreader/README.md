# Ziegel proofreader

A local, pure-Rust library for checking academic prose in English (US & British), German, and French. Select a language explicitly. Keep one loaded `Proofreader` per language (safe to share across threads: `Send + Sync`) and one `Session` per open document. Zero C dependencies and no desktop or network dependency at runtime.

## Try it

Run from `packages/proofreader` with stable Rust and Bun for the one-time language data setup:

```sh
bun setup.ts
cargo test --locked
printf 'She go to school. I could of helped.' | cargo run --locked --profile test --example proofread -- en
printf 'Ich ist hier. Das ist ein Beispil.' | cargo run --locked --profile test --example proofread -- de
printf 'Les enfants mange des pommes.' | cargo run --locked --profile test --example proofread -- fr
```

Setup downloads pinned Hunspell dictionaries and open morphological datasets, verifies SHA-256 digests, caches archives under `target/downloads`, compiles compact binary `ZLEX` morphological lexicons (`en`, `de`, `fr`), and regenerates `data/`. Keep personal vocabulary elsewhere. See the language data credits in `notices/README.md` for provenance and license texts. Use only a trusted data directory. Setup is separate from Cargo so library builds never download language assets. After setup and dependency retrieval, tests also run with `cargo test --locked --offline`.

## Preparing language data for release

After setup and a Cargo dependency fetch, run `python3 release.py` from this package on a build host with Python 3.12+, Bun, unzip, GNU tar and Rust. The script runs offline. It exports only the pinned inputs, rebuilds in a temporary directory, and loads the extracted runtime with the release example to verify first-choice fixes for all four locales. It leaves local `data/` intact. The output directory is `target/packages/<digest>/` unless you supply `--out PATH`.

- `proofreader-data.tar.gz` contains the dictionaries, affix rules, compiled lexicons, license texts and a pointer to the matching sources. Extract it and pass its `data/` directory to `Proofreader::load`.
- `proofreader-sources.tar.gz` includes the upstream archives, notices and pinned generation script. To repeat the rebuild, extract it, enter `sources/` and run `bun setup.ts --offline`. The inputs are verified before use.
- `SHA256SUMS` covers both archives. Run `sha256sum --check SHA256SUMS` in the output directory. Distribute the matching source archive alongside each runtime release and keep the notices accessible.

These artifacts contain language data. The Rust library is built separately by the host. No benchmark corpora, personal vocabulary, user documents or desktop application are included. Run `python3 -m unittest test_release` for small packaging tests, including a failed installation with damaged inputs.

## API

```rust
use ziegel_proofreader::{Error, Options, Proofreader, utf16_to_bytes};

fn main() -> Result<(), Error> {
    let reader = Proofreader::load("data", "en-GB".parse()?)?;
    let mut session = reader.session();
    let mut options = Options::default();
    options.vocabulary.insert("Ziegel");
    let mut doc = String::from("🧱 She go to school.");
    let prose = utf16_to_bytes(&doc, &[3..20])?;
    let issues = session.check_spans(&doc, &prose, &options)?;
    assert_eq!(issues[0].original, "go");
    assert_eq!(issues[0].utf16, 7..9);
    assert!(issues[0].apply(&mut doc, 0));
    assert!(session.check(&doc, &options).is_empty());
    Ok(())
}
```

- `check` accepts plain text. For Markdown or Typst, pass the **original** document and the sorted, disjoint prose ranges from the host parser to `check_spans`. Empty ranges are allowed. An empty list checks nothing. Rules never cross an excluded region.
- Input ranges and `Options.cursor` use UTF-8 bytes. Diagnostics include absolute half-open ranges in both UTF-8 bytes and UTF-16 code units, the exact source slice, language, category, rule ID, message and ranked suggestions. An empty suggestion means deletion. An empty suggestions list means no automatic fix.
- `Diagnostic::apply` rejects a stale text slice or an invalid suggestion index. Recheck after a change. For multiple accepted edits on the same revision, apply them in reverse document order.
- A session retains the last document's distinct prose passages and raw findings in memory. Cold multi-paragraph scans analyze uncached passages in parallel, while edits recheck only changed passages, remap offsets, and reapply vocabulary, cursor, category, rule, and suggestion filters on each request. Each session also retains up to 256 case-sensitive word suggestion lists so editing one word avoids recalculating other expensive suggestions. Context checks run again when a paragraph changes. Call `Session::clear` or drop the session to discard both caches. Use `Proofreader::check` for one-shot checks.
- Add author names and personal terms to `Options.vocabulary`. Matching normalizes Unicode, apostrophes and case. Set `style` to opt in to style advice. Use `disabled_kinds`, `disabled_rules` and `max_suggestions` to customize output.

## Architecture & language coverage

Everything except Hunspell dictionary lookup (`spellbook`) is built in-house in pure Rust (`#![forbid(unsafe_code)]`):

- **Universal morphology (`morph`) & binary lexicons (`lexicon`)**: 64-bit morphological feature bitfields (`MorphTag`) with fast sorted-table lookup and a CSR reverse inflection synthesizer (`ZLEX` v1), plus German compound-noun suffix fallback.
- **Document & linter pipeline (`doc`, `disambig`, `expr`)**: Unicode-aware tokenizer (handling English contractions, French elisions, and German compounds), abbreviation-aware sentence segmenter, Brill-style contextual POS disambiguator, and modular language `Linter` rules.
- **Spelling (`spellbook` + reranker)**: Hunspell dictionaries for all languages with Damerau–Levenshtein, diacritic-aware, and lexicon-frequency suggestion reranking.

| Tags                   | Grammar & mechanics (in-house)                                                                                                                                                                                                                                                                                                                         | Spelling (`spellbook` + reranker)                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| `en`, `en-US`, `en-GB` | Subject–verb agreement (with PP skipping & existential `there`), verb/participle/gerund forms, phonetic `a`/`an`, confusables, prepositions, spacing, capitalization, opt-in style                                                                                                                                                                     | SCOWL US and British Hunspell dictionaries        |
| `de`, `de-DE`          | Subject–verb agreement in main and subordinate clauses, noun and adjective endings, article and pronoun case, clause commas, perfect & passive participles, `das`/`dass`, `seit`/`seid`, `als`/`wie`, prepositions, noun capitalization, spacing, opt-in style                                                                                         | igerman98 Hunspell dictionary                     |
| `fr`, `fr-FR`          | Subject–verb agreement (pronouns, clitics, NPs + PP skipping), determiner/noun/adjective gender & number, subjunctive mood, infinitive vs. participle, `être`/`avoir` (+ preceding `que` COD) participle agreement, homophones (`a`/`à`, `ou`/`où`, `on`/`ont`, `son`/`sont`, `et`/`est`, `c'est`/`s'est`), prepositions, French spacing, opt-in style | Grammalecte Hunspell dictionary (`dictionary-fr`) |

The core handles repetition, reference exclusions, Unicode NFC grapheme mapping, overlapping findings, parallel passage execution, and filtering. Loading and checking are synchronous, so run them off the UI thread.

## Extending and verifying

Implement `LanguagePack` (which requires `Send + Sync`) and pass it to `Proofreader::new`. Emit nonempty byte ranges into the supplied NFC passage. Keep analysis deterministic because sessions reuse findings. The core discards invalid ranges and prioritizes repetition, grammar, casing and punctuation, spelling, then style. Earlier findings win ties. To use the core alone, disable the default `bundled` feature. No language data is needed for the core tests.

```sh
cargo test --locked --no-default-features
cargo fmt --check
cargo check --locked --all-targets
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```

## Benchmarks

See [benchmark/results.md](benchmark/results.md) and [benchmark/README.md](benchmark/README.md) for a comparison against Legacy Ziegel (`nlprule` + `grammaria`), Harper, and Electron's OS-level spellchecker.

The [academic spelling evaluation](benchmark/academic.md) compares published prose and controlled typos in scientific writing. Spelling checks use measurement context, author citations, foreign scripts, scientific vocabulary and evidence for both parts of German compounds. A name followed by a citation year or a plausible technical compound can hide a genuine error. For markup or long passages in other languages, supply explicit prose ranges.

The [German learner evaluation](benchmark/german-recall.md) measures exact corrections in multi-error sentences, alerts after applying the reference edits, and changes relative to the preceding Rust checker and Electron.

The [multilingual challenge](benchmark/challenge.md) measures alert rates in news and encyclopedia prose, exact matches to human edits, and sensitivity to controlled typos. Unknown capitalized words receive extra scrutiny before a spelling alert is emitted. The checker uses nearby words, lexical evidence and the shape of the proposed repair. It can miss unusual names and multi-edit typos. German common nouns receive separate treatment because ordinary nouns are capitalized.
