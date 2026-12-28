# Academic spelling and release checks

On a refreshed 127-document academic sample, the current checker (`4b805677adf37fcd`) reported 176 alerts across 61 flagged documents and restored 648 of 712 introduced typos with its first suggestion (13 control flags). On the unchanged 50-document German split (`4dce6a18...`), alerts dropped from 130 to 104 while exact first-suggestion repairs rose from 206 to 210. Across all three SHA-256-verified Falko–MERLIN German learner splits, exact grammar first-suggestion recall rose from 617 to 769 while total control alerts fell from 677 to 608. Median edit latency with fresh misspellings fell from 41–215 ms to 0.5–3.0 ms.

## Academic prose

The [runner](challenge.py) uses the [independent evaluation](eval-independent.ts) cache of arXiv, HAL and Wikipedia texts (37 English, 50 German and 40 French documents; 17,006 Unicode letter runs after removing repeated English documents). The German test `.rows` digest matches the prior snapshot (`4dce6a18...`) byte-for-byte; English and French reflect refreshed fetches from the upstream feeds (229 EN, 244 DE and 239 FR controlled typos; 712 total), so only the German baseline and re-run English Harper 3.2.0 baseline are shown alongside the current Ziegel numbers. Published documents can contain real mistakes. Alert counts measure how often checking interrupts reading. The paired controls below measure alerts at specific unmodified words.

| Language | Checker               | Alerts | Documents flagged | Typos | Detected | Only typo flagged | Exact first | Exact top five | Control flagged |
| -------- | --------------------- | -----: | ----------------: | ----: | -------: | ----------------: | ----------: | -------------: | --------------: |
| EN       | Ziegel                |     39 |                18 |   229 |      221 |               219 |         214 |            218 |               2 |
| EN       | Harper 3.2.0          |    126 |                34 |   229 |      229 |               221 |         203 |            214 |               8 |
| DE       | Prior Ziegel (6860e8) |    130 |                36 |   244 |      228 |               220 |         206 |            213 |               8 |
| DE       | Ziegel                |    104 |                28 |   244 |      232 |               224 |         210 |            219 |               8 |
| DE       | Electron (prior)      |    238 |                47 |   244 |      236 |               222 |         197 |            214 |              14 |
| FR       | Ziegel                |     33 |                15 |   239 |      231 |               228 |         224 |            227 |               3 |
| All      | Ziegel                |    176 |                61 |   712 |      684 |               671 |         648 |            664 |              13 |

Split by length, Ziegel restored 241 of 260 words of at least ten letters at rank one (58/60 EN, 105/120 DE, 78/80 FR), compared with 56/60 for Harper on English. Harper checks English only. The English test uses US spelling. British spelling has separate integration tests.

### Scoring and reproducibility

Each document supplies nonoverlapping windows of 24 whitespace tokens. Keep a final fragment if it contains at least eight tokens. Exclude the first and last two tokens in a window. Select one lowercase or title-case letter run of at least six letters by a stable hash. Delete, double, transpose or substitute an interior character, skipping unchanged results and retaining real-word collisions. Substitutions advance one position through a fixed sequence of QWERTY letters. Fragments can lose context, and several typos can come from the same document.

A detection must intersect the edited word. “Only typo flagged” also requires a quiet control at that span. An exact repair must restore the entire window by applying one suggestion at the reported UTF-16 offsets. Control flags include targets where the checker missed the typo. We separately counted all alerts on the original full texts.

The preceding academic Rust snapshot started with `6860e8522b8edab9` (after the [German grammar revision](german-recall.md) `d63a43760fb1cc84`). The refreshed benchmark executable starts with `4b805677adf37fcd`. This comparison uses the same language data and Harper 3.2.0 on Linux (see [README.md](README.md) for setup; run `bun eval-independent.ts --test`, `uv run challenge.py current test --suite academic`, and `uv run german_recall.py current --split followup` after building `proofreader-benchmark`). The SHA-256 digests of the test `.rows` files identify the exact sample without distributing the source texts:

```text
4dce6a18476ab0956ef7ef7c752fd378f93378fff508c3b2526ff8ced271130c  de
0b523c254858051864dcdf2bf31ab173cc9cc99a5a74b4d68aea24b8efaf99a4  en
7117fbfed986113a951589b04eaff0b00022400121d801c07bf0cc5cf88175f2  fr
```

