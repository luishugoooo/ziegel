use crate::{Finding, Kind, LanguagePack};
use regex::Regex;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

pub(crate) fn lookup(word: &str) -> String {
    word.nfc()
        .collect::<String>()
        .replace('’', "'")
        .to_lowercase()
}

pub(crate) static WORD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\p{L}[\p{L}\p{M}]*(?:['’\-]\p{L}[\p{L}\p{M}]*)*").unwrap());

// Cut at paragraph breaks and opaque references. Never mask with a different
// number of bytes, or join prose from opposite sides of a citation.
static BREAK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?ix) \r?\n[\t\ ]*\r?\n | (?:https?://|www\.|doi:|10\.\d{4,9}/)\S+ |
        [\w.+-]+\\@[\w-]+(?:\.[\w-]+)+ | [\w.+-]*@[\w.:-]+ | \b\w*_\w*\b | [^\s]{128,}",
    )
    .unwrap()
});

pub(crate) fn segments(text: &str) -> Vec<(usize, &str)> {
    let mut out = Vec::new();
    let mut start = 0;
    for end in BREAK
        .find_iter(text)
        .map(|m| m.range())
        .chain(std::iter::once(text.len()..text.len()))
    {
        let passage = &text[start..end.start];
        if !passage.trim().is_empty() {
            out.push((start, passage));
        }
        start = end.end;
    }
    out
}

pub(crate) fn is_alphanumeric_fragment(text: &str, start: usize, end: usize) -> bool {
    let char_before = text[..start].chars().next_back();
    let char_after = text[end..].chars().next();
    char_before.is_some_and(|c| c.is_numeric() || c == '_')
        || char_after.is_some_and(|c| c.is_numeric() || c == '_')
}

pub(crate) fn shared_rules(text: &str, pack: &dyn LanguagePack, out: &mut Vec<Finding>) {
    let mut words = WORD.find_iter(text).peekable();
    while let Some(first) = words.next() {
        if is_alphanumeric_fragment(text, first.start(), first.end()) {
            continue;
        }
        let lower = lookup(first.as_str());
        if lower.chars().count() < 2 || pack.allows_repetition(&lower) {
            continue;
        }
        let mut end = first.end();
        while let Some(next) = words.peek() {
            if is_alphanumeric_fragment(text, next.start(), next.end())
                || !text[end..next.start()].chars().all(char::is_whitespace)
                || lookup(next.as_str()) != lower
            {
                break;
            }
            end = next.end();
            words.next();
        }
        if end > first.end() {
            out.push(Finding::new(
                first.start()..end,
                "core.repeated-word",
                Kind::Repetition,
                "Repeated word",
                vec![first.as_str().to_owned()],
            ));
        }
    }
}

/// Supply NFC to the dictionaries and taggers. Map only whole graphemes back
/// to the user's text. A replacement must never leave a combining mark behind.
pub(crate) fn analyze(
    pack: &dyn LanguagePack,
    raw: &str,
    suggestions: &crate::SuggestionCache,
) -> Vec<Finding> {
    use unicode_segmentation::UnicodeSegmentation;
    let mut findings = Vec::new();
    if unicode_normalization::is_nfc(raw) {
        shared_rules(raw, pack, &mut findings);
        pack.analyze_cached(raw, &mut findings, suggestions);
    } else {
        let mut normalized = String::new();
        let mut offsets = std::collections::HashMap::new();
        for (byte, cluster) in raw.grapheme_indices(true) {
            offsets.insert(normalized.len(), byte);
            normalized.extend(cluster.nfc());
        }
        offsets.insert(normalized.len(), raw.len());
        shared_rules(&normalized, pack, &mut findings);
        pack.analyze_cached(&normalized, &mut findings, suggestions);
        findings.retain_mut(|f| {
            let (Some(&start), Some(&end)) =
                (offsets.get(&f.range.start), offsets.get(&f.range.end))
            else {
                return false;
            };
            f.range = start..end;
            true
        });
    }
    findings
}
