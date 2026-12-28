# Language data credits

The setup script preserves the original dictionary files and license notices alongside the compiled `ZLEX` morphological lexicons. Paths below are relative to the generated `data/` directory.

In source checkouts, downloaded upstream source archives are stored under `data/sources/`. Packaged desktop releases omit those large archives and instead ship `SOURCES.txt` pointing to the matching `proofreader-sources.tar.gz` (with `SHA256SUMS`) published alongside each official GitHub release at https://github.com/luishugoooo/ziegel/releases.

- English spelling uses SCOWL by Kevin Atkinson and contributors, packaged as [dictionary-en 4.0.0](https://www.npmjs.com/package/dictionary-en/v/4.0.0) and [dictionary-en-gb 3.0.0](https://www.npmjs.com/package/dictionary-en-gb/v/3.0.0). Each directory includes the Hunspell dictionary and affix files and the full SCOWL/Ispell notices in `license`.
- German spelling uses [igerman98](https://www.j3e.de/ispell/igerman98/) by Björn Jacke and contributors, packaged as [dictionary-de 3.0.0](https://www.npmjs.com/package/dictionary-de/v/3.0.0). See `de/license`, `notices/GPL-2`, `notices/GPL-3`, and `../SOURCES.txt` (`igerman98-20161207.tar.bz2` in `proofreader-sources.tar.gz`).
- French spelling uses the Grammalecte/Dicollecte Hunspell dictionary packaged as [dictionary-fr 3.0.0](https://www.npmjs.com/package/dictionary-fr/v/3.0.0) under MPL-2.0. See `fr/license` and `notices/MPL-2.0`.
- English and German morphological lexicons (`en/lexicon.zlex.gz` and `de/lexicon.zlex.gz`) are compiled by `setup.ts` from LanguageTool 5.2 POS/morphology dumps (`en.zip` and `de.zip` in `proofreader-sources.tar.gz`, LGPL-2.1). See `notices/LGPL-2.1` and `../SOURCES.txt`.
- The French morphological lexicon and corpus frequency table (`fr/lexicon.zlex.gz`) are compiled by `setup.ts` from the [LanguageTool French POS dictionary](https://github.com/languagetool-org/french-pos-dict/tree/ff11b571918809d8ae39669a9c815c71c1d9fb6c) and Grammalecte v7.0 lexique (`french-pos-dict.tar.gz` in `proofreader-sources.tar.gz`, MPL-2.0 / LGPL-2.1). See `notices/MPL-2.0`, `notices/LGPL-2.1`, and `../SOURCES.txt`.
