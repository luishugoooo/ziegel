# Academic spelling and release checks

Across 127 published texts, the revised checker reported 287 alerts, down from 444 in the preceding Rust version. The first suggestion restored 670 of 745 introduced typos in both versions. The checker flagged nine fewer unmodified target words and detected three fewer typos. It still misses more typos than Electron. Its first suggestion restored 34 more of the original words.

## Academic prose

The [runner](challenge.py) uses the [independent evaluation](eval-independent.ts) cache of arXiv, HAL and Wikipedia texts. We removed three repeated English documents from the test split and rescored all engines. The remaining 37 English, 50 German and 40 French documents contain 17,853 Unicode letter runs. Published documents can contain real mistakes. Alert counts measure how often checking interrupts reading. The paired controls below measure alerts at specific unmodified words.

| Language | Checker    | Alerts | Documents flagged | Typos | Detected | Only typo flagged | Exact first | Exact top five | Control flagged |
| -------- | ---------- | -----: | ----------------: | ----: | -------: | ----------------: | ----------: | -------------: | --------------: |
| EN       | Prior Rust |    107 |                29 |   229 |      224 |               219 |         212 |            219 |               5 |
| EN       | Ziegel     |     61 |                23 |   229 |      223 |               220 |         212 |            219 |               3 |
| EN       | Electron   |    107 |                29 |   229 |      228 |               222 |         202 |            220 |               6 |
| EN       | Harper     |    126 |                34 |   229 |      229 |               223 |         203 |            215 |               6 |
| DE       | Prior Rust |    221 |                45 |   244 |      230 |               216 |         206 |            213 |              14 |
| DE       | Ziegel     |    130 |                36 |   244 |      228 |               220 |         206 |            213 |               8 |
| DE       | Electron   |    238 |                47 |   244 |      236 |               222 |         197 |            214 |              14 |
| FR       | Prior Rust |    116 |                26 |   272 |      268 |               259 |         252 |            260 |               9 |
| FR       | Ziegel     |     96 |                25 |   272 |      268 |               260 |         252 |            260 |               8 |
| FR       | Electron   |    131 |                28 |   272 |      269 |               262 |         237 |            259 |               7 |
| All      | Prior Rust |    444 |               100 |   745 |      722 |               694 |         670 |            692 |              28 |
| All      | Ziegel     |    287 |                84 |   745 |      719 |               700 |         670 |            692 |              19 |
| All      | Electron   |    476 |               104 |   745 |      733 |               706 |         636 |            693 |              27 |

We also split the controlled examples by length. For words of at least ten letters, both Rust versions restored 254 of 276 at rank one, compared with 251 for Electron. These examples include technical vocabulary and ordinary words. Harper checks English only. The English test uses US spelling. British spelling has separate integration tests.

### Scoring and reproducibility

Each document supplies nonoverlapping windows of 24 whitespace tokens. Keep a final fragment if it contains at least eight tokens. Exclude the first and last two tokens in a window. Select one lowercase or title-case letter run of at least six letters by a stable hash. Delete, double, transpose or substitute an interior character, skipping unchanged results and retaining real-word collisions. Substitutions advance one position through a fixed sequence of QWERTY letters. Fragments can lose context, and several typos can come from the same document.

A detection must intersect the edited word. “Only typo flagged” also requires a quiet control at that span. An exact repair must restore the entire window by applying one suggestion at the reported UTF-16 offsets. Control flags include targets where the checker missed the typo. We separately counted all alerts on the original full texts.

