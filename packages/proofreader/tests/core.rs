use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use ziegel_proofreader::{Error, Finding, Kind, LanguagePack, Options, Proofreader};

#[derive(Default)]
struct Fixture(Arc<AtomicUsize>);

impl LanguagePack for Fixture {
    fn tag(&self) -> &str {
        "test"
    }
    fn analyze(&self, text: &str, out: &mut Vec<Finding>) {
        self.0.fetch_add(1, Ordering::Relaxed);
        for (marker, kind, rule) in [
            ("bad", Kind::Spelling, "unknown"),
            ("bad idea", Kind::Grammar, "phrase"),
            ("verbose", Kind::Style, "wordy"),
            ("café", Kind::Spelling, "accent"),
        ] {
            for (at, _) in text.match_indices(marker) {
                out.push(Finding::new(
                    at..at + marker.len(),
                    rule,
                    kind,
                    "message",
                    vec![marker.into(), "good".into(), "good".into(), "better".into()],
                ));
            }
        }
        // A bad third-party range must not reach indexing or suggestions.
        out.push(Finding::new(
            0..usize::MAX,
            "invalid",
            Kind::Grammar,
            "invalid",
            vec![],
        ));
        out.push(Finding::new(0..0, "empty", Kind::Grammar, "empty", vec![]));
    }
}

#[test]
fn unicode_ranges_and_safe_edits() {
    let reader = Proofreader::new(Fixture::default());
    let doc = "👩‍🔬 cafe\u{301} and bad.";
    let issues = reader.check(doc, &Options::default());
    assert_eq!(issues.len(), 2);
    assert_eq!(issues[0].original, "cafe\u{301}");
    assert_eq!(issues[0].utf16, 6..11);
    assert_eq!(issues[1].utf16, 16..19);
    assert_eq!(&doc[issues[1].bytes.clone()], "bad");
    let mut edited = doc.to_string();
    assert!(!issues[1].apply(&mut edited, 9));
    for d in issues.iter().rev() {
        assert!(d.apply(&mut edited, 0));
    }
    assert_eq!(edited, "👩‍🔬 good and good.");
    assert!(!issues[0].apply(&mut edited, 0));
}

#[test]
fn spans_are_boundaries_and_use_absolute_offsets() {
    let reader = Proofreader::new(Fixture::default());
    let doc = "🧱 bad `bad` idea bad";
    let at = doc.rfind("idea").unwrap();
    let options = Options::default();
    let issues = reader
        .check_spans(doc, &[5..9, at..doc.len()], &options)
        .unwrap();
    assert_eq!(issues.len(), 2);
    assert_eq!(issues[0].utf16, 3..6);
    assert_eq!(issues[1].bytes, doc.len() - 3..doc.len());
    assert!(reader.check_spans(doc, &[], &options).unwrap().is_empty());
    for spans in [[0..1, 5..7], [5..8, 7..9], [5..8, 0..4], [0..0, 0..99]] {
        assert!(matches!(
            reader.check_spans(doc, &spans, &options),
            Err(Error::InvalidRange(_))
        ));
    }
}

#[test]
fn session_reuses_only_unchanged_passages_and_remaps_results() {
    let pack = Fixture::default();
    let calls = pack.0.clone();
    let reader = Proofreader::new(pack);
    let mut session = reader.session();
    let options = Options::default();
    assert_eq!(session.check("bad\n\nbad", &options).len(), 2);
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    let next = session.check("🧱\n\nbad", &options);
    assert_eq!(next[0].utf16, 4..7);
    assert_eq!(calls.load(Ordering::Relaxed), 2);
    session.check("", &options);
    session.check("bad", &options);
    assert_eq!(calls.load(Ordering::Relaxed), 3);
}

#[test]
fn filters_are_applied_before_overlap_resolution_on_cached_results() {
    let reader = Proofreader::new(Fixture::default());
    let mut session = reader.session();
    let mut options = Options::default();
    let doc = "bad idea and verbose";
    let issues = session.check(doc, &options);
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].rule, "phrase");
    assert_eq!(issues[0].suggestions, ["good", "better"]);
    options.disabled_rules.insert("phrase".into());
    options.style = true;
    options.max_suggestions = 1;
    let issues = session.check(doc, &options);
    assert_eq!(issues[0].suggestions, ["good"]);
    assert_eq!(issues[1].kind, Kind::Style);
    options.disabled_kinds.insert(Kind::Style);
    options.cursor = Some(3);
    assert!(session.check(doc, &options).is_empty());
    options.cursor = None;
    options.vocabulary.insert(" BAD ");
    assert!(session.check(doc, &options).is_empty());
}

