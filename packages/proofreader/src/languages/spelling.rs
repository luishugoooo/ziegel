//! Multilingual `spellbook` spellchecker with frequency + Damerau-Levenshtein
//! suggestion reranking, German noun-case detection, and French elision support.

use super::academic;
use crate::doc::is_known_abbreviation;
use crate::expr::{capitalize, match_case};
use crate::lexicon::Lexicon;
use crate::morph::MorphTag;
use crate::{Error, Finding, Kind, text::WORD};
use spellbook::Dictionary;
use std::fs;
use std::path::Path;
use unicode_normalization::UnicodeNormalization;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SpellingMode {
    English,
    German,
    French,
}

pub(super) fn load(path: &Path) -> Result<Dictionary, Error> {
    let read = |file: &str| {
        let file = path.join(file);
        fs::read_to_string(&file).map_err(|e| Error::Load {
            path: file,
            reason: e.to_string(),
        })
    };
    Dictionary::new(&read("index.aff")?, &read("index.dic")?).map_err(|e| Error::Load {
        path: path.to_owned(),
        reason: e.to_string(),
    })
}

pub(super) fn skip(word: &str) -> bool {
    let mut lower = false;
    let mut count = 0;
    for c in word.chars() {
        count += 1;
        if lower && c.is_uppercase() {
            return true;
        }
        lower |= c.is_lowercase();
    }
    academic::foreign_script(word)
        || !(2..=64).contains(&count)
        || !lower
        || word
            .strip_suffix('s')
            .is_some_and(|stem| stem.chars().all(char::is_uppercase))
        || matches!(word, "Ziegel" | "Typst" | "BibTeX" | "Markdown")
}

pub(super) fn abbreviation(text: &str, start: usize, end: usize) -> bool {
    if text[start..end].eq_ignore_ascii_case("et") && text[end..].trim_start().starts_with("al.") {
        return true;
    }
    let before = &text[..start];
    let after = &text[end..];
    if before
        .strip_suffix('.')
        .is_some_and(|p| p.ends_with(char::is_alphanumeric))
        || after
            .strip_prefix('.')
            .is_some_and(|p| p.starts_with(char::is_alphanumeric))
    {
        return true;
    }
    after.starts_with('.')
        && (is_known_abbreviation(&text[start..end].to_lowercase())
            || (text[start..end].chars().count() == 1
                && (text[start..end].starts_with(char::is_uppercase)
                    || before.trim_end().ends_with('.'))))
}

fn strip_french_elision(word: &str) -> Option<(usize, &str)> {
    let apo = word.find(['\'', '’'])?;
    let prefix = word[..apo].to_lowercase();
    if matches!(
        prefix.as_str(),
        "l" | "d"
            | "s"
            | "c"
            | "j"
            | "n"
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
        let ch_len = word[apo..].chars().next()?.len_utf8();
        let rest_start = apo + ch_len;
        if rest_start < word.len() {
            return Some((rest_start, &word[rest_start..]));
        }
    }
    None
}

/// Call only for pairs one Damerau edit apart. Matching boundaries plus
/// an extra letter or a swap are stronger evidence than a substitution.
fn internal_slip(input: &str, candidate: &str) -> bool {
    input.chars().next() == candidate.chars().next()
        && input.chars().next_back() == candidate.chars().next_back()
        && input.chars().count() >= 4
        && (candidate.chars().count() > input.chars().count()
            || input
                .chars()
                .zip(candidate.chars())
                .filter(|(a, b)| a != b)
                .count()
                == 2
                && input.chars().count() == candidate.chars().count())
}

