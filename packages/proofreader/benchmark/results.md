# Proofreading comparison

Measured on linux x64, 4 logical CPUs (AMD EPYC-Rome Processor). Harper 3.2.0, Electron 45.8.2. Electron dictionaries were en-US-10-2.bdic, de-DE-3-0.bdic, fr-FR-3-0.bdic.

## Quality

Counts on 100 paired examples plus 30 multi-sentence clean academic stress paragraphs per language. Lower is better for Clean FP and Stress FP. All other columns reward higher counts.

| Language | Checker           | Spelling /30 | Grammar /55 | Mechanics /15 | Detected /100 | First fix /100 | Top 5 /100 | Clean FP /100 | Stress FP /30 |
| -------- | ----------------- | -----------: | ----------: | ------------: | ------------: | -------------: | ---------: | ------------: | ------------: |
| en-US    | Ziegel (in-house) |           30 |          54 |            15 |            99 |             99 |         99 |             0 |             0 |
| en-US    | Ziegel (legacy)   |           30 |          30 |            15 |            75 |             75 |         75 |             1 |             5 |
| en-US    | Harper            |           30 |          28 |            13 |            71 |             71 |         71 |             1 |             4 |
| en-US    | Electron          |           30 |           0 |             4 |            34 |             34 |         34 |             1 |             7 |
| de-DE    | Ziegel (in-house) |           30 |          55 |            15 |           100 |            100 |        100 |             0 |             1 |
| de-DE    | Ziegel (legacy)   |           30 |          26 |            15 |            71 |             67 |         70 |             0 |             3 |
| de-DE    | Electron          |           30 |           0 |             7 |            37 |             34 |         35 |             2 |             5 |
| fr-FR    | Ziegel (in-house) |           30 |          55 |            15 |           100 |             99 |         99 |             0 |             0 |
| fr-FR    | Ziegel (legacy)   |           30 |          53 |            15 |            98 |             87 |         97 |             0 |             3 |
| fr-FR    | Electron          |           30 |           0 |             4 |            34 |             28 |         31 |             0 |             2 |

## Latency in milliseconds

Each document contains 30 academic paragraphs (691–796 words). Medians use 11 scans with fresh document caches and 25 year changes with persistent caches. See [edits with fresh typos](academic.md#latency-when-typing-errors) for the cost of ranking new suggestions. Electron defers spelling suggestions until the menu opens.

| Language | Checker           | Words | Load ms | Full median | Edit median | Edit p95 |
| -------- | ----------------- | ----: | ------: | ----------: | ----------: | -------: |
| en-US    | Ziegel (in-house) |   796 |   120.5 |       51.89 |        0.12 |     0.16 |
| en-US    | Ziegel (legacy)   |   796 |   725.1 |      490.86 |        6.92 |     8.51 |
| en-US    | Harper            |   796 |  1460.2 |      252.28 |       64.57 |    71.53 |
| en-US    | Electron          |   796 |       — |       27.60 |        2.60 |     3.70 |
| de-DE    | Ziegel (in-house) |   691 |   467.3 |      168.56 |        2.14 |     2.55 |
| de-DE    | Ziegel (legacy)   |   691 |   932.8 |      563.09 |        7.44 |     8.76 |
| de-DE    | Electron          |   691 |       — |       20.50 |        2.50 |     3.30 |
| fr-FR    | Ziegel (in-house) |   773 |   399.9 |      284.58 |        2.96 |     3.53 |
| fr-FR    | Ziegel (legacy)   |   773 |   840.1 |      461.00 |       15.53 |    26.26 |
| fr-FR    | Electron          |   773 |       — |       43.20 |        2.70 |     3.60 |

See [method](README.md), [paired cases](cases.txt), and [clean stress paragraphs](stress.txt).
