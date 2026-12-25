# Proofreader benchmark

Compares the in-house pure-Rust `ziegel-proofreader` against:

- **Ziegel (legacy)**: recorded measurements of the earlier `nlprule` + `grammaria` + `spellbook` prototype (retained in [results.md](results.md); optional local `baselines/*.json` files can be generated with `--save-legacy`).
- **Harper (`harper-core` 3.2.0)**: curated American English `LintGroup` with `FstDictionary::curated()`, tested on `en-US` only because Harper is English-only.
- **Electron (45.8.2)**: Ziegel's installed desktop Electron runtime executing `analyzeProse` (`mode: 'markdown'`) with Electron's `.bdic` dictionaries (`en-US`, `de-DE`, `fr-FR`), including Ziegel's existing repeated-word check.

## Corpus and quality scoring

The evaluation combines two datasets across English (`en-US`), German (`de-DE`), and French (`fr-FR`):

1. **[cases.txt](cases.txt)** — **100 paired error/clean sentences per language** (300 error sentences + 300 paired clean controls):
   - **30 spelling** mistakes (transpositions, diacritics, doubled letters, academic vocabulary)
   - **55 grammar** mistakes (subject–verb agreement including prepositional-phrase gaps, verb/participle/mood forms, case/gender/article agreement, confusables/homophones, prepositional government, comparatives)
   - **15 mechanics** mistakes (repeated words, sentence-initial capitalization, German noun capitalization, punctuation spacing)
2. **[stress.txt](stress.txt)** — **30 multi-sentence clean academic stress paragraphs per language** (90 paragraphs total, ~2,200+ words) containing citations (`Smith et al. (2022)`, `vgl. Kap. 3`, `Dupont et al. (2022)`), figures/tables, URLs/DOIs, acronyms (`MRI`, `USB`, `PDF`), valid repeated words (`that that`, `had had`, `nous nous`), complex clauses, and domain terminology to measure false positives on realistic prose.

All engines are scored on UTF-16 code-unit spans in [score.ts](score.ts):

- **Detected**: at least one diagnostic overlaps the marked error span.
- **First fix**: applying the top-ranked suggestion (rank 1) produces the exact clean reference sentence.
- **Top 5**: applying any of the first 5 suggestions produces the exact clean reference sentence.
- **Clean FP**: paired clean control sentences that trigger any diagnostic (lower is better).
- **Stress FP**: clean multi-sentence academic stress paragraphs that trigger any diagnostic (lower is better).

Full per-case diagnostics are written to `../target/comparison/details.tsv` when running `bun run.ts`.

## Latency methodology

For each language, [corpus.ts](corpus.ts) builds a **30-paragraph academic document (~700–800 words)** from the stress paragraphs interleaved with realistic errors:

- **Load ms**: cold engine + lexicon/dictionary load time from disk.
- **Full median**: median over 11 full-document scans with fresh caches (`Proofreader::check` for Ziegel, fresh `LintGroup` for Harper, fresh word `Map` for Electron).
- **Edit median / Edit p95**: median and 95th percentile over 25 sequential edits modifying one year token in the middle paragraph with persistent caches (`Session::check` for Ziegel, reused `LintGroup` for Harper, reused word `Map` for Electron).

