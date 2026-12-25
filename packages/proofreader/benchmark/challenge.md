# Multilingual challenge results

The [method and rerun instructions](README.md#multilingual-challenge) describe the sources, split and scoring. These results cover 1,869 published sentences, 1,860 controlled errors, 842 naturally occurring revisions and a separate 600-edit English follow-up. All are test cases. The three PUD editions share subject matter and the controlled errors reuse the published sentences.

“Earlier Ziegel” is the local release executable saved before this iteration with the same dictionaries. Its SHA-256 begins with `57e5a6e66b4732c0`. It differs from the older third-party implementation in the [authored benchmark](results.md). Harper uses 3.2.0 with American English. Electron uses 45.8.2 with Ziegel’s editor code and the Linux en-US, de-DE and fr-FR dictionaries. The timing benchmark runs separately.

## Reading the scores

- Published prose contains authentic mistakes. Total alerts are a measure of interruptions. Paired controls and the JFLEG unchanged sentences provide separate checks on false positives.
- “Only original” counts detections at the edited word where the checker leaves the replacement alone. “Control flagged” counts alerts at that word in the edited reference, including cases where the original received no alert. Lower is better for control flags.
- Exact scores require reproducing the entire reference with a single suggestion. Wikipedia and GitHub edits can be editorial choices. Missing one does not necessarily mean missing a mistake. There are only 58 German editorial pairs.
- The first pass was scored on the main test split before a final English grammar pass based on JFLEG development examples. The additional GitHub holdout was first checked after that pass. Its correction pairs are disjoint from both main edit samples. Its results are reported separately to avoid giving English extra weight.

## Main test results

| Measure                                    | Earlier Ziegel | Ziegel | Electron |
| ------------------------------------------ | -------------: | -----: | -------: |
| Alerts across 36,271 words                 |          1,488 |    570 |    1,297 |
| Sentences with any alert / 1,869           |            796 |    423 |      761 |
| Human edits detected / 842                 |            486 |    426 |      453 |
| Detected only on the original / 842        |            406 |    386 |      371 |
| Exact first matches / 842                  |            342 |    339 |      288 |
| Corrected words flagged / 842              |            120 |     79 |      116 |
| Controlled typos detected / 1,860          |          1,825 |  1,799 |    1,810 |
| Controlled typos fixed at rank one / 1,860 |          1,564 |  1,683 |    1,400 |

Ziegel cut alerts on published prose by 61.7% relative to the earlier engine and 56.1% relative to Electron. On edited words, alerts on the corrected version fell by 34.2% relative to the earlier engine. The checker proposed 14 new exact first matches and lost 17 others. In particular, the name filter can hide real errors in capitalized words. Controlled title-case detection fell from 374 to 351 of 381. First-choice repairs on these cases increased from 318 to 329.

The main edit scores were unchanged by the final English pass. On the 431 English revisions, Ziegel matched 200 first choices, compared with 206 previously, 190 for Harper and 186 for Electron. Harper detected more edits. The initial and repeat English runs had identical diagnostic counts but some suggestion lists differed. Treat very small ranking differences cautiously.

## Additional English GitHub holdout

| Engine         | Edits | Detected | Only original | Exact first | Exact top 5 | Control flagged |
| -------------- | ----: | -------: | ------------: | ----------: | ----------: | --------------: |
| Earlier Ziegel |   600 |      441 |           405 |         325 |         380 |              40 |
| Ziegel         |   600 |      432 |           400 |         323 |         374 |              35 |
| Electron       |   600 |      434 |           403 |         311 |         369 |              35 |
| Harper         |   600 |      466 |           411 |         290 |         334 |              59 |

## Published prose

| Language | Engine         | Words | Alerts | Alerts / 1k | Sentences flagged / 623 |
| -------- | -------------- | ----: | -----: | ----------: | ----------------------: |
| EN       | Earlier Ziegel | 11550 |    346 |        30.0 |                     229 |
| EN       | Ziegel         | 11550 |    103 |         8.9 |                      85 |
| EN       | Electron       | 11550 |    317 |        27.4 |                     213 |
| EN       | Harper         | 11550 |    373 |        32.3 |                     253 |
| DE       | Earlier Ziegel | 11259 |    726 |        64.5 |                     337 |
| DE       | Ziegel         | 11259 |    330 |        29.3 |                     232 |
| DE       | Electron       | 11259 |    525 |        46.6 |                     304 |
| FR       | Earlier Ziegel | 13462 |    416 |        30.9 |                     230 |
| FR       | Ziegel         | 13462 |    137 |        10.2 |                     106 |
| FR       | Electron       | 13462 |    455 |        33.8 |                     244 |

## Wikipedia edits

| Language | Engine         | Edits | Detected | Only original | Exact first | Exact top 5 | Control flagged |
| -------- | -------------- | ----: | -------: | ------------: | ----------: | ----------: | --------------: |
| EN       | Earlier Ziegel |   131 |       52 |            39 |          32 |          38 |              31 |
| EN       | Ziegel         |   131 |       30 |            29 |          25 |          29 |              19 |
| EN       | Electron       |   131 |       50 |            37 |          28 |          34 |              29 |
| EN       | Harper         |   131 |       57 |            40 |          30 |          34 |              35 |
| DE       | Earlier Ziegel |    42 |       11 |            11 |           6 |           9 |               6 |
| DE       | Ziegel         |    42 |        8 |             8 |           5 |           7 |               6 |
| DE       | Electron       |    42 |        7 |             6 |           5 |           6 |               5 |
| FR       | Earlier Ziegel |   300 |      168 |           128 |         107 |         122 |              55 |
| FR       | Ziegel         |   300 |      139 |           123 |         111 |         120 |              30 |
| FR       | Electron       |   300 |      147 |           102 |          79 |          86 |              59 |

## GitHub edits

| Language | Engine         | Edits | Detected | Only original | Exact first | Exact top 5 | Control flagged |
| -------- | -------------- | ----: | -------: | ------------: | ----------: | ----------: | --------------: |
| EN       | Earlier Ziegel |   300 |      219 |           201 |         174 |         194 |              19 |
| EN       | Ziegel         |   300 |      213 |           198 |         175 |         190 |              16 |
| EN       | Electron       |   300 |      217 |           201 |         158 |         187 |              16 |
| EN       | Harper         |   300 |      230 |           208 |         160 |         179 |              22 |
| DE       | Earlier Ziegel |    16 |       14 |            11 |           9 |          11 |               3 |
| DE       | Ziegel         |    16 |       14 |            12 |           9 |          11 |               2 |
| DE       | Electron       |    16 |       14 |            12 |           9 |          10 |               2 |
| FR       | Earlier Ziegel |    53 |       22 |            16 |          14 |          15 |               6 |
| FR       | Ziegel         |    53 |       22 |            16 |          14 |          15 |               6 |
| FR       | Electron       |    53 |       18 |            13 |           9 |          10 |               5 |

## Controlled lowercase typos

| Language | Engine         | Edits | Detected | Only original | Exact first | Exact top 5 | Control flagged |
| -------- | -------------- | ----: | -------: | ------------: | ----------: | ----------: | --------------: |
| EN       | Earlier Ziegel |   566 |      552 |           548 |         471 |         543 |               4 |
| EN       | Ziegel         |   566 |      552 |           548 |         516 |         546 |               4 |
| EN       | Electron       |   566 |      552 |           548 |         437 |         536 |               4 |
| EN       | Harper         |   566 |      552 |           545 |         402 |         481 |               7 |
| DE       | Earlier Ziegel |   320 |      315 |           307 |         272 |         303 |               8 |
| DE       | Ziegel         |   320 |      312 |           307 |         282 |         301 |               5 |
| DE       | Electron       |   320 |      306 |           300 |         226 |         275 |               6 |
| FR       | Earlier Ziegel |   593 |      584 |           578 |         503 |         578 |               6 |
| FR       | Ziegel         |   593 |      584 |           579 |         556 |         579 |               5 |
| FR       | Electron       |   593 |      584 |           579 |         438 |         527 |               5 |

## Controlled capitalized typos

| Language | Engine         | Edits | Detected | Only original | Exact first | Exact top 5 | Control flagged |
| -------- | -------------- | ----: | -------: | ------------: | ----------: | ----------: | --------------: |
| EN       | Earlier Ziegel |    50 |       48 |            46 |          39 |          45 |               2 |
| EN       | Ziegel         |    50 |       42 |            42 |          40 |          41 |               1 |
| EN       | Electron       |    50 |       48 |            46 |          32 |          40 |               2 |
| EN       | Harper         |    50 |       49 |            46 |          33 |          40 |               3 |
| DE       | Earlier Ziegel |   303 |      299 |           282 |         257 |         282 |              17 |
| DE       | Ziegel         |   303 |      284 |           277 |         265 |         277 |              10 |
| DE       | Electron       |   303 |      293 |           279 |         251 |         273 |              14 |
| FR       | Earlier Ziegel |    28 |       27 |            24 |          22 |          24 |               3 |
| FR       | Ziegel         |    28 |       25 |            24 |          24 |          25 |               2 |
| FR       | Electron       |    28 |       27 |            25 |          16 |          21 |               2 |

## Cross-checks against earlier evaluations

The older test splits have already been used for evaluation in this project. They provide a regression comparison, with the fresh challenge split above as a separate check.

| English JFLEG                                                                   | Earlier Ziegel |    Ziegel |    Harper |
| ------------------------------------------------------------------------------- | -------------: | --------: | --------: |
| Flagged where at least one editor left the sentence unchanged, out of 182       |             17 |        14 |        23 |
| Flagged where every editor made a change, out of 565                            |            364 |       358 |       375 |
| First suggestions improving word distance to any reference / all alerts         |      444 / 640 | 451 / 620 | 404 / 656 |
| Sentences matching a reference after applying all first suggestions, out of 565 |             67 |        67 |        59 |

On [JFLEG](https://github.com/keisks/jfleg), moving closer to any one of four references is a permissive proxy for usefulness. A sentence can have several errors, and a reference may change wording for fluency.

| Earlier test split                                                                   | Language | Earlier Ziegel |      Ziegel |      Harper |
| ------------------------------------------------------------------------------------ | -------- | -------------: | ----------: | ----------: |
| arXiv, HAL, Wikipedia alerts / words                                                 | EN       |    129 / 5,872 | 113 / 5,872 | 135 / 5,872 |
|                                                                                      | DE       |    318 / 5,618 | 221 / 5,618 |           — |
|                                                                                      | FR       |    133 / 6,444 | 116 / 6,444 |           — |
| LanguageTool example detection / exact first / clean grammar alarms, each out of 200 | EN       |    25 / 10 / 2 |  21 / 9 / 2 | 50 / 25 / 9 |
|                                                                                      | DE       |     48 / 8 / 7 |  35 / 3 / 7 |           — |
|                                                                                      | FR       |    42 / 8 / 14 | 37 / 8 / 14 |           — |

The stricter checker misses more LanguageTool examples, especially in German. These pair scores include spelling detections. The clean grammar column excludes spelling, so it cannot show a reduction in spelling noise. German remains the weakest language for unsolicited alerts. English grammar coverage still trails Harper on the LanguageTool sample.