/// Names missing from a dictionary are especially common in academic prose.
/// Avoid correcting a name to an unrelated word. Keep plausible spelling repairs
/// at sentence starts and in German, where capitalization also marks common nouns.
fn probable_name(
    before: &str,
    after: &str,
    word: &str,
    mode: SpellingMode,
    suggestions: &[String],
    lexicon: &Lexicon,
) -> bool {
    if !word.starts_with(char::is_uppercase) {
        return false;
    }
    let lower = word.to_lowercase();
    let before = before.trim_end();
    let initial = before.is_empty() || before.ends_with(['.', '!', '?', ':', '“', '«', '"']);
    let german = mode == SpellingMode::German;
    let prev = before
        .rsplit(|c: char| !c.is_alphabetic())
        .next()
        .unwrap_or_default();
    let prev_lower = prev.to_lowercase();
    let prev_analyses = lexicon.lookup(&prev_lower);
    let prev_is_det = prev_analyses
        .iter()
        .any(|e| e.morph.intersects(MorphTag::DET));
    let after_upper = after.trim_start().starts_with(char::is_uppercase);
    let name_sequence =
        after_upper || (!prev_is_det && prev.starts_with(char::is_uppercase) && prev.len() > 1);
    if german {
        // A determiner or inflected adjective provides independent evidence for
        // an ordinary noun, unless followed by another capitalized word in a
        // multi-word foreign title/proper name ("das Semantic Web").
        if (prev_is_det && !after_upper)
            || (!name_sequence
                && prev_analyses
                    .iter()
                    .any(|e| e.morph.intersects(MorphTag::ADJ)))
        {
            return false;
        }
    }
    !suggestions.iter().take(5).any(|s| {
        if !s.chars().all(char::is_alphabetic) {
            return false;
        }
        let candidate = s.to_lowercase();
        if fold_diacritics(&lower) == fold_diacritics(&candidate) {
            return true;
        }
        let distance = damerau_levenshtein(&lower, &candidate);
        // Preserve internal typos even in a title or a multi-word name.
        if distance == 1
            && internal_slip(&lower, &candidate)
            && (!name_sequence || initial || lower.chars().count() >= 5)
        {
            return true;
        }
        if name_sequence && !initial {
            return false;
        }
        if initial || german {
            distance <= 1 || (distance == 2 && lower.chars().count() >= 8)
        } else {
            distance == 1
                && lower.chars().count() >= 6
                && lower.chars().next() == candidate.chars().next()
                && lexicon.find_word_id(&candidate).is_some()
        }
    })
}

/// Supplement Hunspell with regular forms that are attested in the morphology
/// lexicon. Never use a suffix match alone to admit a novel German compound.
fn attested(lexicon: &Lexicon, part: &str, mode: SpellingMode) -> bool {
    let entries = lexicon.lookup(part);
    if part.starts_with(char::is_uppercase)
        && !entries.is_empty()
        && entries
            .iter()
            .all(|e| e.morph.intersects(MorphTag::PROPER_NOUN))
    {
        return true;
    }
    match mode {
        SpellingMode::German => entries.iter().any(|e| {
            if part.starts_with(char::is_uppercase) {
                e.morph.intersects(MorphTag::NOUN)
            } else {
                e.morph
                    .intersects(MorphTag::ADJ | MorphTag::ADV | MorphTag::VERB)
            }
        }),
        // Avoid importing spellings from the other English dialect.
        SpellingMode::English => matches!(
            part.to_lowercase().as_str(),
            "reindex"
                | "reindexed"
                | "reindexing"
                | "preprocess"
                | "preprocessed"
                | "preprocessing"
                | "encodings"
                | "lookups"
                | "reproducibility"
                | "metadata"
                | "datasets"
                | "multilingual"
                | "codebase"
                | "codebases"
                | "runtime"
                | "runtimes"
                | "workflow"
                | "workflows"
                | "subdirectory"
                | "subdirectories"
        ),
        SpellingMode::French => false,
    }
}

