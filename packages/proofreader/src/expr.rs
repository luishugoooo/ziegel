//! Composable linter trait and sentence/casing helpers.

use crate::Finding;
use crate::doc::{Document, Sentence, Token};

/// A modular grammar, punctuation, or style linter over a parsed `Document`.
pub(crate) trait Linter: Send + Sync {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>);
}

/// Run a sentence-level callback over every sentence in a `Document`.
pub(crate) fn for_each_sentence(doc: &Document<'_>, mut f: impl FnMut(&Sentence, &[Token])) {
    for sent in &doc.sentences {
        f(sent, doc.sentence_tokens(sent));
    }
}

/// Preserve sentence-initial / title capitalization on a replacement string.
pub(crate) fn match_case(source: &str, replacement: &str) -> String {
    if source.starts_with(char::is_uppercase) {
        capitalize(replacement)
    } else {
        replacement.to_owned()
    }
}

pub(crate) fn capitalize(word: &str) -> String {
    let mut chars = word.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    format!("{}{}", first.to_uppercase(), chars.as_str())
}