Use `bun edits.ts` with the release benchmark to measure edits that introduce new spelling errors. The [spelling latency results](academic.md#latency-when-typing-errors) cover a separate run.

To mirror Ziegel's live editor, Electron timing measures misspelling detection only (`isWordMisspelled`) and defers `getWordSuggestions` until the context menu opens. Ziegel and Harper compute ranked suggestions during checking.

## Running the benchmark

1. Prepare language data once from `packages/proofreader`:

   ```sh
   bun setup.ts
   ```

2. Run the comparison from `packages/proofreader/benchmark`:

   ```sh
   bun run.ts
   ```

   On headless Linux systems (`DISPLAY` unset), `run.ts` launches Electron under `xvfb-run -a`. Pass `--ziegel-only` to re-run only `ziegel-proofreader` against cached Harper/Electron outputs, or `--report-only` to regenerate [results.md](results.md).

See [results.md](results.md) for the recorded measurements.

## Multilingual challenge

The [challenge report](challenge.md) separates unsolicited alerts on published prose, exact repairs of human edits, and controlled typos. It uses independent sources that are downloaded only for evaluation. The Rust package ships none of these texts.

From this directory, after language data setup, run the following commands with Rust, Bun, curl and uv available. Electron also needs the desktop workspace dependencies and a display or Xvfb on Linux.

```sh
CARGO_TARGET_DIR=../target cargo build --release --bin proofreader-benchmark
uv run challenge.py candidate dev
uv run challenge.py candidate test
uv run challenge.py candidate test --suite reserve
uv run challenge.py harper test --engine harper
uv run challenge.py electron test --engine electron
uv run --no-project --with duckdb==1.4.4 python -m unittest test_challenge
```

The first argument labels a run. Use a new label and `--binary /absolute/path/to/old/proofreader-benchmark` to compare another revision against the same dictionaries. Use `--language de` for one language, `--suite wiki` for PUD and Wikipedia, or `--suite github` for the GitHub sample. Reserve the test split until tuning is complete. The optional `--suite reserve` command samples another 600 English GitHub edits after the initial 300, excluding pairs in the Wikipedia test set. Use the same option with each baseline. These files have an `extra` prefix.

The script verifies input hashes and writes source data, selected rows, unique input sentences, raw findings, and aggregate JSON under `../target/challenge/`. Main GitHub results have a `git` prefix. Electron checks batches of up to 300 sentences with isolated profiles, then restores input order. Its dictionary lookups are cached by exact normalized word for the quality run. Each engine sees plain text with the language fixed per run. It gets neither annotations nor the mapping between inputs and references. All scoring uses UTF-16 offsets. The Rust driver checks cases in parallel and preserves order. Use the separate timing benchmark above for latency measurements.

### Selection and interpretation

- **Published prose** uses the [English](https://universaldependencies.org/treebanks/en_pud/), [German](https://universaldependencies.org/treebanks/de_pud/) and [French](https://universaldependencies.org/treebanks/fr_pud/) Parallel Universal Dependencies treebanks, release 2.16. Use the original text of each sentence. A SHA-256 split on document ID keeps all sentences of a document together. The same threshold applies in all three languages. The first digest byte below 100 selects development. All other documents go to test. Count Unicode letter runs as words. These news and encyclopedia sentences can contain mistakes, so the alert rate estimates interruption burden. The translations are correlated across languages.
- **Controlled errors** use the same sentences. From eligible noun, adjective, verb, adverb, auxiliary, determiner and pronoun forms of at least five letters, select at most one per sentence by a stable hash. Delete an interior letter or swap adjacent interior letters. Keep real-word collisions. Report title case separately to expose overaggressive name filtering. The generated examples share context with the original prose and cover only two error types.
- **Editorial changes** use the [WikiEdits-MultiGEC](https://huggingface.co/datasets/lang-uk/WikiEdits-MultiGEC) English and German data, the first 8 MiB of the first [French GEC](https://huggingface.co/datasets/FrancophonIA/French_GEC) CSV chunk with the final record dropped, and the [GitHub Typo Corpus](https://aclanthology.org/2020.lrec-1.835/) via its [Parquet mirror](https://huggingface.co/datasets/chirunder/github_typo_corrections). GitHub language labels are inferred from at least two distinct function words and a unique highest score across the three languages, so labels can be wrong.
- For both edit sources normalize NFC, apostrophes and whitespace. Keep 6–50 words with exactly one changed letter run, identical surrounding text and initial case, and Levenshtein distance at most two. Exclude case-only changes and common markup. Split by the hash of the unordered lowercase word pair using the same threshold as above. That keeps both directions of an edit in one split across sources. Sample at most 300 distinct pairs per source, language and split in hash order. The same author or article may occur in both splits. Some edits reflect style, semantics, dialect or names. A first-choice match measures agreement with an editor. The paired control measures whether a checker also flags the replacement span in the reference.
- **Scoring** credits detection only for a diagnostic intersecting the edited word. “Only original” counts detections where the corrected span has no alert. An exact repair requires applying one suggestion to the reported span and recovering the entire reference. The first and top-five metrics count at most once per example. A flag elsewhere in the sentence cannot earn credit. Restrict conclusions to these samples, especially for the small German edit sets.

The older academic and learner evaluation is available separately via `bun eval-independent.ts --test`. It reuses cached arXiv, HAL, Wikipedia, LanguageTool and JFLEG data when available.

## German learner evaluation

The [results and limitations](german-recall.md) cover natural learner errors in the [Falko–MERLIN data released by Boyd](https://github.com/adrianeboyd/boyd-wnut2018). After preparing language data, run these commands from this directory. The script downloads the original archive into the ignored target directory and verifies its SHA-256. It reads only the M2 annotations for this evaluation. The archive stays out of the Rust package.

```sh
CARGO_TARGET_DIR=../target cargo build --release --bin proofreader-benchmark
uv run german_recall.py candidate --split dev
uv run german_recall.py candidate --split test
uv run german_recall.py electron --engine electron --split test
uv run german_recall.py candidate --split reserve
uv run --no-project --with duckdb==1.4.4 python -m unittest test_german_recall
```

Use a separate label for each revision. To compare a saved executable on exactly the same data, run `uv run german_recall.py prior --binary /absolute/path/to/proofreader-benchmark --split test`, then `uv run german_recall.py candidate --split test --score-only --compare prior`. The latter command verifies the cached input order and engine labels and reports gained and lost first choices along with newly flagged and cleared controls. Use the same split for both commands. The inputs, raw results and JSON metrics live under `../target/recall/`. For a fresh evaluation, omit `--score-only`. The Electron run uses the desktop workspace and dictionary setup described above.

## Academic spelling and release checks

The [academic results](academic.md) include complete documents and paired typo tests. Run these commands here after preparing the dictionaries. The first evaluation populates the academic text cache. Keep that cache to compare revisions because the public sources change. Only the Electron comparison needs the desktop workspace and installed dictionaries.

```sh
CARGO_TARGET_DIR=../target cargo build --release --bin proofreader-benchmark
bun eval-independent.ts --test
uv run challenge.py candidate test --suite academic
uv run challenge.py harper test --suite academic --engine harper
uv run challenge.py electron test --suite academic --engine electron
sha256sum ../target/challenge/papers-candidate-test-*.rows
uv run german_recall.py candidate --split followup
```

Both runners remove repeated academic texts across the alternating development and test splits, giving development priority. Compare the saved row hashes before comparing different runs. The German follow-up takes eligible pairs 1,251 through 3,750 in the same hash order as the earlier reserve. No sentence on either side can equal one already selected or seen in development or test.