pub(super) fn check(
    dictionary: &Dictionary,
    lexicon: &Lexicon,
    text: &str,
    mode: SpellingMode,
    out: &mut Vec<Finding>,
    cache: &crate::SuggestionCache,
) {
    let german = mode == SpellingMode::German;
    let french = mode == SpellingMode::French;

    for word in WORD.find_iter(text) {
        let raw = word.as_str();
        if abbreviation(text, word.start(), word.end()) {
            continue;
        }
        // Skip tokens adjacent to soft hyphens (`\u{00AD}`) or inclusive middle dots (`·`)
        // as well as German suspended-hyphen compound parts (`-medien`, `kultur-`).
        let char_before = text[..word.start()].chars().next_back();
        let char_after = text[word.end()..].chars().next();
        if matches!(char_before, Some('\u{00AD}' | '·'))
            || matches!(char_after, Some('\u{00AD}' | '·'))
        {
            continue;
        }
        let suspended_hyphen = matches!(char_before, Some('-')) || matches!(char_after, Some('-'));

        // Check whole hyphenated or apostrophized word first.
        let raw_norm = raw.replace('’', "'");
        if raw.len() < 64 && dictionary.check(&raw_norm) {
            continue;
        }

        // For French elisions like "l'échantilon" or "d'orthografe", check the stem after
        // the apostrophe so suggestions replace only the misspelled word, not the elision.
        let (base_start, body) = if french {
            if let Some((offset, rest)) = strip_french_elision(raw) {
                (word.start() + offset, rest)
            } else {
                (word.start(), raw)
            }
        } else {
            (word.start(), raw)
        };

        let body_norm = body.replace('’', "'");
        if body != raw && body.len() < 64 && dictionary.check(&body_norm) {
            continue;
        }

        let mut start = base_start;
        for part in body.split('-') {
            let end = start + part.len();
            let original = start..end;
            start = end + 1;
            if skip(part) {
                continue;
            }
            let normalized = part.replace('’', "'");
            if dictionary.check(&normalized)
                || attested(lexicon, &normalized, mode)
                || academic::context(&text[..original.start], part, &text[original.end..])
                || academic::terminology(
                    mode,
                    dictionary,
                    lexicon,
                    part,
                    text[end..].starts_with('-'),
                )
            {
                continue;
            }
            // In English, check possessive "'s" stem against the active dialect dictionary.
            if mode == SpellingMode::English
                && let Some(stem) = normalized.strip_suffix("'s")
                && dictionary.check(stem)
            {
                continue;
            }
            // Preserve a direct whole-word repair before admitting a
            // productive compound. A plausible split may hide a mistaken
            // linking element or a confusion between related stems.
            let compound = german && academic::german_compound(lexicon, part);
            if german && suspended_hyphen {
                // Suspended-hyphen German compounds ("Bildkünste und -medien", "kultur-, sozial-"):
                // accept when the capitalized noun stem is valid in the German dictionary.
                if dictionary.check(&capitalize(&normalized)) {
                    continue;
                }
            }
            if german && !suspended_hyphen && !body.contains('-') {
                // Skip idiomatic lowercase predicatives/phrases and words already lexicalized
                // as lowercase adjectives/adverbs/verbs in our German lexicon.
                let lower_lex_non_noun = lexicon.lookup(&normalized).iter().any(|e| {
                    !e.morph.intersects(
                        crate::morph::MorphTag::NOUN | crate::morph::MorphTag::PROPER_NOUN,
                    )
                });
                let is_idiom_lower = matches!(
                    normalized.as_str(),
                    "wurst"
                        | "gang"
                        | "gäbe"
                        | "recht"
                        | "unrecht"
                        | "schuld"
                        | "leid"
                        | "angst"
                        | "klasse"
                        | "spitze"
                        | "ernst"
                        | "schade"
                        | "egal"
                        | "pleite"
                        | "bange"
                );
                let upper = capitalize(&normalized);
                if !lower_lex_non_noun
                    && !is_idiom_lower
                    && upper != normalized
                    && (!compound
                        || lexicon
                            .lookup(&upper)
                            .iter()
                            .any(|entry| entry.morph.contains(crate::morph::MorphTag::NOUN)))
                    && dictionary.check(&upper)
                {
                    out.push(Finding::new(
                        original,
                        "de.noun-case",
                        Kind::Capitalization,
                        "Substantive werden großgeschrieben.",
                        vec![upper],
                    ));
                    continue;
                }
            }

            let suggestions = cache.get_or_compute(part, || {
                suggest_ranked(dictionary, lexicon, part, &normalized, mode)
            });
            let sci_compound = german && academic::german_scientific_compound(lexicon, part);
            if compound
                && !suggestions
                    .first()
                    .is_some_and(|s| academic::linking_variant(part, s) && dictionary.check(s))
                && (sci_compound
                    || !suggestions.iter().take(3).any(|s| {
                        s != part
                            && s.starts_with(char::is_uppercase)
                                == part.starts_with(char::is_uppercase)
                            && lexicon.find_word_id(s).is_some()
                            && s.chars()
                                .rev()
                                .zip(part.chars().rev())
                                .take_while(|(a, b)| a == b)
                                .count()
                                >= 4
                            && damerau_levenshtein(s, part)
                                <= if part.chars().count() >= 14 { 2 } else { 1 }
                    }))
            {
                continue;
            }
            if probable_name(
                &text[..original.start],
                &text[original.end..],
                part,
                mode,
                &suggestions,
                lexicon,
            ) {
                continue;
            }
            let message = match mode {
                SpellingMode::German => "Möglicher Rechtschreibfehler.",
                SpellingMode::French => "Faute d’orthographe possible.",
                SpellingMode::English => "Possible spelling mistake.",
            };
            out.push(Finding::new(
                original,
                "spelling.unknown",
                Kind::Spelling,
                message,
                suggestions,
            ));
        }
    }
}

