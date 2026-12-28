#![cfg_attr(feature = "bundled", doc = include_str!("../README.md"))]
#![forbid(unsafe_code)]

#[cfg(feature = "bundled")]
mod disambig;
#[cfg(feature = "bundled")]
mod doc;
#[cfg(feature = "bundled")]
mod expr;
#[cfg(feature = "bundled")]
mod languages;
#[cfg(feature = "bundled")]
mod lexicon;
#[cfg(feature = "bundled")]
mod morph;
mod text;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ops::Range;
use std::sync::{Arc, Mutex, OnceLock};

#[cfg(feature = "bundled")]
pub use languages::Language;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use text::{lookup, segments};
use unicode_normalization::UnicodeNormalization;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    Spelling,
    Grammar,
    Repetition,
    Capitalization,
    Punctuation,
    Style,
}

/// A pack reports byte ranges local to the supplied passage. The core validates
/// them, resolves conflicts, filters preferences and maps offsets to the document.
#[derive(Debug, Clone)]
pub struct Finding {
    pub range: Range<usize>,
    pub rule: String,
    pub kind: Kind,
    pub message: String,
    pub suggestions: Vec<String>,
}

impl Finding {
    pub fn new(
        range: Range<usize>,
        rule: impl Into<String>,
        kind: Kind,
        message: impl Into<String>,
        suggestions: Vec<String>,
    ) -> Self {
        Self {
            range,
            rule: rule.into(),
            kind,
            message: message.into(),
            suggestions,
        }
    }
}

/// Bounded, per-document memoization for expensive spelling lookups.
/// Keys must include case and any other inputs to the suggestion ranking.
/// Context, ranges and user preferences stay outside the cache.
#[derive(Default)]
pub struct SuggestionCache {
    entries: Mutex<HashMap<String, Arc<OnceLock<Vec<String>>>>>,
}

impl SuggestionCache {
    pub fn get_or_compute(&self, word: &str, compute: impl FnOnce() -> Vec<String>) -> Vec<String> {
        const CAPACITY: usize = 256;
        let slot = {
            let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(slot) = entries.get(word) {
                Arc::clone(slot)
            } else {
                if entries.len() >= CAPACITY {
                    entries.clear();
                }
                Arc::clone(entries.entry(word.to_owned()).or_default())
            }
        };
        // Different words can be ranked concurrently by paragraph workers.
        slot.get_or_init(compute).clone()
    }
}

/// Implement this trait to add a language without changing the engine.
pub trait LanguagePack: Send + Sync {
    fn tag(&self) -> &str;
    fn analyze(&self, passage: &str, findings: &mut Vec<Finding>);
    /// Override for context-independent word suggestions that can be reused
    /// after a passage changes. Existing packs need only implement `analyze`.
    fn analyze_cached(
        &self,
        passage: &str,
        findings: &mut Vec<Finding>,
        _suggestions: &SuggestionCache,
    ) {
        self.analyze(passage, findings);
    }
    fn in_vocabulary(&self, word: &str, vocabulary: &Vocabulary) -> bool {
        vocabulary.contains(word)
    }
    fn allows_repetition(&self, _lowercase: &str) -> bool {
        false
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Diagnostic {
    pub language: String,
    pub rule: String,
    pub kind: Kind,
    pub message: String,
    pub bytes: Range<usize>,
    pub utf16: Range<usize>,
    pub original: String,
    pub suggestions: Vec<String>,
}

impl Diagnostic {
    /// Apply one suggestion only if the marked text still matches.
    pub fn apply(&self, document: &mut String, index: usize) -> bool {
        let Some(replacement) = self.suggestions.get(index) else {
            return false;
        };
        if document.get(self.bytes.clone()) != Some(self.original.as_str()) {
            return false;
        }
        document.replace_range(self.bytes.clone(), replacement);
        true
    }
}

#[derive(Clone, Debug)]
pub struct Options {
    /// Opt in to stylistic advice separately from corrections.
    pub style: bool,
    pub disabled_kinds: HashSet<Kind>,
    pub disabled_rules: HashSet<String>,
    pub max_suggestions: usize,
    /// Suppress issues being edited, including at the end of a word.
    pub cursor: Option<usize>,
    pub vocabulary: Vocabulary,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            style: false,
            disabled_kinds: HashSet::new(),
            disabled_rules: HashSet::new(),
            max_suggestions: 5,
            cursor: None,
            vocabulary: Vocabulary::default(),
        }
    }
}