#[test]
fn opaque_references_and_repetitions_do_not_cross_paragraphs() {
    let reader = Proofreader::new(Fixture::default());
    let text = "bad@example.com bad\\@mail.example.com @bad https://bad.com/ doi:bad 10.1234/bad bad_code\n\nEcho\r\necho echo\n\necho";
    let issues = reader.check(text, &Options::default());
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].original, "Echo\r\necho echo");
    assert_eq!(issues[0].suggestions, ["Echo"]);
}

#[test]
fn alphanumeric_tokens_do_not_split_sentences_or_trigger_fragment_repetitions() {
    let reader = Proofreader::new(Fixture::default());
    // "bad" inside a sentence containing H2O/CO2/3D/20th/F1/50ms stays in the same passage as "idea".
    let doc = "The H2O CO2 3D 20th F1 50ms bad idea works.";
    let issues = reader.check(doc, &Options::default());
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].rule, "phrase");
    assert_eq!(issues[0].original, "bad idea");

    // Adjacent alphanumeric fragments do not trigger false word repetitions.
    assert!(
        reader
            .check("In 20th th century.", &Options::default())
            .is_empty()
    );
}

#[test]
fn hyphenated_vocabulary_entries_suppress_subpart_alerts_and_layered_vocab_works() {
    let reader = Proofreader::new(Fixture::default());
    let mut base = ziegel_proofreader::Vocabulary::default();
    base.insert("bad-term");
    let mut overlay = ziegel_proofreader::Vocabulary::default();
    overlay.insert("café-latte");

    let options = Options {
        vocabulary: ziegel_proofreader::Vocabulary::layered(Arc::new(base), Arc::new(overlay)),
        ..Options::default()
    };

    // Fixture flags "bad" and "café" as sub-parts of the hyphenated words; whole-token
    // vocabulary entries must suppress both without suppressing standalone "bad".
    assert!(
        reader
            .check("Use bad-term and cafe\u{301}-latte here.", &options)
            .is_empty()
    );
    let standalone = reader.check("Use bad here.", &options);
    assert_eq!(standalone.len(), 1);
    assert_eq!(standalone[0].original, "bad");
}

#[test]
fn vocabulary_normalizes_case_quotes_and_accents() {
    let mut options = Options::default();
    options.vocabulary.insert(" L’Étude ");
    assert!(options.vocabulary.contains("l'e\u{301}tude"));
    options.vocabulary.insert("CAFÉ");
    let reader = Proofreader::new(Fixture::default());
    assert!(reader.check("cafe\u{301}", &options).is_empty());
}

#[test]
fn editor_ranges_reject_split_surrogates_and_map_to_original_text() {
    use ziegel_proofreader::utf16_to_bytes;
    let text = "🧱 café 💡bad";
    let spans = utf16_to_bytes(text, &[3..7, 10..13]).unwrap();
    assert_eq!(&text[spans[0].clone()], "café");
    assert_eq!(&text[spans[1].clone()], "bad");
    let cursor = 10..10;
    assert_eq!(
        utf16_to_bytes(text, std::slice::from_ref(&cursor)).unwrap()[0].start,
        spans[1].start
    );
    for bad in [0..1, 9..13, 13..14] {
        assert!(utf16_to_bytes(text, std::slice::from_ref(&bad)).is_err());
    }
    assert!(utf16_to_bytes(text, &[3..7, 6..10]).is_err());
}

#[test]
fn spelling_memoization_is_per_session_case_sensitive_and_parallel() {
    struct Count(Arc<AtomicUsize>);
    impl LanguagePack for Count {
        fn tag(&self) -> &str {
            "test"
        }
        fn analyze(&self, _: &str, _: &mut Vec<Finding>) {
            unreachable!()
        }
        fn analyze_cached(
            &self,
            text: &str,
            out: &mut Vec<Finding>,
            cache: &ziegel_proofreader::SuggestionCache,
        ) {
            let word = text.split_whitespace().next().unwrap();
            let suggestions = cache.get_or_compute(word, || {
                self.0.fetch_add(1, Ordering::Relaxed);
                vec![format!("{word}s")]
            });
            out.push(Finding::new(
                0..word.len(),
                "test",
                Kind::Spelling,
                "test",
                suggestions,
            ));
        }
    }
    let calls = Arc::new(AtomicUsize::new(0));
    let reader = Proofreader::new(Count(calls.clone()));
    let mut session = reader.session();
    let options = Options::default();
    let issues = session.check("word a\n\nword b\n\nword c\n\nword d", &options);
    assert_eq!(issues.len(), 4);
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    let issues = session.check("Word e\n\nword f", &options);
    assert_eq!(issues[0].suggestions, ["Words"]);
    assert_eq!(issues[1].suggestions, ["words"]);
    assert_eq!(calls.load(Ordering::Relaxed), 2);
    session.clear();
    session.check("word f", &options);
    reader.check("word f", &options);
    assert_eq!(calls.load(Ordering::Relaxed), 4);
}