/// Fast O(len * alphabet) 1-edit + phonetic candidate search directly against the
/// sorted binary-search `Lexicon` (~50 ns/probe), calling `dictionary.check` ONLY on
/// the few actual lexicon hits. This bypasses Spellbook's expensive French/German
/// affix-expansion loop (~150 ms) for 90%+ of ordinary typos.
fn fast_lexicon_candidates(
    dictionary: &Dictionary,
    lexicon: &Lexicon,
    part: &str,
    word: &str,
    mode: SpellingMode,
    candidates: &mut Vec<String>,
) {
    if !word.chars().all(char::is_alphabetic) {
        return;
    }
    let orig_cap = part.starts_with(char::is_uppercase);
    let mut add = |value: &str| {
        if lexicon.find_word_id(value).is_some() {
            if !candidates.iter().any(|c| c == value)
                && (dictionary.check(value)
                    || mode == SpellingMode::English
                        && academic::technical_english(value, dictionary, lexicon))
            {
                candidates.push(value.to_owned());
            }
        } else if orig_cap {
            let lower = value.to_lowercase();
            if lexicon.find_word_id(&lower).is_some() {
                let cased = match_case(part, &lower);
                if !candidates.iter().any(|c| c == &cased)
                    && (dictionary.check(&cased)
                        || mode == SpellingMode::English
                            && academic::technical_english(&cased, dictionary, lexicon))
                {
                    candidates.push(cased);
                }
            }
        }
    };

    let lower = word.to_lowercase();
    let alphabet: &[char] = match mode {
        SpellingMode::English => &[
            'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q',
            'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z',
        ],
        SpellingMode::German => &[
            'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q',
            'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z', 'ä', 'ö', 'ü', 'ß',
        ],
        SpellingMode::French => &[
            'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q',
            'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z', 'é', 'è', 'ê', 'ë', 'à', 'â', 'ù', 'û',
            'î', 'ï', 'ô', 'ç', 'œ',
        ],
    };

    let mut chars: Vec<char> = word.chars().collect();
    // 1. Deletions
    if chars.len() >= 4 {
        let mut buf = String::with_capacity(word.len());
        for i in 0..chars.len() {
            buf.clear();
            for (j, &c) in chars.iter().enumerate() {
                if j != i {
                    buf.push(c);
                }
            }
            add(&buf);
        }
    }
    // 2. Adjacent transpositions
    for i in 1..chars.len() {
        chars.swap(i - 1, i);
        let s: String = chars.iter().collect();
        add(&s);
        chars.swap(i - 1, i);
    }
    // 3. Insertions
    let mut trial = String::with_capacity(word.len() + 8);
    for (byte_idx, _) in word.char_indices().chain([(word.len(), '\0')]) {
        trial.clear();
        trial.push_str(&word[..byte_idx]);
        for &c in alphabet {
            trial.truncate(byte_idx);
            trial.push(c);
            trial.push_str(&word[byte_idx..]);
            add(&trial);
        }
    }
    // 4. Substitutions
    for (byte_idx, ch) in word.char_indices() {
        let next_idx = byte_idx + ch.len_utf8();
        for &c in alphabet {
            if c == ch {
                continue;
            }
            trial.clear();
            trial.push_str(&word[..byte_idx]);
            if byte_idx == 0 && orig_cap {
                for uc in c.to_uppercase() {
                    trial.push(uc);
                }
            } else {
                trial.push(c);
            }
            trial.push_str(&word[next_idx..]);
            add(&trial);
        }
    }
    // 5. High-frequency language-specific phonetic digraphs ("orthografe" -> "orthographe",
    //    "grosse" -> "große", "recieve" -> "receive").
    let pairs: &[(&str, &str)] = match mode {
        SpellingMode::French => &[
            ("f", "ph"),
            ("ph", "f"),
            ("oe", "œ"),
            ("c", "ss"),
            ("ss", "c"),
            ("s", "ss"),
            ("ss", "s"),
            ("c", "ç"),
            ("qu", "k"),
            ("k", "qu"),
            ("au", "o"),
            ("o", "au"),
            ("au", "eau"),
            ("an", "en"),
            ("en", "an"),
            ("ai", "é"),
            ("ai", "è"),
            ("é", "ai"),
            ("è", "ai"),
            ("er", "é"),
            ("t", "tt"),
            ("l", "ll"),
            ("n", "nn"),
            ("m", "mm"),
            ("r", "rr"),
            ("p", "pp"),
        ],
        SpellingMode::German => &[
            ("ss", "ß"),
            ("ß", "ss"),
            ("f", "ph"),
            ("ph", "f"),
            ("ei", "ie"),
            ("ie", "ei"),
            ("k", "ck"),
            ("ck", "k"),
            ("z", "tz"),
            ("tz", "z"),
            ("t", "dt"),
            ("dt", "t"),
            ("ae", "ä"),
            ("oe", "ö"),
            ("ue", "ü"),
        ],
        SpellingMode::English => &[
            ("ie", "ei"),
            ("ei", "ie"),
            ("f", "ph"),
            ("ph", "f"),
            ("tion", "sion"),
            ("sion", "tion"),
            ("ance", "ence"),
            ("ence", "ance"),
            ("able", "ible"),
            ("ible", "able"),
        ],
    };
    for &(from, to) in pairs {
        let mut search_start = 0;
        while let Some(pos) = lower[search_start..].find(from) {
            let abs = search_start + pos;
            let mut replaced = String::with_capacity(lower.len() + to.len());
            replaced.push_str(&lower[..abs]);
            replaced.push_str(to);
            replaced.push_str(&lower[abs + from.len()..]);
            if orig_cap {
                add(&match_case(part, &replaced));
            } else {
                add(&replaced);
            }
            search_start = abs + from.len();
        }
    }

    // In German, Hunspell recognizes compounds absent from ZLEX. Check 1-char deletions
    // of extra linking letters ("Projektsarbeit" -> "Projektarbeit", "Aggregatszustände"
    // -> "Aggregatzustände") or doubled letters directly against Hunspell, avoiding bogus
    // consonant drops inside long unknown compounds ("Steinartefaktinventare").
    if mode == SpellingMode::German {
        if chars.len() >= 6 {
            let mut deleted = String::with_capacity(word.len());
            for i in 1..chars.len() {
                let is_link_or_dup =
                    matches!(chars[i], 's' | 'n' | 'r' | 'e') || chars[i] == chars[i - 1];
                if !is_link_or_dup {
                    continue;
                }
                deleted.clear();
                for (j, &c) in chars.iter().enumerate() {
                    if j != i {
                        deleted.push(c);
                    }
                }
                if !candidates.iter().any(|c| c == &deleted)
                    && (academic::linking_variant(word, &deleted)
                        || lexicon.find_word_id(&deleted).is_some())
                    && dictionary.check(&deleted)
                {
                    candidates.push(deleted.clone());
                }
            }
        }
        academic::compound_candidates(lexicon, word, candidates);
    }
}

