# German grammar on learner writing

The current checker reproduced 222 of 3,748 grammar edits with its first suggestion (5.9%). The previous Rust checker reproduced 117 (3.1%) and Electron reproduced 42 (1.1%). The largest gains came from inflection. Most grammar errors still receive no exact repair, especially changes requiring several words, reordering or a different choice of words.

## Method

The [Falko–MERLIN release](https://github.com/adrianeboyd/boyd-wnut2018) accompanying [Boyd (2018)](https://aclanthology.org/W18-6111/) contains annotated German learner writing. The [runner](german_recall.py) verifies the archive, reads the M2 annotations and rejoins tokens with spaces, removing spaces around common punctuation. No learner writing ships with the checker. See the [rerun instructions](README.md#german-learner-evaluation).

The engine receives complete sentences, including any other errors in the same sentence. An exact first match means applying one diagnostic’s first suggestion at its UTF-16 offsets produces exactly the reference for that one edit. Other mistakes must remain untouched. Count each annotation at most once and skip changes that disappear during detokenization. This penalizes valid alternatives and fixes that combine several edits. These percentages measure exact correction recall. They do not measure how often a checker notices a problem.

The grammar group excludes spelling, orthography and punctuation labels. It includes the broad “other” class. Inflections are the subset with labels ending in `:FORM`. Missing punctuation is scored separately. Control sentences have **all** annotated edits applied. Unchanged sentences had no annotated edits. An alert on a control approximates a false positive because the reference can still contain mistakes. The German-specific alert counts include grammar and punctuation rules with a `de.` prefix except noun capitalization. All-rule counts also include spelling and shared mechanics checks.

## Test split

We developed rules on 2,503 development sentences. The first test run used 2,337 sentences. We then reviewed new control alerts and narrowed the rules for ambiguous compound endings, pronouns before predicative genitives, reflexive verbs with _um_ and coordinated infinitives. The current column includes this review. The extra sample below provides a separate check after those decisions.

| Measure                                                      | Previous Rust | First test run | Current Rust | Electron |
| ------------------------------------------------------------ | ------------: | -------------: | -----------: | -------: |
| Grammar first / 3,748                                        |           117 |            226 |          222 |       42 |
| Grammar top five                                             |           125 |            234 |          230 |       59 |
| Inflection first / 1,323                                     |           106 |            212 |          208 |       34 |
| Determiners / 580                                            |            41 |             91 |           87 |        0 |
| Adjectives / 239                                             |            29 |             52 |           52 |        9 |
| Nouns / 219                                                  |             9 |             27 |           27 |        8 |
| Pronouns / 77                                                |             0 |              7 |            7 |        0 |
| Verbs and auxiliaries / 202                                  |            21 |             29 |           29 |       11 |
| Missing punctuation first / 565                              |            10 |             65 |           65 |        0 |
| All first / 5,963                                            |           748 |            912 |          907 |      526 |
| All top five                                                 |           854 |          1,018 |        1,014 |      693 |
| German grammar and punctuation alerts on controls            |            48 |             23 |           19 |        — |
| All alerts on controls                                       |           303 |            277 |          274 |      301 |
| Controls with any alert / 2,337                              |           260 |            235 |          232 |      249 |
| Unchanged sentences with any alert / 546                     |            48 |             41 |           41 |       43 |
| German grammar and punctuation alerts on unchanged sentences |            11 |              5 |            4 |        — |

Compared with the previous Rust checker, the current checker gained 115 exact grammar matches and lost 10. It cleared the last alert on 30 corrected sentences and flagged two previously quiet ones. The changes preserve some valid readings at the cost of missing errors. For example, a short suffix in an unknown word can look like a different noun, so the new determiner rule requires direct lexical evidence before suggesting a change.

## Additional sample after review

We reserved 1,250 sentences from the release’s training partition for evaluation. This rule-based checker did not train on that data. Sort by SHA-256 of the detokenized source and skip pairs if either sentence already appeared in development, test or an earlier selected pair. This avoids exact sentence reuse. Writers, topics and near duplicates can still overlap.

| Measure                                                      | Previous Rust | Current Rust |
| ------------------------------------------------------------ | ------------: | -----------: |
| Grammar first / 2,100                                        |            70 |          123 |
| Inflection first / 790                                       |            65 |          116 |
| Missing punctuation first / 297                              |            11 |           45 |
| All first / 3,220                                            |           379 |          464 |
| German grammar and punctuation alerts on controls            |            23 |           19 |
| All alerts on controls                                       |           152 |          148 |
| Controls with any alert / 1,250                              |           132 |          126 |
| Unchanged sentences with any alert / 253                     |            17 |           17 |
| German grammar and punctuation alerts on unchanged sentences |             2 |            2 |

The current checker gained 57 exact grammar matches and lost four. Thirteen corrected sentences became quiet and seven gained an alert. The change in control alerts is small on this sample.

## Baselines

The previous Rust binary was saved immediately before this German pass, using the same installed dictionaries. Its SHA-256 starts with `d8910d3671d859d2`. The first test binary starts with `1acee8a3c4ac3fe9` and the current binary with `d63a43760fb1cc84`. These local snapshots differ from the legacy implementation in the [authored benchmark](results.md). Electron 45.8.2 ran Ziegel’s existing editor code on Linux with `de-DE-3-0.bdic`. Spelling suggestions can match grammatical edits. Harper only checks English, so the [multilingual comparison](challenge.md) covers it separately.

## Other German regression checks

The [independent evaluation](eval-independent.ts) uses its own definition of a grammar alert, counting every diagnostic except unknown spelling. This includes capitalization and repetition. LanguageTool examples are authored rule tests. Many involve issues beyond the current checker’s scope. The [published prose and editorial samples](challenge.md) use the earlier split and caches.

| Test measure                                          | Previous Rust | Current Rust |
| ----------------------------------------------------- | ------------: | -----------: |
| LanguageTool marked errors detected / 200             |            35 |           46 |
| LanguageTool exact first repairs / 200                |             3 |            6 |
| LanguageTool controls with non-spelling alerts / 200  |             7 |            7 |
| Non-spelling alerts in 50 Wikipedia and HAL documents |            12 |           12 |
| Spelling alerts in those documents                    |           209 |          209 |
| Total alerts on 623 published PUD sentences           |           330 |          327 |
| Published sentences flagged                           |           232 |          230 |
| Controlled typos fixed first / 623                    |           547 |          547 |
| Editorial changes fixed first / 58                    |            14 |           15 |
| Alerts on the corrected word in those pairs           |             8 |            8 |

Published writing can contain errors. The PUD and academic counts measure interruptions. The small editorial sample provides limited evidence about ordinary editing.
