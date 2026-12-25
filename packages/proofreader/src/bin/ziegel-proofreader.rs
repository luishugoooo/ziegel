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

use serde::{Deserialize, Serialize};
use unicode_segmentation::UnicodeSegmentation;
use ziegel_proofreader::{
    Diagnostic, Kind, Language, Options, Proofreader, Session, Vocabulary, utf16_to_bytes,
};

const MAX_SESSIONS: usize = 16;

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
    vocabulary: Vec<String>,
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

struct Server {
    data_dir: PathBuf,
    readers: HashMap<Language, Proofreader>,
    sessions: HashMap<String, CachedSession>,
    tick: u64,
}

impl Server {
    fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            readers: HashMap::new(),
            sessions: HashMap::new(),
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

    fn handle(&mut self, envelope: Envelope) -> Response {
        let id = envelope.id;
        match envelope.request {
            Request::Ping => Response::Ping {
                id,
                ok: true,
                languages: Language::ALL.iter().map(|lang| lang.tag()).collect(),
            },
            Request::Close { doc_id } => {
                self.sessions.remove(&doc_id);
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

        let mut vocabulary = Vocabulary::default();
        for word in &req.vocabulary {
            if !word.trim().is_empty() {
                vocabulary.insert(word);
            }
        }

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

/// Deterministic tie-broken language selector when multiple languages are active
/// in settings (e.g. `["en-US", "de-DE"]`) without an explicit document tag.
fn pick_language_by_stopwords(
    candidates: &[Language],
    text: &str,
    spans: &[Range<usize>],
) -> Language {
    let mut scores = [0usize; 3]; // 0 = EN, 1 = DE, 2 = FR
    let mut inspected = 0usize;

    let mut scan = |slice: &str| -> bool {
        for word in slice.unicode_words() {
            if inspected >= 400 {
                return true;
            }
            inspected += 1;
            let lower = word.to_lowercase();
            match lower.as_str() {
                "the" | "and" | "of" | "to" | "is" | "that" | "for" | "with" | "are" | "this"
                | "which" | "not" | "from" | "have" | "was" | "were" | "been" | "their" => {
                    scores[0] += 1;
                }
                "der" | "die" | "das" | "und" | "ist" | "ein" | "eine" | "nicht" | "mit"
                | "auf" | "für" | "von" | "den" | "dem" | "sich" | "werden" | "sind" | "auch"
                | "dass" | "oder" => {
                    scores[1] += 1;
                }
                "le" | "la" | "les" | "des" | "est" | "une" | "dans" | "pour" | "pas" | "qui"
                | "que" | "avec" | "sur" | "sont" | "par" | "aux" | "mais" | "cette" | "nous"
                | "vous" => {
                    scores[2] += 1;
                }
                _ => {}
            }
        }
        inspected >= 400
    };

    if spans.is_empty() {
        scan(text);
    } else {
        for span in spans {
            if let Some(slice) = text.get(span.clone())
                && scan(slice)
            {
                break;
            }
        }
    }

    let score_for = |lang: Language| match lang {
        Language::EnglishUs | Language::EnglishGb => scores[0],
        Language::German => scores[1],
        Language::French => scores[2],
    };

    let primary = candidates[0];
    let primary_score = score_for(primary);
    let mut best = primary;
    let mut best_score = primary_score;

    for &lang in &candidates[1..] {
        let s = score_for(lang);
        if s > best_score {
            best = lang;
            best_score = s;
        }
    }

    // Require clear evidence before switching away from the user's primary language.
    if best != primary && best_score >= 3 && best_score > primary_score {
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