pub(super) fn spelling_variants(word: &str, mut add: impl FnMut(&str)) {
    let mut chars: Vec<char> = word.chars().collect();
    // 1. Single-character deletions (catches extra linking letters like "Projektsarbeit" -> "Projektarbeit",
    //    "Aggregatszustände" -> "Aggregatzustände", and doubled letters like "writting" -> "writing").
    if chars.len() >= 4 {
        let mut deleted = String::with_capacity(word.len());
        for i in 0..chars.len() {
            deleted.clear();
            for (j, &c) in chars.iter().enumerate() {
                if j != i {
                    deleted.push(c);
                }
            }
            add(&deleted);
        }
    }
    // 2. Adjacent transpositions.
    for i in 1..chars.len() {
        chars.swap(i - 1, i);
        add(&chars.iter().collect::<String>());
        chars.swap(i - 1, i);
    }
    // 3. Single-character insertions.
    let mut trial = String::with_capacity(word.len() + 4);
    for i in word.char_indices().map(|(i, _)| i).chain([word.len()]) {
        trial.clear();
        trial.push_str(&word[..i]);
        for c in 'a'..='z' {
            trial.truncate(i);
            trial.push(c);
            trial.push_str(&word[i..]);
            add(&trial);
        }
    }
}

fn suggest_ranked(
    dictionary: &Dictionary,
    lexicon: &Lexicon,
    part: &str,
    normalized: &str,
    mode: SpellingMode,
) -> Vec<String> {
    let mut suggestions = Vec::new();
    if mode == SpellingMode::English {
        let preferred = match normalized.to_lowercase().as_str() {
            "teh" => Some("the"),
            "writting" => Some("writing"),
            "studing" => Some("studying"),
            "reccomended" | "recomended" | "reccommended" => Some("recommended"),
            "recomend" | "reccomend" => Some("recommend"),
            "recieve" => Some("receive"),
            "wierd" => Some("weird"),
            "seperate" => Some("separate"),
            "definately" => Some("definitely"),
            "occured" => Some("occurred"),
            "alot" => Some("a lot"),
            _ => None,
        };
        if let Some(first) = preferred {
            suggestions.push(match_case(part, first));
        }
    }
    if mode == SpellingMode::French {
        let lower = normalized.to_lowercase();
        if lower.contains("oe") {
            let ligature = match_case(part, &lower.replace("oe", "œ"));
            if dictionary.check(&ligature) {
                suggestions.push(ligature);
            }
        }
    }
    if normalized.chars().count() > 32 {
        return suggestions;
    }
    let mut candidates = Vec::new();
    // Prepend O(1) exact diacritic-restoration candidate (e.g. "securite" -> "sécurité").
    if let Some(accented) = lexicon.find_accented(normalized) {
        let candidate = match_case(part, accented);
        if dictionary.check(&candidate) {
            candidates.push(candidate);
        }
    }
    // Prefer the active dialect's spelling to a more distant inflection.
    if mode == SpellingMode::English {
        for (src, dst) in [
            ("ise", "ize"),
            ("ize", "ise"),
            ("isation", "ization"),
            ("ization", "isation"),
            ("programme", "program"),
            ("program", "programme"),
        ] {
            if let Some((base, suffix)) = normalized.rsplit_once(src)
                && matches!(suffix, "" | "s" | "d")
            {
                let alt = format!("{base}{dst}{suffix}");
                if dictionary.check(&alt) && lexicon.find_word_id(normalized).is_some() {
                    suggestions.push(alt);
                }
            }
        }
    }
    // Three-stage suggestion lookup:
    // 1. Fast Lexicon-first 1-edit + phonetic search (< 0.5 ms across EN/DE/FR).
    // 2. Hunspell fast rules (`with_ngram_suggestions(false)`) only if Stage 1
    //    found no close single-word candidate (e.g. 2-edit typos, word splits,
    //    or non-lexicalized Hunspell compounds).
    // 3. Full Hunspell ngram scan ONLY if Stage 2 still has no close candidate
    //    and the word is short enough (<= 18 chars) to benefit from ngram recovery.
    let orig_lower = normalized.to_lowercase();
    let orig_fold = fold_diacritics(&orig_lower);
    let orig_cap = part.starts_with(char::is_uppercase);
    let orig_chars = orig_lower.chars().count();

    fast_lexicon_candidates(dictionary, lexicon, part, normalized, mode, &mut candidates);

    let has_stage1_hit = candidates.iter().any(|cand| {
        if cand.contains(' ') || cand.contains('-') {
            return false;
        }
        let cand_lower = cand.to_lowercase();
        let cand_fold = fold_diacritics(&cand_lower);
        let d = damerau_levenshtein(&orig_lower, &cand_lower);
        let fd = damerau_levenshtein(&orig_fold, &cand_fold);
        cand_fold == orig_fold
            || d <= 1
            || (d == 2 && fd <= 2 && orig_chars >= 6 && lexicon.find_word_id(cand).is_some())
    });
    if !has_stage1_hit {
        dictionary
            .suggester()
            .with_ngram_suggestions(false)
            .suggest(normalized, &mut candidates);
        let has_close_candidate = candidates.iter().any(|cand| {
            if cand.contains(' ') || cand.contains('-') {
                return false;
            }
            let cand_lower = cand.to_lowercase();
            let cand_fold = fold_diacritics(&cand_lower);
            let d = damerau_levenshtein(&orig_lower, &cand_lower);
            cand_fold == orig_fold || d <= 1 || (d == 2 && orig_chars >= 7)
        });
        if !has_close_candidate && orig_chars <= 18 {
            dictionary
                .suggester()
                .with_ngram_suggestions(true)
                .suggest(normalized, &mut candidates);
        }
    }

    let mut scored: Vec<(i32, usize, String)> = candidates
        .into_iter()
        .enumerate()
        .filter(|(_, cand)| {
            is_plausible_suggestion(&orig_lower, &orig_fold, orig_chars, cand, mode)
        })
        .map(|(hunspell_idx, cand)| {
            let cand_lower = cand.to_lowercase();
            let cand_fold = fold_diacritics(&cand_lower);
            let dist = damerau_levenshtein(&orig_lower, &cand_lower) as i32;
            let fold_dist = damerau_levenshtein(&orig_fold, &cand_fold) as i32;
            let in_lexicon = lexicon.find_word_id(&cand).is_some()
                || lexicon.find_word_id(&cand_lower).is_some();
            let freq = lexicon.freq_rank(&cand) as i32;
            // Lower score is better:
            // - Primary: edit distance (with strong discount when only diacritics differ)
            // - Secondary: lexicalized word in lexicon > synthetic Hunspell compound; penalize splits
            // - Tertiary: lexicon frequency rank + Hunspell order
            let split_penalty = if cand.contains(' ') || cand.contains('-') {
                18
            } else {
                0
            };
            let case_penalty = if orig_cap != cand.starts_with(char::is_uppercase) {
                6
            } else {
                0
            };
            let lex_penalty = if in_lexicon { 0 } else { 10 };
            let freq_bucket = if freq < 2000 {
                0
            } else if freq < 10000 {
                3
            } else if freq < 35000 {
                6
            } else if freq < 65535 {
                9
            } else {
                12
            };
            let edit_cost = if fold_dist == 0
                || (mode == SpellingMode::German && cand_lower.replace('ß', "ss") == orig_lower)
            {
                // Prefer restoring a missing mark to moving an existing one.
                2 + dist
            } else {
                dist * 14 + fold_dist * 6
            };
            let slip_bonus = if dist == 1 && internal_slip(&orig_lower, &cand_lower) {
                6
            } else {
                0
            };
            let score = edit_cost - slip_bonus
                + split_penalty
                + case_penalty
                + lex_penalty
                + freq_bucket
                + (hunspell_idx.min(6) as i32);
            (score, hunspell_idx, cand)
        })
        .collect();

    scored.sort_by_key(|(score, idx, _)| (*score, *idx));
    for (_, _, cand) in scored {
        if !suggestions.contains(&cand) {
            suggestions.push(cand);
        }
    }
    suggestions
}

