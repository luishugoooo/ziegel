//! Language-aware punctuation spacing and sentence capitalization checks.

use crate::expr::capitalize;
use crate::languages::spelling::{self, SpellingMode};
use crate::{Finding, Kind, text::WORD};
use regex::Regex;
use std::sync::LazyLock;

static SPACING: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r" {2,}| +[,.;:!?]|[,;:]\p{L}").unwrap());

pub fn check(text: &str, mode: SpellingMode, out: &mut Vec<Finding>) {
    for m in SPACING.find_iter(text) {
        let raw = m.as_str();
        let before = &text[..m.start()];
        let after = &text[m.end()..];
        if !before.ends_with(char::is_alphanumeric) {
            continue;
        }
        let (range, replacement) = if raw.ends_with(' ') {
            if !after.starts_with(char::is_alphanumeric) {
                continue;
            }
            (m.range(), " ".to_owned())
        } else if raw.starts_with(' ') {
            let punct = raw.trim_start();
            // Allow ellipses (` ...`) and French space before `;`, `:`, `!`, `?`.
            if punct == "." && after.starts_with('.') {
                continue;
            }
            if mode == SpellingMode::French && matches!(punct, ";" | ":" | "!" | "?") {
                continue;
            }
            (m.range(), punct.to_owned())
        } else {
            // Allow German gender colon (`Vertreter:innen`, `Leser:in`).
            if mode == SpellingMode::German
                && raw.starts_with(':')
                && raw.ends_with('i')
                && after.starts_with('n')
            {
                continue;
            }
            (m.start()..m.start() + 1, format!("{} ", &raw[..1]))
        };
        let message = match mode {
            SpellingMode::German => "Leerzeichen prüfen.",
            SpellingMode::French => "Vérifiez l’espacement autour de la ponctuation.",
            SpellingMode::English => "Check the spacing.",
        };
        out.push(Finding::new(
            range,
            "spacing",
            Kind::Punctuation,
            message,
            vec![replacement],
        ));
    }

    let mut previous = None;
    for word in WORD.find_iter(text) {
        let starts_sentence = match previous {
            Some((start, end)) => {
                let between: &str = &text[end..word.start()];
                // Guard inline series questions like "why? and how?" where `?`/`!` is followed by a conjunction.
                let inline_series_q = matches!(between.trim(), "?" | "!")
                    && matches!(word.as_str(), "and" | "or" | "und" | "oder" | "et" | "ou");
                let prev_word = &text[start..end];
                let roman_ordinal = matches!(
                    prev_word,
                    "II" | "III"
                        | "IV"
                        | "VI"
                        | "VII"
                        | "VIII"
                        | "IX"
                        | "XI"
                        | "XII"
                        | "XIII"
                        | "XIV"
                        | "XV"
                        | "XVI"
                        | "XVII"
                        | "XVIII"
                        | "XIX"
                        | "XX"
                        | "XXI"
                ) || (matches!(prev_word, "I" | "V" | "X")
                    && text[..start]
                        .trim_end()
                        .rsplit(|c: char| !c.is_alphabetic())
                        .next()
                        .is_some_and(|w| w.len() >= 2 && w.starts_with(char::is_uppercase)));
                matches!(between.trim(), "." | "!" | "?")
                    && !inline_series_q
                    && !roman_ordinal
                    && between.ends_with(char::is_whitespace)
                    && !spelling::abbreviation(text, start, end)
            }
            None => {
                text[..word.start()].trim().is_empty() && text.trim_end().ends_with(['.', '!', '?'])
            }
        };
        if starts_sentence
            && word.as_str().starts_with(char::is_lowercase)
            && !spelling::skip(word.as_str())
        {
            let message = match mode {
                SpellingMode::German => "Sätze beginnen mit einem Großbuchstaben.",
                SpellingMode::French => "Une phrase commence par une majuscule.",
                SpellingMode::English => "Capitalize the first word of the sentence.",
            };
            out.push(Finding::new(
                word.range(),
                "sentence-case",
                Kind::Capitalization,
                message,
                vec![capitalize(word.as_str())],
            ));
        }
        previous = Some((word.start(), word.end()));
    }
}
