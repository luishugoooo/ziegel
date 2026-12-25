use rayon::prelude::*;
use std::{env, fs, hint::black_box, time::Instant};

use harper_core::{
    Dialect, Document,
    linting::{Lint, LintGroup, Linter, Suggestion},
    remove_overlaps,
    spell::FstDictionary,
};
use serde::Deserialize;
use serde_json::{Value, json};
use ziegel_proofreader::{Options, Proofreader};

#[derive(Deserialize)]
struct Input {
    language: String,
    cases: Vec<String>,
    document: String,
    edits: Vec<String>,
    rounds: usize,
}

fn harper() -> LintGroup {
    LintGroup::new_curated(FstDictionary::curated(), Dialect::American)
}

fn lint(group: &mut LintGroup, text: &str) -> Vec<Lint> {
    let doc = Document::new_plain_english_curated(text);
    let mut found = group.lint(&doc);
    remove_overlaps(&mut found);
    found
}

// Harper indexes Unicode scalar values. All scores use UTF-16 offsets.
fn harper_findings(group: &mut LintGroup, text: &str) -> Vec<Value> {
    let chars: Vec<_> = text.chars().collect();
    lint(group,text).into_iter().map(|issue| {
        let start = issue.span.start;
        let end = issue.span.end;
        let utf16 = |at: usize| chars[..at].iter().map(|c|c.len_utf16()).sum::<usize>();
        let suggestions: Vec<String> = issue.suggestions.iter().take(5).map(|s| match s {
            Suggestion::ReplaceWith(cs) => cs.iter().collect(),
            Suggestion::InsertAfter(cs) => chars[start..end].iter().chain(cs.iter()).collect(),
            Suggestion::Remove => String::new(),
        }).collect();
        json!({"from":utf16(start),"to":utf16(end),"rule":format!("{:?}",issue.lint_kind),"suggestions":suggestions})
    }).collect()
}

fn time<T>(f: impl FnOnce() -> T) -> f64 {
    let start = Instant::now();
    let result = black_box(f());
    let elapsed = start.elapsed().as_secs_f64() * 1000.0;
    drop(result);
    elapsed
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = env::args().skip(1);
    let engine = args.next().ok_or("expected engine")?;
    let input: Input =
        serde_json::from_slice(&fs::read(args.next().ok_or("expected input file")?)?)?;
    let mut full = Vec::new();
    let mut edits = Vec::new();
    let results: Vec<Vec<Value>>;
    let version;
    let start = Instant::now();
    let load;
    match engine.as_str() {
        "harper" => {
            assert_eq!(input.language, "en-US");
            version = harper_core::core_version();
            let mut group = harper();
            load = start.elapsed().as_secs_f64() * 1000.;
            results = input
                .cases
                .iter()
                .map(|s| harper_findings(&mut group, s))
                .collect();
            for _ in 0..input.rounds {
                let mut fresh = harper();
                full.push(time(|| lint(&mut fresh, &input.document)));
            }
            let mut active = harper();
            black_box(lint(&mut active, &input.document));
            for doc in &input.edits {
                edits.push(time(|| lint(&mut active, doc)));
            }
        }
        "ziegel" => {
            version = "local";
            let checker = Proofreader::load("../data", input.language.parse()?)?;
            load = start.elapsed().as_secs_f64() * 1000.;
            let opts = Options::default();
            results = input.cases.par_iter().map(|s|checker.check(s,&opts).into_iter().map(|d|
                json!({"from":d.utf16.start,"to":d.utf16.end,"rule":d.rule,"suggestions":d.suggestions})
            ).collect()).collect();
            for _ in 0..input.rounds {
                full.push(time(|| checker.check(&input.document, &opts)));
            }
            let mut active = checker.session();
            black_box(active.check(&input.document, &opts));
            for doc in &input.edits {
                edits.push(time(|| active.check(doc, &opts)));
            }
        }
        _ => return Err("unknown engine".into()),
    }
    let report = json!({"engine":engine,"version":version,"load":load,"results":results,"full":full,"edits":edits});
    fs::write(
        args.next().ok_or("expected output path")?,
        serde_json::to_vec(&report)?,
    )?;
    Ok(())
}