#[derive(Default, Debug, Clone)]
pub struct Vocabulary {
    words: Arc<HashSet<String>>,
    parent: Option<Arc<Vocabulary>>,
}

impl Vocabulary {
    pub fn with_parent(parent: Arc<Vocabulary>) -> Self {
        Self {
            words: Arc::new(HashSet::new()),
            parent: Some(parent),
        }
    }

    /// Combine a cached base vocabulary with a cached overlay in O(1) without
    /// cloning or re-hashing either set.
    pub fn layered(parent: Arc<Vocabulary>, overlay: Arc<Vocabulary>) -> Self {
        debug_assert!(overlay.parent.is_none());
        Self {
            words: Arc::clone(&overlay.words),
            parent: Some(parent),
        }
    }

    pub fn insert(&mut self, word: &str) {
        Arc::make_mut(&mut self.words).insert(lookup(word.trim()));
    }

    pub fn remove(&mut self, word: &str) -> bool {
        Arc::make_mut(&mut self.words).remove(&lookup(word.trim()))
    }

    pub fn is_empty(&self) -> bool {
        self.words.is_empty() && self.parent.as_ref().is_none_or(|p| p.is_empty())
    }

    pub fn contains(&self, word: &str) -> bool {
        if self.is_empty() {
            return false;
        }
        let normalized = lookup(word);
        self.contains_normalized(&normalized)
    }

    fn contains_normalized(&self, normalized: &str) -> bool {
        self.words.contains(normalized)
            || self
                .parent
                .as_ref()
                .is_some_and(|parent| parent.contains_normalized(normalized))
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("unsupported language {0}")]
    UnsupportedLanguage(String),
    #[error("invalid, overlapping or out-of-order prose range {0:?}")]
    InvalidRange(Range<usize>),
    #[error("failed to load {path}: {reason}")]
    Load {
        path: std::path::PathBuf,
        reason: String,
    },
}

/// Reuse a proofreader across edits. Loading a language reads only local files.
/// `Proofreader` is `Send + Sync` and safe to share across worker threads.
#[derive(Clone)]
pub struct Proofreader {
    pack: Arc<dyn LanguagePack>,
}

impl Proofreader {
    pub fn new(pack: impl LanguagePack + 'static) -> Self {
        Self {
            pack: Arc::new(pack),
        }
    }

    pub fn language(&self) -> &str {
        self.pack.tag()
    }

    pub fn check(&self, document: &str, options: &Options) -> Vec<Diagnostic> {
        self.session().check(document, options)
    }

    pub fn check_spans(
        &self,
        document: &str,
        spans: &[Range<usize>],
        options: &Options,
    ) -> Result<Vec<Diagnostic>, Error> {
        self.session().check_spans(document, spans, options)
    }

    /// One session per open document. Drop it to forget cached prose.
    pub fn session(&self) -> Session {
        Session {
            reader: self.clone(),
            cache: Default::default(),
            suggestions: Default::default(),
        }
    }

    fn analyze(&self, text: &str, suggestions: &SuggestionCache) -> Vec<Finding> {
        let mut findings = text::analyze(self.pack.as_ref(), text, suggestions);
        findings.retain(|f| !f.range.is_empty() && text.get(f.range.clone()).is_some());
        // Stable ordering gives the pack's specific corrections precedence over
        // spelling guesses, even if the spelling range starts earlier.
        findings.sort_by_key(|f| match f.kind {
            Kind::Repetition => 0,
            Kind::Grammar => 1,
            Kind::Capitalization | Kind::Punctuation => 2,
            Kind::Spelling => 3,
            Kind::Style => 4,
        });
        findings
    }
}

