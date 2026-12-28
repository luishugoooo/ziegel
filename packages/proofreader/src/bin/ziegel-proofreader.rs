#![forbid(unsafe_code)]

//! Persistent NDJSON sidecar process for Ziegel desktop proofreading.
//!
//! Reads one JSON request per line from stdin and writes one JSON response per
//! line to stdout. Keeps loaded language packs and bounded per-document
//! sessions warm across edits.

use std::collections::{HashMap, HashSet};
use std::env;
use std::io::{self, BufRead, BufWriter, Write};
use std::ops::Range;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use unicode_segmentation::UnicodeSegmentation;
use ziegel_proofreader::{
    Diagnostic, Kind, Language, Options, Proofreader, Session, Vocabulary, utf16_to_bytes,
};

const MAX_SESSIONS: usize = 16;
const MAX_DOC_VOCABULARIES: usize = 64;
const FULL_SCAN_MAX_BYTES: usize = 16_384;
const SAMPLE_WINDOWS: usize = 8;
const SAMPLE_WINDOW_BYTES: usize = 2_048;

#[derive(Deserialize)]
struct Envelope {
    id: u64,
    #[serde(flatten)]
    request: Request,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Request {
    Ping,
    SetVocabulary {
        #[serde(default, rename = "docId")]
        doc_id: Option<String>,
        #[serde(default)]
        words: Vec<String>,
    },
    Check(Box<CheckRequest>),
    Close {
        #[serde(rename = "docId")]
        doc_id: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckRequest {
    #[serde(default)]
    doc_id: String,
    #[serde(default)]
    language: Option<String>,
    #[serde(default)]
    languages: Vec<String>,
    text: String,
    #[serde(default)]
    spans: Option<Vec<[usize; 2]>>,
    #[serde(default)]
    cursor_utf16: Option<usize>,
    #[serde(default)]
    style: bool,
    #[serde(default)]
    vocabulary: Option<Vec<String>>,
    #[serde(default)]
    disabled_kinds: Vec<Kind>,
    #[serde(default)]
    disabled_rules: Vec<String>,
    #[serde(default)]
    max_suggestions: Option<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireDiagnostic {
    language: String,
    rule: String,
    kind: Kind,
    message: String,
    from: usize,
    to: usize,
    word: String,
    suggestions: Vec<String>,
}

impl From<Diagnostic> for WireDiagnostic {
    fn from(d: Diagnostic) -> Self {
        Self {
            language: d.language,
            rule: d.rule,
            kind: d.kind,
            message: d.message,
            from: d.utf16.start,
            to: d.utf16.end,
            word: d.original,
            suggestions: d.suggestions,
        }
    }
}

#[derive(Serialize)]
#[serde(untagged)]
enum Response {
    Ping {
        id: u64,
        ok: bool,
        languages: Vec<&'static str>,
    },
    Check {
        id: u64,
        ok: bool,
        language: &'static str,
        diagnostics: Vec<WireDiagnostic>,
    },
    Ack {
        id: u64,
        ok: bool,
    },
    Err {
        id: u64,
        ok: bool,
        error: String,
    },
}

struct CachedSession {
    language: Language,
    session: Session,
    last_used: u64,
}

struct CachedVocabulary {
    vocabulary: Arc<Vocabulary>,
    last_used: u64,
}

struct Server {
    data_dir: PathBuf,
    readers: HashMap<Language, Proofreader>,
    sessions: HashMap<String, CachedSession>,
    global_vocabulary: Arc<Vocabulary>,
    doc_vocabularies: HashMap<String, CachedVocabulary>,
    tick: u64,
}

fn build_vocabulary(words: &[String]) -> Arc<Vocabulary> {
    let mut vocabulary = Vocabulary::default();
    for word in words {
        if !word.trim().is_empty() {
            vocabulary.insert(word);
        }
    }
    Arc::new(vocabulary)
}

impl Server {
    fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            readers: HashMap::new(),
            sessions: HashMap::new(),
            global_vocabulary: Arc::new(Vocabulary::default()),
            doc_vocabularies: HashMap::new(),
            tick: 0,
        }
    }

    fn reader(&mut self, language: Language) -> Result<Proofreader, String> {
        if let Some(existing) = self.readers.get(&language) {
            return Ok(existing.clone());
        }
        let loaded = Proofreader::load(&self.data_dir, language).map_err(|e| e.to_string())?;
        self.readers.insert(language, loaded.clone());
        Ok(loaded)
    }

    fn evict_if_needed(&mut self, keep_doc_id: &str) {
        while self.sessions.len() >= MAX_SESSIONS {
            let Some(oldest_key) = self
                .sessions
                .iter()
                .filter(|(k, _)| k.as_str() != keep_doc_id)
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.sessions.remove(&oldest_key);
        }
    }

    fn evict_doc_vocab_if_needed(&mut self, keep_doc_id: &str) {
        while self.doc_vocabularies.len() >= MAX_DOC_VOCABULARIES {
            let Some(oldest_key) = self
                .doc_vocabularies
                .iter()
                .filter(|(k, _)| k.as_str() != keep_doc_id)
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.doc_vocabularies.remove(&oldest_key);
        }
    }

    fn set_vocabulary(&mut self, doc_id: Option<String>, words: Vec<String>) {
        let vocab = build_vocabulary(&words);
        match doc_id.filter(|id| !id.is_empty()) {
            None => {
                self.global_vocabulary = vocab;
            }
            Some(id) => {
                self.tick = self.tick.wrapping_add(1);
                let tick = self.tick;
                if vocab.is_empty() {
                    self.doc_vocabularies.remove(&id);
                } else {
                    if !self.doc_vocabularies.contains_key(&id) {
                        self.evict_doc_vocab_if_needed(&id);
                    }
                    self.doc_vocabularies.insert(
                        id,
                        CachedVocabulary {
                            vocabulary: vocab,
                            last_used: tick,
                        },
                    );
                }
            }
        }
    }

    fn resolve_vocabulary(&mut self, doc_id: &str, inline: Option<&[String]>) -> Vocabulary {
        if let Some(words) = inline {
            let mut vocab = Vocabulary::with_parent(Arc::clone(&self.global_vocabulary));
            for word in words {
                if !word.trim().is_empty() {
                    vocab.insert(word);
                }
            }
            return vocab;
        }
        if !doc_id.is_empty()
            && let Some(entry) = self.doc_vocabularies.get_mut(doc_id)
        {
            self.tick = self.tick.wrapping_add(1);
            entry.last_used = self.tick;
            return Vocabulary::layered(
                Arc::clone(&self.global_vocabulary),
                Arc::clone(&entry.vocabulary),
            );
        }
        (*self.global_vocabulary).clone()
    }

    fn handle(&mut self, envelope: Envelope) -> Response {
        let id = envelope.id;
        match envelope.request {
            Request::Ping => Response::Ping {
                id,
                ok: true,
                languages: Language::ALL.iter().map(|lang| lang.tag()).collect(),
            },
            Request::SetVocabulary { doc_id, words } => {
                self.set_vocabulary(doc_id, words);
                Response::Ack { id, ok: true }
            }
            Request::Close { doc_id } => {
                self.sessions.remove(&doc_id);
                self.doc_vocabularies.remove(&doc_id);
                Response::Ack { id, ok: true }
            }
            Request::Check(req) => match self.handle_check(*req) {
                Ok((language, diagnostics)) => Response::Check {
                    id,
                    ok: true,
                    language: language.tag(),
                    diagnostics,
                },
                Err(error) => Response::Err {
                    id,
                    ok: false,
                    error,
                },
            },
        }
    }

    fn handle_check(
        &mut self,
        req: CheckRequest,
    ) -> Result<(Language, Vec<WireDiagnostic>), String> {
        let byte_spans: Option<Vec<Range<usize>>> = match req.spans {
            Some(ref pairs) => {
                if pairs.is_empty() {
                    let language =
                        resolve_language(req.language.as_deref(), &req.languages, &req.text, &[])?;
                    return Ok((language, Vec::new()));
                }
                let utf16_ranges: Vec<Range<usize>> =
                    pairs.iter().map(|&[start, end]| start..end).collect();
                Some(utf16_to_bytes(&req.text, &utf16_ranges).map_err(|e| e.to_string())?)
            }
            None => None,
        };

        let sample_spans: &[Range<usize>] = match &byte_spans {
            Some(spans) => spans.as_slice(),
            None => &[],
        };
        let language = resolve_language(
            req.language.as_deref(),
            &req.languages,
            &req.text,
            sample_spans,
        )?;

        let cursor = req.cursor_utf16.and_then(|pos| {
            utf16_to_bytes(&req.text, std::slice::from_ref(&(pos..pos)))
                .ok()
                .and_then(|ranges| ranges.first().map(|r| r.start))
        });

        let vocabulary = self.resolve_vocabulary(&req.doc_id, req.vocabulary.as_deref());

        let options = Options {
            style: req.style,
            disabled_kinds: req.disabled_kinds.into_iter().collect::<HashSet<_>>(),
            disabled_rules: req.disabled_rules.into_iter().collect::<HashSet<_>>(),
            max_suggestions: req.max_suggestions.unwrap_or(5),
            cursor,
            vocabulary,
        };

        let diagnostics = if req.doc_id.is_empty() {
            let reader = self.reader(language)?;
            match &byte_spans {
                Some(spans) => reader
                    .check_spans(&req.text, spans, &options)
                    .map_err(|e| e.to_string())?,
                None => reader.check(&req.text, &options),
            }
        } else {
            self.tick = self.tick.wrapping_add(1);
            let tick = self.tick;
            let needs_new = self
                .sessions
                .get(&req.doc_id)
                .is_none_or(|entry| entry.language != language);
            if needs_new {
                let reader = self.reader(language)?;
                self.evict_if_needed(&req.doc_id);
                self.sessions.insert(
                    req.doc_id.clone(),
                    CachedSession {
                        language,
                        session: reader.session(),
                        last_used: tick,
                    },
                );
            }
            let entry = self
                .sessions
                .get_mut(&req.doc_id)
                .expect("session was just inserted");
            entry.last_used = tick;
            match &byte_spans {
                Some(spans) => entry
                    .session
                    .check_spans(&req.text, spans, &options)
                    .map_err(|e| e.to_string())?,
                None => entry.session.check(&req.text, &options),
            }
        };

        Ok((
            language,
            diagnostics.into_iter().map(WireDiagnostic::from).collect(),
        ))
    }
}

fn resolve_language(
    explicit: Option<&str>,
    configured: &[String],
    text: &str,
    spans: &[Range<usize>],
) -> Result<Language, String> {
    if let Some(tag) = explicit.filter(|s| !s.trim().is_empty()) {
        return tag.parse::<Language>().map_err(|e| e.to_string());
    }

    let mut candidates = Vec::new();
    for tag in configured {
        if let Ok(lang) = tag.parse::<Language>()
            && !candidates.contains(&lang)
        {
            candidates.push(lang);
        }
    }

    match candidates.as_slice() {
        [] => Ok(Language::EnglishUs),
        [only] => Ok(*only),
        many => Ok(pick_language_by_stopwords(many, text, spans)),
    }
}

fn score_stopword(lower: &str, scores: &mut [usize; 3], strong: &mut [usize; 3]) {
    match lower {
        // High-confidence English stopwords
        "the" | "and" | "of" | "to" | "is" | "that" | "for" | "with" | "are" | "this" | "which"
        | "not" | "from" | "have" | "were" | "been" | "their" | "they" | "would" | "there"
        | "these" | "those" | "about" | "into" | "only" | "other" | "such" | "when" | "where"
        | "while" | "because" | "however" | "between" | "through" | "should" | "could" | "does"
        | "did" | "has" | "had" | "we" | "you" | "our" | "its" => {
            scores[0] += 1;
            strong[0] += 1;
        }
        // Ambiguous English stopword ("was" is also German "what")
        "was" => {
            scores[0] += 1;
        }
        // High-confidence German stopwords
        "der" | "das" | "und" | "ist" | "ein" | "eine" | "einer" | "einem" | "einen" | "eines"
        | "nicht" | "mit" | "auf" | "für" | "von" | "vom" | "dem" | "sich" | "werden" | "wird"
        | "wurde" | "wurden" | "sind" | "auch" | "dass" | "oder" | "aber" | "ich" | "wir"
        | "bei" | "beim" | "aus" | "nach" | "über" | "unter" | "durch" | "zwischen" | "gegen"
        | "ohne" | "zum" | "zur" | "im" | "wenn" | "weil" | "noch" | "nur" | "schon" | "sehr"
        | "mehr" | "kann" | "können" | "haben" | "hatte" | "waren" | "dieser" | "diese"
        | "dieses" | "diesem" | "diesen" | "kein" | "keine" | "keinen" | "keinem" | "jedoch"
        | "sowie" | "daher" | "damit" | "hier" | "dort" | "immer" | "wieder" => {
            scores[1] += 1;
            strong[1] += 1;
        }
        // German stopwords that also occur as English words ("die", "den")
        "die" | "den" => {
            scores[1] += 1;
        }
        // High-confidence French stopwords
        "le" | "la" | "les" | "des" | "est" | "une" | "un" | "du" | "au" | "dans" | "pour"
        | "pas" | "qui" | "que" | "avec" | "sont" | "aux" | "mais" | "cette" | "nous" | "vous"
        | "ou" | "où" | "ce" | "ces" | "cet" | "il" | "elle" | "ils" | "elles" | "ont"
        | "était" | "étaient" | "être" | "avoir" | "fait" | "peut" | "peuvent" | "très"
        | "tous" | "toute" | "toutes" | "comme" | "aussi" | "donc" | "entre" | "chez" | "sous"
        | "leur" | "leurs" | "notre" | "votre" | "dont" | "alors" | "ainsi" | "cependant"
        | "pendant" | "depuis" | "après" | "avant" | "même" | "autres" | "chaque" | "toujours"
        | "encore" | "ici" | "bien" | "peu" | "beaucoup" | "ne" | "je" => {
            scores[2] += 1;
            strong[2] += 1;
        }
        // French stopwords that can occasionally appear in English prose ("par", "sur")
        "par" | "sur" => {
            scores[2] += 1;
        }
        _ => {}
    }
}

fn split_french_elision(lower: &str) -> Option<&str> {
    let apo = lower.find(['\'', '’'])?;
    let prefix = &lower[..apo];
    if !matches!(
        prefix,
        "l" | "d"
            | "n"
            | "c"
            | "s"
            | "j"
            | "m"
            | "t"
            | "qu"
            | "jusqu"
            | "lorsqu"
            | "puisqu"
            | "quoiqu"
            | "presqu"
            | "quelqu"
    ) {
        return None;
    }
    let ch_len = lower[apo..].chars().next()?.len_utf8();
    let rest = &lower[apo + ch_len..];
    // Exclude English pluralized single letters such as "C's", "D's", "L's".
    if rest.is_empty() || rest == "s" {
        return None;
    }
    Some(rest)
}

fn scan_slice(
    slice: &str,
    scores: &mut [usize; 3],
    strong: &mut [usize; 3],
    inspected: &mut usize,
) {
    for word in slice.unicode_words() {
        *inspected += 1;
        let lower = word.to_lowercase();
        if let Some(rest) = split_french_elision(&lower) {
            scores[2] += 1;
            strong[2] += 1;
            score_stopword(rest, scores, strong);
        } else {
            score_stopword(&lower, scores, strong);
        }
    }
}

fn trim_window_slice(slice: &str, mut start: usize, mut end: usize) -> &str {
    while start < end && !slice.is_char_boundary(start) {
        start += 1;
    }
    while end > start && !slice.is_char_boundary(end) {
        end -= 1;
    }
    // Avoid scoring a chopped word at the beginning or end of an interior window.
    if start > 0
        && slice[..start]
            .chars()
            .next_back()
            .is_some_and(char::is_alphanumeric)
    {
        while start < end {
            let ch = slice[start..].chars().next().unwrap();
            if ch.is_alphanumeric() || matches!(ch, '\'' | '’') {
                start += ch.len_utf8();
            } else {
                break;
            }
        }
    }
    if end < slice.len()
        && slice[end..]
            .chars()
            .next()
            .is_some_and(char::is_alphanumeric)
    {
        while end > start {
            let ch = slice[..end].chars().next_back().unwrap();
            if ch.is_alphanumeric() || matches!(ch, '\'' | '’') {
                end -= ch.len_utf8();
            } else {
                break;
            }
        }
    }
    if start < end { &slice[start..end] } else { "" }
}

/// Deterministic tie-broken language selector when multiple languages are active
/// in settings (e.g. `["en-US", "de-DE"]`) without an explicit document tag.
fn pick_language_by_stopwords(
    candidates: &[Language],
    text: &str,
    spans: &[Range<usize>],
) -> Language {
    let mut scores = [0usize; 3]; // 0 = EN, 1 = DE, 2 = FR
    let mut strong = [0usize; 3];
    let mut inspected = 0usize;

    let slices: Vec<&str> = if spans.is_empty() {
        vec![text]
    } else {
        spans
            .iter()
            .filter_map(|span| text.get(span.clone()))
            .collect()
    };
    let total_bytes: usize = slices.iter().map(|s| s.len()).sum();

    if total_bytes <= FULL_SCAN_MAX_BYTES {
        for slice in &slices {
            scan_slice(slice, &mut scores, &mut strong, &mut inspected);
        }
    } else {
        // Sample disjoint windows evenly from start to end of large documents so an
        // early foreign-language abstract or quotation does not dominate detection.
        let max_start = total_bytes - SAMPLE_WINDOW_BYTES;
        let mut windows = [(0usize, 0usize); SAMPLE_WINDOWS];
        for (k, slot) in windows.iter_mut().enumerate() {
            let start = k * max_start / (SAMPLE_WINDOWS - 1);
            *slot = (start, start + SAMPLE_WINDOW_BYTES);
        }
        let mut offset = 0usize;
        let mut win_idx = 0usize;
        for slice in &slices {
            let slice_start = offset;
            let slice_end = offset + slice.len();
            offset = slice_end;
            while win_idx < windows.len() && windows[win_idx].1 <= slice_start {
                win_idx += 1;
            }
            let mut j = win_idx;
            while j < windows.len() && windows[j].0 < slice_end {
                let lo = windows[j].0.saturating_sub(slice_start);
                let hi = windows[j].1.min(slice_end) - slice_start;
                let part = trim_window_slice(slice, lo, hi);
                if !part.is_empty() {
                    scan_slice(part, &mut scores, &mut strong, &mut inspected);
                }
                j += 1;
            }
        }
    }

    let lang_index = |lang: Language| match lang {
        Language::EnglishUs | Language::EnglishGb => 0,
        Language::German => 1,
        Language::French => 2,
    };

    let primary = candidates[0];
    let primary_idx = lang_index(primary);
    let primary_score = scores[primary_idx];
    let mut best = primary;
    let mut best_score = primary_score;

    for &lang in &candidates[1..] {
        let s = scores[lang_index(lang)];
        if s > best_score {
            best = lang;
            best_score = s;
        }
    }

    let best_strong = strong[lang_index(best)];
    // Require clear evidence before switching away from the user's primary language,
    // while still detecting short notes that have unambiguous language markers.
    let sufficient = best_score >= 3
        || (best_score == 2 && primary_score == 0)
        || (inspected <= 10 && primary_score == 0 && best_strong >= 1);
    if best != primary && best_score > primary_score && sufficient {
        best
    } else {
        primary
    }
}

fn parse_data_dir() -> Result<PathBuf, String> {
    let mut args = env::args_os().skip(1);
    let mut explicit = None;
    while let Some(arg) = args.next() {
        if arg == "--data-dir" {
            let value = args
                .next()
                .ok_or_else(|| "missing value after --data-dir".to_owned())?;
            explicit = Some(PathBuf::from(value));
            continue;
        }
        if let Some(s) = arg.to_str()
            && let Some(rest) = s.strip_prefix("--data-dir=")
        {
            explicit = Some(PathBuf::from(rest));
            continue;
        }
        return Err(format!("unknown argument: {}", arg.to_string_lossy()));
    }
    if let Some(path) = explicit {
        return Ok(path);
    }
    if let Ok(env_dir) = env::var("ZIEGEL_PROOFREADER_DATA_DIR")
        && !env_dir.trim().is_empty()
    {
        return Ok(PathBuf::from(env_dir));
    }
    if let Ok(exe) = env::current_exe()
        && let Some(parent) = exe.parent()
    {
        let sibling = parent.join("data");
        if sibling.is_dir() {
            return Ok(sibling);
        }
    }
    Ok(PathBuf::from("data"))
}

fn run() -> Result<(), String> {
    let data_dir = parse_data_dir()?;
    let mut server = Server::new(data_dir);
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = BufWriter::new(stdout.lock());
    let mut line = String::new();

    loop {
        line.clear();
        if line.capacity() > 1024 * 1024 {
            line.shrink_to(64 * 1024);
        }
        let read = reader.read_line(&mut line).map_err(|e| e.to_string())?;
        if read == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let response = match serde_json::from_str::<Envelope>(trimmed) {
            Ok(envelope) => server.handle(envelope),
            Err(error) => {
                let id = serde_json::from_str::<serde_json::Value>(trimmed)
                    .ok()
                    .and_then(|v| v.get("id")?.as_u64())
                    .unwrap_or(0);
                Response::Err {
                    id,
                    ok: false,
                    error: format!("invalid request: {error}"),
                }
            }
        };

        serde_json::to_writer(&mut writer, &response).map_err(|e| e.to_string())?;
        writer.write_all(b"\n").map_err(|e| e.to_string())?;
        writer.flush().map_err(|e| e.to_string())?;
    }

    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("ziegel-proofreader: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [Language; 3] = [Language::EnglishUs, Language::German, Language::French];

    #[test]
    fn detects_short_german_and_french_notes_without_false_switches() {
        assert_eq!(
            pick_language_by_stopwords(&ALL, "Das Buch ist gut.", &[]),
            Language::German
        );
        assert_eq!(
            pick_language_by_stopwords(&ALL, "Das stimmt.", &[]),
            Language::German
        );
        assert_eq!(
            pick_language_by_stopwords(&ALL, "Ich gehe nach Hause.", &[]),
            Language::German
        );
        assert_eq!(
            pick_language_by_stopwords(&ALL, "L'étude commence.", &[]),
            Language::French
        );
        assert_eq!(
            pick_language_by_stopwords(&ALL, "C'est une bonne idée.", &[]),
            Language::French
        );

        // Ambiguous or neutral short English text stays on primary language.
        assert_eq!(
            pick_language_by_stopwords(&ALL, "Die hard.", &[]),
            Language::EnglishUs
        );
        assert_eq!(
            pick_language_by_stopwords(&ALL, "Müller et al. (2020)", &[]),
            Language::EnglishUs
        );
        assert_eq!(
            pick_language_by_stopwords(&ALL, "Grades: A's, B's, C's, D's, and L's.", &[]),
            Language::EnglishUs
        );
    }

    #[test]
    fn counts_french_elisions_with_straight_and_curly_apostrophes() {
        assert_eq!(
            pick_language_by_stopwords(
                &ALL,
                "L'étude d'une méthode qu'il n'est pas facile d'expliquer, s'il j'ai raison.",
                &[]
            ),
            Language::French
        );
        assert_eq!(
            pick_language_by_stopwords(
                &ALL,
                "L’analyse d’une hypothèse qu’elle n’est jamais simple.",
                &[]
            ),
            Language::French
        );
        assert_eq!(
            pick_language_by_stopwords(&ALL, "C’est l’objectif principal.", &[]),
            Language::French
        );
    }

    #[test]
    fn samples_beyond_first_400_words_for_long_documents() {
        // 450-word English abstract followed by ~1,000 words of German body text (~10 KB, full scan).
        let en_abstract = "The study examines this method and its results in detail. ".repeat(50);
        let de_body = "Die Untersuchung zeigt eine klare Verbesserung und die Ergebnisse sind nicht zufällig. ".repeat(90);
        let medium_doc = format!("{en_abstract}\n\n{de_body}");
        assert_eq!(
            pick_language_by_stopwords(&ALL, &medium_doc, &[]),
            Language::German
        );

        // Very large document (>16 KB) exercising multi-window sampling across spans.
        let fr_body = "L'étude montre que les résultats sont cohérents avec une analyse rigoureuse des données. ".repeat(300);
        let large_doc = format!("{en_abstract}\n\n{fr_body}");
        assert!(large_doc.len() > FULL_SCAN_MAX_BYTES);
        assert_eq!(
            pick_language_by_stopwords(&ALL, &large_doc, &[]),
            Language::French
        );
        // Also verify windowed sampling with explicit byte spans.
        let split = en_abstract.len() + 2;
        let spans = vec![0..en_abstract.len(), split..large_doc.len()];
        assert_eq!(
            pick_language_by_stopwords(&ALL, &large_doc, &spans),
            Language::French
        );
    }
}
