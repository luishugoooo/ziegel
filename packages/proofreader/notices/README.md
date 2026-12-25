# Language data credits

The setup script preserves the original dictionary files, license notices and source archives alongside the compiled `ZLEX` morphological lexicons. Paths below are relative to the generated `data/` directory.

- English spelling uses SCOWL by Kevin Atkinson and contributors, packaged as [dictionary-en 4.0.0](https://www.npmjs.com/package/dictionary-en/v/4.0.0) and [dictionary-en-gb 3.0.0](https://www.npmjs.com/package/dictionary-en-gb/v/3.0.0). Each directory includes the Hunspell dictionary and affix files and the full SCOWL/Ispell notices in `license`.
- German spelling uses [igerman98](https://www.j3e.de/ispell/igerman98/) by Björn Jacke and contributors, packaged as [dictionary-de 3.0.0](https://www.npmjs.com/package/dictionary-de/v/3.0.0). See `de/license`, `notices/GPL-2`, `notices/GPL-3` and `sources/igerman98-20161207.tar.bz2`.
- French spelling uses the Grammalecte/Dicollecte Hunspell dictionary packaged as [dictionary-fr 3.0.0](https://www.npmjs.com/package/dictionary-fr/v/3.0.0) under MPL-2.0. See `fr/license` and `notices/MPL-2.0`.
- English and German morphological lexicons (`en/lexicon.zlex.gz` and `de/lexicon.zlex.gz`) are compiled by `setup.ts` from LanguageTool 5.2 POS/morphology dumps (`sources/en.zip` and `sources/de.zip`, LGPL-2.1). See `notices/LGPL-2.1`.
- The French morphological lexicon and corpus frequency table (`fr/lexicon.zlex.gz`) are compiled by `setup.ts` from the [LanguageTool French POS dictionary](https://github.com/languagetool-org/french-pos-dict/tree/ff11b571918809d8ae39669a9c815c71c1d9fb6c) and Grammalecte v7.0 lexique (`sources/french-pos-dict.tar.gz`, MPL-2.0 / LGPL-2.1). See `notices/MPL-2.0` and `notices/LGPL-2.1`.