pub struct Session {
    reader: Proofreader,
    cache: HashMap<String, Vec<Finding>>,
    suggestions: SuggestionCache,
}

impl Session {
    pub fn check(&mut self, document: &str, options: &Options) -> Vec<Diagnostic> {
        let whole = 0..document.len();
        self.check_spans(document, std::slice::from_ref(&whole), options)
            .expect("whole document is a valid range")
    }

    /// Forget all prose and spelling suggestions while keeping the pack loaded.
    pub fn clear(&mut self) {
        self.cache.clear();
        self.suggestions = SuggestionCache::default();
    }

    /// Only the specified prose is checked. No rule can span a gap such as
    /// a citation, Markdown code block or Typst equation.
    pub fn check_spans(
        &mut self,
        document: &str,
        spans: &[Range<usize>],
        options: &Options,
    ) -> Result<Vec<Diagnostic>, Error> {
        let mut end = 0;
        for span in spans {
            if span.start < end || document.get(span.clone()).is_none() {
                return Err(Error::InvalidRange(span.clone()));
            }
            end = span.end;
        }

        // Gather all passages first so cold multi-paragraph documents can be analyzed in parallel.
        let mut ordered: Vec<(usize, &str)> = Vec::new();
        let mut next: HashMap<String, Vec<Finding>> = HashMap::new();
        let mut uncached: Vec<&str> = Vec::new();
        let mut seen_uncached: HashSet<&str> = HashSet::new();

        for span in spans {
            for (relative, text) in segments(&document[span.clone()]) {
                let base = span.start + relative;
                ordered.push((base, text));
                if !next.contains_key(text) {
                    if let Some(cached) = self.cache.remove(text) {
                        next.insert(text.to_owned(), cached);
                    } else if seen_uncached.insert(text) {
                        uncached.push(text);
                    }
                }
            }
        }

        if uncached.len() >= 4 {
            let computed: Vec<(String, Vec<Finding>)> = uncached
                .par_iter()
                .map(|&text| {
                    (
                        text.to_owned(),
                        self.reader.analyze(text, &self.suggestions),
                    )
                })
                .collect();
            for (key, findings) in computed {
                next.insert(key, findings);
            }
        } else {
            for text in uncached {
                next.insert(
                    text.to_owned(),
                    self.reader.analyze(text, &self.suggestions),
                );
            }
        }

        let mut results = Vec::new();
        let mut byte = 0;
        let mut utf16 = 0;
        for (base, text) in ordered {
            for finding in select(
                &document[..base],
                text,
                &next[text],
                options,
                self.reader.pack.as_ref(),
            ) {
                let bytes = base + finding.range.start..base + finding.range.end;
                let original = &document[bytes.clone()];
                utf16 += document[byte..bytes.start].encode_utf16().count();
                byte = bytes.start;
                let mut suggestions = Vec::new();
                for s in &finding.suggestions {
                    if suggestions.len() >= options.max_suggestions {
                        break;
                    }
                    if !s.nfc().eq(original.nfc()) && !suggestions.contains(s) {
                        suggestions.push(s.clone())
                    }
                }
                results.push(Diagnostic {
                    language: self.reader.language().to_owned(),
                    rule: finding.rule.clone(),
                    kind: finding.kind,
                    message: finding.message.clone(),
                    bytes,
                    utf16: utf16..utf16 + original.encode_utf16().count(),
                    original: original.to_owned(),
                    suggestions,
                });
            }
        }
        self.cache = next;
        Ok(results)
    }
}

fn is_word_body_char(ch: char) -> bool {
    ch.is_alphabetic() || matches!(ch as u32, 0x0300..=0x036F)
}