## German learner writing

The [German evaluation](german-recall.md) scores each annotated edit separately on the SHA-256-verified Falko–MERLIN archive, including when a sentence has several errors. Controls have all reference edits applied. All three splits are identical across revisions.

| Sample    | Checker               | Corrected sentences flagged | Total control alerts | Unchanged sentences flagged | Exact grammar first | All exact first |
| --------- | --------------------- | --------------------------: | -------------------: | --------------------------: | ------------------: | --------------: |
| Main      | Prior Ziegel (6860e8) |                 206 / 2,337 |                  241 |                    36 / 546 |         222 / 3,748 |     907 / 5,963 |
| Main      | Ziegel                |                 183 / 2,337 |                  216 |                    30 / 546 |         271 / 3,748 |     962 / 5,963 |
| Reserve   | Prior Ziegel (6860e8) |                 111 / 1,250 |                  128 |                    13 / 253 |         123 / 2,100 |     463 / 3,220 |
| Reserve   | Ziegel                |                 104 / 1,250 |                  119 |                    14 / 253 |         155 / 2,100 |     493 / 3,220 |
| Follow-up | Prior Ziegel (6860e8) |                 278 / 2,500 |                  308 |                    37 / 513 |         272 / 4,295 |   1,034 / 6,651 |
| Follow-up | Ziegel                |                 246 / 2,500 |                  273 |                    35 / 513 |         343 / 4,295 |   1,093 / 6,651 |

Across the three samples, flagged corrected sentences dropped by 62 (595 to 533) and total control alerts dropped by 69 (677 to 608), while exact grammar first-choice matches rose by 152 (617 to 769) and all exact first-choice matches rose by 144 (2,404 to 2,548). On the follow-up split, Ziegel matched 1,189 edits within five suggestions (up from 1,137). Reproducing 8.0% of the follow-up grammar edits (up from 6.3%) remains a substantial limitation for multi-word and word-choice errors.

## Other regression checks

The [multilingual challenge](challenge.md) uses SHA-256-verified PUD sentences and human revisions (`uv run challenge.py current test --suite wiki` and `--suite github`).

| Measure                                      | Prior Ziegel (6860e8) | Ziegel |
| -------------------------------------------- | --------------------: | -----: |
| Alerts on 1,869 PUD sentences                |                   547 |    460 |
| PUD exact first / 1,860 controlled typos     |                 1,686 |  1,703 |
| Exact first / 842 human revisions            |                   341 |    353 |
| Control flagged / 842 human revisions        |                    77 |     70 |
| French control flagged / 353 human revisions |                    37 |     34 |

In 200 LanguageTool grammar examples per language (`bun eval-independent.ts --test`), Ziegel detected 28 English, 45 German and 40 French errors. Its first suggestions reproduced 15, 8 and 8 reference corrections respectively (up from 9, 6 and 8). Harper detected 50 English examples and reproduced 25. On JFLEG, Ziegel flagged 360 of 565 edited English sentences and 14 of 182 unchanged ones (Harper: 375 and 23). Sentence-level detection can credit an unrelated finding. The [authored cases](results.md) target specific supported patterns and give much higher scores than independent grammar examples.

## Latency when typing errors

The [standard benchmark](results.md) edits a number. The [spelling benchmark](edits.ts) makes the checker rank fresh candidates. After building the release benchmark, run `bun edits.ts` here. Pass a saved benchmark executable as the first argument to measure an earlier revision. Each language starts with a warm 30-paragraph document. Two misspellings remain in paragraph 16 while each of 25 edits replaces the last sentence there with a different spelling example. No timings include dictionary loading or UI work.

| Language | Prior Ziegel median (ms) | Ziegel median (ms) | Prior Ziegel p95 (ms) | Ziegel p95 (ms) |
| -------- | -----------------------: | -----------------: | --------------------: | --------------: |
| English  |                    41.28 |               0.50 |                 60.20 |            0.77 |
| German   |                    79.70 |               2.60 |                192.61 |            4.42 |
| French   |                   214.75 |               3.00 |                288.04 |            4.30 |

These are single runs on Linux x64. Fast lexicon-based 1-edit and phonetic candidate ranking plus per-session suggestion memoization cut fresh-misspelling edit latency by roughly 30–80x across all three languages while keeping checking off the UI thread.
