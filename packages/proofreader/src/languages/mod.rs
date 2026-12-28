//! Unified language pack wiring for English (US/GB), German, and French using
//! our in-house `Document`, `Lexicon`, `disambig`, `Linter` pipeline and
//! `spellbook` spellchecker.

mod academic;
mod english;
mod french;
mod german;
mod spelling;
mod typography;

use crate::disambig;
use crate::doc::{Document, TokenizerMode};
use crate::expr::Linter;
use crate::languages::spelling::SpellingMode;
use crate::lexicon::Lexicon;
use crate::{Error, Finding, LanguagePack, Proofreader};
use std::path::Path;
use std::str::FromStr;

#[derive(Debug, Copy, Clone, PartialEq, Eq, Hash)]
pub enum Language {
    EnglishUs,
    EnglishGb,
    French,
    German,
}

impl FromStr for Language {
    type Err = Error;
    fn from_str(tag: &str) -> Result<Self, Self::Err> {
        match tag.trim().replace('_', "-").to_ascii_lowercase().as_str() {
            "en" | "en-us" => Ok(Self::EnglishUs),
            "en-gb" => Ok(Self::EnglishGb),
            "fr" | "fr-fr" => Ok(Self::French),
            "de" | "de-de" => Ok(Self::German),
            _ => Err(Error::UnsupportedLanguage(tag.to_owned())),
        }
    }
}

impl Language {
    pub const ALL: [Self; 4] = [Self::German, Self::EnglishGb, Self::EnglishUs, Self::French];

    pub fn tag(self) -> &'static str {
        match self {
            Self::EnglishUs => "en-US",
            Self::EnglishGb => "en-GB",
            Self::German => "de-DE",
            Self::French => "fr-FR",
        }
    }
}

impl Proofreader {
    /// Load one language from a trusted directory prepared by `setup.ts`.
    pub fn load(data: impl AsRef<Path>, language: Language) -> Result<Self, Error> {
        let root = data.as_ref();
        let (lex_dir, dict_dir, tok_mode, spell_mode, linters) = match language {
            Language::EnglishUs => (
                "en",
                "en",
                TokenizerMode::English,
                SpellingMode::English,
                english::linters(),
            ),
            Language::EnglishGb => (
                "en",
                "en-gb",
                TokenizerMode::English,
                SpellingMode::English,
                english::linters(),
            ),
            Language::German => (
                "de",
                "de",
                TokenizerMode::German,
                SpellingMode::German,
                german::linters(),
            ),
            Language::French => (
                "fr",
                "fr",
                TokenizerMode::French,
                SpellingMode::French,
                french::linters(),
            ),
        };
        let dictionary = spelling::load(&root.join(dict_dir))?;
        let lexicon = Lexicon::load(&root.join(lex_dir).join("lexicon.zlex.gz"))?;
        Ok(Proofreader::new(BuiltInPack {
            language,
            tok_mode,
            spell_mode,
            dictionary,
            lexicon,
            linters,
        }))
    }
}

struct BuiltInPack {
    language: Language,
    tok_mode: TokenizerMode,
    spell_mode: SpellingMode,
    dictionary: spellbook::Dictionary,
    lexicon: Lexicon,
    linters: Vec<Box<dyn Linter>>,
}

impl LanguagePack for BuiltInPack {
    fn tag(&self) -> &str {
        self.language.tag()
    }

    fn in_vocabulary(&self, word: &str, vocabulary: &crate::Vocabulary) -> bool {
        if vocabulary.contains(word) {
            return true;
        }
        if self.tok_mode == TokenizerMode::English
            && crate::text::lookup(word)
                .strip_suffix("'s")
                .is_some_and(|stem| vocabulary.contains(stem))
        {
            return true;
        }
        if self.tok_mode == TokenizerMode::French
            && let Some(stem) = spelling::strip_french_elision_stem(word)
            && vocabulary.contains(stem)
        {
            return true;
        }
        false
    }

    fn allows_repetition(&self, word: &str) -> bool {
        match self.tok_mode {
            TokenizerMode::German => matches!(
                word,
                "die" | "der" | "das" | "den" | "dem" | "sie" | "ihr" | "zu"
            ),
            TokenizerMode::French => matches!(word, "nous" | "vous" | "en" | "le" | "très"),
            TokenizerMode::English => {
                matches!(word, "that" | "had" | "is" | "her" | "his" | "very" | "so")
            }
        }
    }

    fn analyze(&self, text: &str, out: &mut Vec<Finding>) {
        self.analyze_cached(text, out, &crate::SuggestionCache::default());
    }

    fn analyze_cached(
        &self,
        text: &str,
        out: &mut Vec<Finding>,
        suggestions: &crate::SuggestionCache,
    ) {
        typography::check(text, self.spell_mode, out);
        spelling::check(
            &self.dictionary,
            &self.lexicon,
            text,
            self.spell_mode,
            out,
            suggestions,
        );
        let mut doc = Document::analyze(text, &self.lexicon, self.tok_mode);
        disambig::disambiguate(&mut doc, self.tok_mode);
        for linter in &self.linters {
            linter.lint(&doc, out);
        }
    }
}
