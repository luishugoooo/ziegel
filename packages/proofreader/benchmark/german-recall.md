# German grammar on learner writing

The current checker (`4b805677adf37fcd`) reproduced 271 of 3,748 grammar edits with its first suggestion (7.2%), up from 222 (5.9%) in the earlier Rust pass (`d63a43760fb1cc84`), 117 (3.1%) in the initial Rust checker, and 42 (1.1%) in Electron. At the same time, total alerts on corrected control sentences fell from 274 to 216 (183 flagged controls vs. 232 previously). Most grammar errors still receive no exact repair, especially changes requiring several words, reordering or a different choice of words.

## Method

The [Falko–MERLIN release](https://github.com/adrianeboyd/boyd-wnut2018) accompanying [Boyd (2018)](https://aclanthology.org/W18-6111/) contains annotated German learner writing. The [runner](german_recall.py) verifies the archive (`SHA-256: 55210ac7...`), reads the M2 annotations and rejoins tokens with spaces, removing spaces around common punctuation. No learner writing ships with the checker. After running `bun setup.ts` in `packages/proofreader` and building `proofreader-benchmark` (see [README.md](README.md)), run `uv run german_recall.py current --split test` (and `--split reserve` / `--split followup`) in this directory.

The engine receives complete sentences, including any other errors in the same sentence. An exact first match means applying one diagnostic’s first suggestion at its UTF-16 offsets produces exactly the reference for that one edit. Other mistakes must remain untouched. Count each annotation at most once and skip changes that disappear during detokenization. This penalizes valid alternatives and fixes that combine several edits. These percentages measure exact correction recall. They do not measure how often a checker notices a problem.

The grammar group excludes spelling, orthography and punctuation labels. It includes the broad “other” class. Inflections are the subset with labels ending in `:FORM`. Missing punctuation is scored separately. Control sentences have **all** annotated edits applied. Unchanged sentences had no annotated edits. An alert on a control approximates a false positive because the reference can still contain mistakes. The German-specific alert counts include grammar and punctuation rules with a `de.` prefix except noun capitalization. All-rule counts also include spelling and shared mechanics checks.

## Test split

We developed rules on 2,503 development sentences and evaluated on the 2,337-sentence test split. The table below compares the earlier Rust pass (`d8910d36`), the prior German grammar revision (`d63a4376`), the current Rust checker (`4b805677`), and Electron 45.8.2 on the exact same test split.

| Measure                                                      | Initial Rust (d8910d) | Prior Rust (d63a43) | Current Rust (4b8056) | Electron |
| ------------------------------------------------------------ | --------------------: | ------------------: | --------------------: | -------: |
| Grammar first / 3,748                                        |                   117 |                 222 |                   271 |       42 |
| Grammar top five                                             |                   125 |                 230 |                   277 |       59 |
| Inflection first / 1,323                                     |                   106 |                 208 |                   254 |       34 |
| Determiners / 580                                            |                    41 |                  87 |                   114 |        0 |
| Adjectives / 239                                             |                    29 |                  52 |                    69 |        9 |
| Nouns / 219                                                  |                     9 |                  27 |                    33 |        8 |
| Pronouns / 77                                                |                     0 |                   7 |                     7 |        0 |
| Verbs and auxiliaries / 202                                  |                    21 |                  29 |                    25 |       11 |
| Missing punctuation first / 565                              |                    10 |                  65 |                    83 |        0 |
| All first / 5,963                                            |                   748 |                 907 |                   962 |      526 |
| All top five                                                 |                   854 |               1,014 |                 1,042 |      693 |
| German grammar and punctuation alerts on controls            |                    48 |                  19 |                    16 |        — |
| All alerts on controls                                       |                   303 |                 274 |                   216 |      301 |
| Controls with any alert / 2,337                              |                   260 |                 232 |                   183 |      249 |
| Unchanged sentences with any alert / 546                     |                    48 |                  41 |                    30 |       43 |
| German grammar and punctuation alerts on unchanged sentences |                    11 |                   4 |                     1 |        — |

Compared with the prior German grammar revision (`d63a43`), the current checker gained 49 net exact grammar first-choice matches (including +27 determiners, +17 adjectives, +6 nouns, and +6 adverb forms) and +18 missing-punctuation matches, while reducing flagged control sentences by 49 (232 to 183) and German grammar/punctuation alerts on unchanged sentences from 4 to 1.

## Additional sample after review

We reserved 1,250 sentences from the release’s training partition for evaluation. This rule-based checker did not train on that data. Sort by SHA-256 of the detokenized source and skip pairs if either sentence already appeared in development, test or an earlier selected pair. This avoids exact sentence reuse. Writers, topics and near duplicates can still overlap. (See [academic.md](academic.md#german-learner-writing) for the additional 2,500-sentence follow-up split.)

| Measure                                                      | Initial Rust (d8910d) | Prior Rust (d63a43) | Current Rust (4b8056) |
| ------------------------------------------------------------ | --------------------: | ------------------: | --------------------: |
| Grammar first / 2,100                                        |                    70 |                 123 |                   155 |
| Inflection first / 790                                       |                    65 |                 116 |                   145 |
| Missing punctuation first / 297                              |                    11 |                  45 |                    54 |
| All first / 3,220                                            |                   379 |                 464 |                   493 |
| German grammar and punctuation alerts on controls            |                    23 |                  19 |                    19 |
| All alerts on controls                                       |                   152 |                 148 |                   119 |
| Controls with any alert / 1,250                              |                   132 |                 126 |                   104 |
| Unchanged sentences with any alert / 253                     |                    17 |                  17 |                    14 |
| German grammar and punctuation alerts on unchanged sentences |                     2 |                   2 |                     3 |

On the reserve sample, exact grammar first-choice matches rose by 32 (123 to 155) and missing-punctuation repairs rose by 9 (45 to 54), while flagged control sentences dropped by 22 (126 to 104).

## Baselines

The initial Rust binary before the German grammar pass starts with SHA-256 `d8910d3671d859d2`. The prior German grammar revision starts with `d63a43760fb1cc84`, and the current binary starts with `4b805677adf37fcd`, using the same installed dictionaries. These snapshots differ from the legacy implementation in the [authored benchmark](results.md). Electron 45.8.2 ran Ziegel’s editor code on Linux with `de-DE-3-0.bdic`. Spelling suggestions can match grammatical edits. Harper only checks English, so the [multilingual comparison](challenge.md) covers it separately.

## Other German regression checks

The [independent evaluation](eval-independent.ts) uses its own definition of a grammar alert, counting every diagnostic except unknown spelling. This includes capitalization and repetition. LanguageTool examples are authored rule tests. Many involve issues beyond the current checker’s scope. The [published prose and editorial samples](challenge.md) use the exact same German `.rows` sample (`4dce6a18...`) and SHA-256-verified PUD / WikiEdits / GitHub splits.

| Test measure                                          | Initial Rust (d8910d) | Prior Rust (d63a43) | Current Rust (4b8056) |
| ----------------------------------------------------- | --------------------: | ------------------: | --------------------: |
| LanguageTool marked errors detected / 200             |                    35 |                  46 |                    45 |
| LanguageTool exact first repairs / 200                |                     3 |                   6 |                     8 |
| LanguageTool controls with non-spelling alerts / 200  |                     7 |                   7 |                     4 |
| Non-spelling alerts in 50 Wikipedia and HAL documents |                    12 |                  12 |                     6 |
| Spelling alerts in those documents                    |                   209 |                 209 |                    98 |
| Total alerts on 623 published PUD sentences           |                   330 |                 327 |                   251 |
| Published sentences flagged                           |                   232 |                 230 |                   182 |
| Controlled typos fixed first / 623                    |                   547 |                 547 |                   549 |
| Editorial changes fixed first / 58                    |                    14 |                  15 |                    15 |
| Alerts on the corrected word in those pairs           |                     8 |                   8 |                     6 |

Published writing can contain errors. The PUD and academic counts measure interruptions. The small editorial sample provides limited evidence about ordinary editing.