The preceding Rust executable is the [German grammar revision](german-recall.md) with SHA-256 prefix `d63a43760fb1cc84`. The updated benchmark executable starts with `6860e8522b8edab9`. This comparison uses the same language data, Harper 3.2.0 and Ziegel’s Electron 45.8.2 checker on Linux. See the [rerun instructions](README.md#academic-spelling-and-release-checks). The SHA-256 digests of the test `.rows` files identify the exact sample without distributing the source texts.

```text
4dce6a18476ab0956ef7ef7c752fd378f93378fff508c3b2526ff8ced271130c  de
6093958a131a6101124706fa1b7661f2b36868e768761b55315930fb5e2373d8  en
31b8eddf539c545d06c356f85a597f847dca4a8071a9e3f481151bed38e9b226  fr
```

## German learner writing

The [German evaluation](german-recall.md) scores each annotated edit separately, including when a sentence has several errors. Controls have all reference edits applied. We reviewed regressions on the main test split during development. For example, two valid compound parts can conceal a missing linking letter in _Gruppearbeit_. The checker now preserves a dictionary repair at the join and checks the capitalization of established compound nouns. The new follow-up was selected after these changes and uses separate sentences. Authors and topics may overlap.

| Sample    | Checker    | Corrected sentences flagged | Total control alerts | Unchanged sentences flagged | Exact grammar first | All exact first |
| --------- | ---------- | --------------------------: | -------------------: | --------------------------: | ------------------: | --------------: |
| Main      | Prior Rust |                 232 / 2,337 |                  274 |                    41 / 546 |         222 / 3,748 |     907 / 5,963 |
| Main      | Ziegel     |                 206 / 2,337 |                  241 |                    36 / 546 |         222 / 3,748 |     907 / 5,963 |
| Reserve   | Prior Rust |                 126 / 1,250 |                  148 |                    17 / 253 |         123 / 2,100 |     464 / 3,220 |
| Reserve   | Ziegel     |                 111 / 1,250 |                  128 |                    13 / 253 |         123 / 2,100 |     463 / 3,220 |
| Follow-up | Prior Rust |                 299 / 2,500 |                  336 |                    40 / 513 |         272 / 4,295 |   1,036 / 6,651 |
| Follow-up | Ziegel     |                 278 / 2,500 |                  308 |                    37 / 513 |         272 / 4,295 |   1,034 / 6,651 |

Across the three samples, 62 corrected sentences became quiet and zero previously quiet sentences gained an alert. The follow-up lost two first-choice matches. Both versions matched 1,137 follow-up edits within five suggestions. The grammar results are unchanged. Reproducing only 6.3% of the follow-up grammar edits remains a substantial limitation.

## Other regression checks

The [multilingual challenge](challenge.md) uses different prose and human revisions. These are repeat measurements after reviewing test failures. They include an English mass noun and a German inflection that the first implementation accepted incorrectly. Small changes in ranking can vary between runs.

| Measure                                      | Prior Rust | Ziegel |
| -------------------------------------------- | ---------: | -----: |
| Alerts on 1,869 PUD sentences                |        567 |    547 |
| PUD exact first / 1,860 controlled typos     |      1,683 |  1,686 |
| Exact first / 842 human revisions            |        340 |    341 |
| Control flagged / 842 human revisions        |         79 |     77 |
| French control flagged / 353 human revisions |         36 |     37 |

In 200 LanguageTool grammar examples per language, Ziegel detected 21 English, 46 German and 37 French errors. Its first suggestions reproduced 9, 6 and 8 reference corrections respectively. Harper detected 50 English examples and reproduced 25. On JFLEG, Ziegel flagged 358 of 565 edited English sentences and 14 of 182 unchanged ones. Harper flagged 375 and 23 respectively. Sentence-level detection can credit an unrelated finding. The [authored cases](results.md) target specific supported patterns and give much higher scores than independent grammar examples.

## Latency when typing errors

The [standard benchmark](results.md) edits a number. The new [spelling benchmark](edits.ts) makes the checker rank fresh candidates. After building the release benchmark, run `bun edits.ts` here. Pass a saved benchmark executable as the first argument to measure an earlier revision. Each language starts with a warm 30-paragraph document. Two misspellings remain in paragraph 16 while each of 25 edits replaces the last sentence there with a different spelling example. No timings include dictionary loading or UI work.

| Language | Prior median (ms) | Ziegel median (ms) | Prior p95 (ms) | Ziegel p95 (ms) |
| -------- | ----------------: | -----------------: | -------------: | --------------: |
| English  |            119.54 |              41.28 |         135.51 |           60.20 |
| German   |            234.13 |              79.70 |         343.81 |          192.61 |
| French   |            562.66 |             214.75 |         834.25 |          288.04 |

These are single runs on Linux x64 with four logical CPUs. A session can now reuse ranked suggestions for the two unchanged words, while each new word still requires a lookup and ranking. French is particularly slow on a new misspelling. Keep checking off the UI thread and discard stale results after edits. Repeated year edits alone understate this cost.