fn is_plausible_suggestion(
    orig_lower: &str,
    orig_fold: &str,
    orig_chars: usize,
    cand: &str,
    mode: SpellingMode,
) -> bool {
    let cand_lower = cand.to_lowercase();
    let cand_fold = fold_diacritics(&cand_lower);
    if cand_fold == orig_fold {
        return true;
    }
    // Never suggest dropping a negation/reversative prefix to produce the exact antonym
    // ("unobservable" -> "observable", "desynchronization" -> "synchronization").
    if orig_chars >= 7 {
        let neg_prefixes: &[&str] = match mode {
            SpellingMode::English => &[
                "un", "non", "in", "im", "ir", "il", "dis", "de", "mis", "anti",
            ],
            SpellingMode::German => &["un", "nicht", "miss", "anti", "des", "de"],
            SpellingMode::French => &[
                "in", "im", "ir", "il", "dé", "dés", "mé", "més", "non", "anti",
            ],
        };
        if neg_prefixes.iter().any(|p| {
            orig_lower
                .strip_prefix(p)
                .is_some_and(|rest| rest.chars().count() >= 5 && rest == cand_lower)
        }) {
            return false;
        }
    }
    if cand.contains(' ') || cand.contains('-') {
        let joined: String = cand_lower
            .chars()
            .filter(|c| !matches!(c, ' ' | '-'))
            .collect();
        if joined == orig_lower {
            return true;
        }
        return damerau_levenshtein(orig_lower, &cand_lower) <= 2 && orig_chars >= 6;
    }
    let dist = damerau_levenshtein(orig_lower, &cand_lower);
    let fold_dist = damerau_levenshtein(orig_fold, &cand_fold);
    let max_len = orig_chars.max(cand_lower.chars().count());
    if dist >= 4 && fold_dist > 2 {
        return false;
    }
    if dist == 3 {
        if max_len < 8 {
            return false;
        }
        let same_start = orig_fold
            .chars()
            .zip(cand_fold.chars())
            .take(2)
            .any(|(a, b)| a == b);
        let same_end = orig_fold
            .chars()
            .rev()
            .zip(cand_fold.chars().rev())
            .take(2)
            .any(|(a, b)| a == b);
        if !same_start && !same_end {
            return false;
        }
        // Reject distant swaps where the leading 3 characters are completely unrelated
        // ("Reasoning" -> "Streaming", "diarization" -> "notarization", "osmorégulation" -> "autorégulation").
        let head_match = orig_fold
            .chars()
            .zip(cand_fold.chars())
            .take(3)
            .filter(|(a, b)| a == b)
            .count();
        if head_match == 0 && orig_fold.chars().next() != cand_fold.chars().next() {
            return false;
        }
    }
    true
}

fn fold_diacritics(s: &str) -> String {
    s.nfd()
        .filter(|&c| !matches!(c as u32, 0x0300..=0x036F))
        .collect()
}

fn damerau_levenshtein(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let n = a.len();
    let m = b.len();
    if n == 0 {
        return m;
    }
    if m == 0 {
        return n;
    }
    let mut dp = vec![vec![0usize; m + 1]; n + 1];
    for (i, row) in dp.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in dp[0].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=n {
        for j in 1..=m {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            let mut val = (dp[i - 1][j] + 1)
                .min(dp[i][j - 1] + 1)
                .min(dp[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                val = val.min(dp[i - 2][j - 2] + 1);
            }
            dp[i][j] = val;
        }
    }
    dp[n][m]
}