fn enclosing_word_range(text: &str, range: Range<usize>) -> Range<usize> {
    let mut start = range.start;
    while let Some(ch) = text[..start].chars().next_back() {
        let prev = start - ch.len_utf8();
        if is_word_body_char(ch)
            || (matches!(ch, '-' | '\'' | '’')
                && text[..prev]
                    .chars()
                    .next_back()
                    .is_some_and(is_word_body_char))
        {
            start = prev;
        } else {
            break;
        }
    }
    let mut end = range.end;
    while let Some(ch) = text[end..].chars().next() {
        let next = end + ch.len_utf8();
        if is_word_body_char(ch)
            || (matches!(ch, '-' | '\'' | '’')
                && text[next..].chars().next().is_some_and(is_word_body_char))
        {
            end = next;
        } else {
            break;
        }
    }
    start..end
}

fn in_vocabulary_with_context(
    pack: &dyn LanguagePack,
    text: &str,
    range: Range<usize>,
    vocabulary: &Vocabulary,
) -> bool {
    if vocabulary.is_empty() {
        return false;
    }
    if pack.in_vocabulary(&text[range.clone()], vocabulary) {
        return true;
    }
    let enclosing = enclosing_word_range(text, range.clone());
    enclosing != range && pack.in_vocabulary(&text[enclosing], vocabulary)
}

fn select<'a>(
    prefix: &str,
    text: &str,
    findings: &'a [Finding],
    options: &Options,
    pack: &dyn LanguagePack,
) -> impl Iterator<Item = &'a Finding> {
    let base = prefix.len();
    let mut selected = BTreeMap::<usize, &Finding>::new();
    for f in findings {
        // An inline reference or a colon/semicolon-introduced list can split a
        // sentence across passages or paragraphs. Suppress initial casing advice
        // on continuations and list items before resolving overlaps.
        if f.rule == "sentence-case"
            && text[..f.range.start].trim().is_empty()
            && !prefix.trim_end().is_empty()
            && ((!prefix.ends_with("\n\n") && !prefix.ends_with("\r\n\r\n"))
                || prefix.trim_end().ends_with([':', ';', ',', '—', '–']))
        {
            continue;
        }
        if (f.kind == Kind::Style && !options.style)
            || options.disabled_kinds.contains(&f.kind)
            || options.disabled_rules.contains(&f.rule)
            || options
                .cursor
                .is_some_and(|p| (base + f.range.start..=base + f.range.end).contains(&p))
            || (matches!(f.kind, Kind::Spelling | Kind::Capitalization)
                && in_vocabulary_with_context(pack, text, f.range.clone(), &options.vocabulary))
        {
            continue;
        }
        // Already selected ranges are disjoint, so only one predecessor matters.
        if selected
            .range(..f.range.end)
            .next_back()
            .is_some_and(|(_, prev)| prev.range.end > f.range.start)
        {
            continue;
        }
        selected.insert(f.range.start, f);
    }
    selected.into_values()
}

/// Convert sorted, non-overlapping editor ranges to Rust byte ranges in one
/// pass. A position inside a UTF-16 surrogate pair is an invalid boundary.
/// Convert an editor cursor by passing a single empty range at that position.
pub fn utf16_to_bytes(document: &str, ranges: &[Range<usize>]) -> Result<Vec<Range<usize>>, Error> {
    let mut chars = document.chars();
    let mut byte = 0;
    let mut unit = 0;
    let mut boundary = |target: usize| {
        while unit < target {
            let c = chars.next()?;
            byte += c.len_utf8();
            unit += c.len_utf16();
        }
        (unit == target).then_some(byte)
    };
    ranges
        .iter()
        .map(|range| {
            let invalid = || Error::InvalidRange(range.clone());
            let start = boundary(range.start).ok_or_else(invalid)?;
            let end = boundary(range.end).ok_or_else(invalid)?;
            Ok(start..end)
        })
        .collect()
}
