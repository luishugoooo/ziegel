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

pub(super) fn strip_french_elision_stem(word: &str) -> Option<&str> {
    strip_french_elision(word).map(|(_, rest)| rest)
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
/// an extra letter, doubled-letter deletion, or adjacent swap are stronger evidence than a substitution.
fn internal_slip(input: &str, candidate: &str) -> bool {
    let a: Vec<char> = input.chars().collect();
    let b: Vec<char> = candidate.chars().collect();
    if a.len() < 4 || b.len() < 4 || a.first() != b.first() || a.last() != b.last() {
        return false;
    }
    if b.len() > a.len() {
        return true;
    }
    if a.len() == b.len() {
        return a.iter().zip(&b).filter(|(x, y)| x != y).count() == 2;
    }
    if a.len() == b.len() + 1 {
        let mut i = 0;
        while i < b.len() && a[i] == b[i] {
            i += 1;
        }
        let del = a[i];
        return (i > 0 && a[i - 1] == del) || (i + 1 < a.len() && a[i + 1] == del);
    }
    false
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
        .any(|e| e.morph.intersects(MorphTag::DET))
        || (german
            && matches!(
                prev_lower.as_str(),
                "im" | "am" | "zum" | "zur" | "vom" | "beim" | "ins" | "ans" | "aufs"
            ));
    let prev_is_func = prev_is_det
        || (german
            && prev_analyses.iter().any(|e| {
                e.morph
                    .intersects(MorphTag::PREP | MorphTag::CONJ | MorphTag::ADV | MorphTag::PRON)
            }));
    let after_upper = after.trim_start().starts_with(char::is_uppercase);
    let prev_is_name_particle = matches!(
        prev_lower.as_str(),
        "von" | "van" | "de" | "del" | "della" | "di" | "da" | "du" | "al" | "el" | "ibn" | "bin"
    );
    // A capitalized surname directly after a nobility/patronymic particle
    // ("von Mises", "de Maillet", "al-Tusi", "ibn Sina") is an explicit proper name.
    if prev_is_name_particle && !german && !initial {
        return true;
    }
    let name_sequence = after_upper
        || prev_is_name_particle
        || (!prev_is_func && prev.starts_with(char::is_uppercase) && prev.len() > 1);
    if german {
        // A determiner or inflected adjective provides independent evidence for
        // an ordinary noun, unless followed by another capitalized word in a
        // multi-word foreign title/proper name ("das Semantic Web"). Keep real
        // 1-edit common-noun repairs even before a German appositive noun
        // ("im Hauatfach Psychologie" -> "Hauptfach", "des Oberbegrifffs Rechtssicherheit").
        let has_1edit_common_noun = suggestions.iter().take(3).any(|s| {
            s.chars().all(char::is_alphabetic)
                && damerau_levenshtein(&lower, &s.to_lowercase()) == 1
                && lexicon
                    .lookup(s)
                    .iter()
                    .any(|e| e.morph.contains(MorphTag::NOUN))
        });
        if (prev_is_det && (!after_upper || has_1edit_common_noun))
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
        // Flag missing diacritics ("Ecole" -> "École"), but never strip an authentic
        // accent from an accented foreign name/loanword ("Ampère" -> "Ampere", "Lemaître" -> "Lemaitre").
        if fold_diacritics(&lower) == fold_diacritics(&candidate) {
            return !(mode == SpellingMode::English && !word.is_ascii() && s.is_ascii());
        }
        let distance = damerau_levenshtein(&lower, &candidate);
        // Preserve internal typos even in a title or a multi-word name, but do not treat
        // short doubled-letter deletions inside non-German names ("Bogd Khaan" -> "Khan")
        // as typos.
        if distance == 1
            && internal_slip(&lower, &candidate)
            && (candidate.chars().count() >= lower.chars().count()
                || (german && lower.chars().count() >= 8))
            && (!name_sequence || initial || lower.chars().count() >= 5)
        {
            return true;
        }
        if name_sequence && !initial {
            return false;
        }
        if initial || german {
            distance <= 1
                || (distance == 2 && lower.chars().count() >= 8)
                || (mode == SpellingMode::English
                    && english_ally_slip_bonus(&lower, &candidate) > 0)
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

fn whole_word_known(
    dictionary: &Dictionary,
    lexicon: &Lexicon,
    word: &str,
    mode: SpellingMode,
) -> bool {
    if dictionary.check(word) || attested(lexicon, word, mode) {
        return true;
    }
    if mode == SpellingMode::English {
        if !word.is_ascii() && dictionary.check(&fold_diacritics(word)) {
            return true;
        }
        if let Some(stem) = word.strip_suffix("'s")
            && (dictionary.check(stem) || attested(lexicon, stem, mode))
        {
            return true;
        }
    }
    if mode != SpellingMode::German && word.contains('-') && word.starts_with(char::is_uppercase) {
        let lower = word.to_lowercase();
        if dictionary.check(&lower) || attested(lexicon, &lower, mode) {
            return true;
        }
    }
    false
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
        if abbreviation(text, word.start(), word.end())
            || crate::text::is_alphanumeric_fragment(text, word.start(), word.end())
        {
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
        if raw.len() < 64 && whole_word_known(dictionary, lexicon, &raw_norm, mode) {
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
        if body != raw && body.len() < 64 && whole_word_known(dictionary, lexicon, &body_norm, mode)
        {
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
            // In English, accept authentic accented spellings of valid dictionary words
            // ("naïve", "Ampère", "Lemaître", "façade") and possessive "'s" stems.
            if mode == SpellingMode::English
                && ((!normalized.is_ascii() && dictionary.check(&fold_diacritics(&normalized)))
                    || normalized
                        .strip_suffix("'s")
                        .is_some_and(|stem| dictionary.check(stem)))
            {
                continue;
            }
            // In German, accept productive separable-prefix verbs ("mitentscheiden", "mitbestimmen")
            // whose base verb is in the lexicon before checking noun capitalization.
            if german
                && normalized.starts_with(char::is_lowercase)
                && normalized.chars().count() >= 8
                && [
                    "mit", "vor", "nach", "ab", "an", "auf", "aus", "bei", "ein", "los", "weg",
                    "zu", "zurück", "weiter", "zusammen", "gegen", "über", "unter", "durch", "um",
                    "wieder", "fort", "heim", "her", "hin", "fest", "frei", "gleich", "hoch",
                    "klar", "offen", "statt", "teil", "voraus", "vorbei", "vorher",
                ]
                .iter()
                .any(|pre| {
                    normalized.strip_prefix(pre).is_some_and(|stem| {
                        stem.chars().count() >= 5
                            && lexicon
                                .lookup(stem)
                                .iter()
                                .any(|e| e.morph.contains(MorphTag::VERB))
                    })
                })
            {
                continue;
            }
            // Preserve a direct whole-word repair before admitting a
            // productive compound. A plausible split may hide a mistaken
            // linking element or a confusion between related stems.
            let compound = german && academic::german_compound(lexicon, Some(dictionary), part);
            if german && suspended_hyphen {
                // Suspended-hyphen German compounds ("Bildkünste und -medien", "kultur-, sozial-",
                // "Spar- und Anlagekonten"): accept valid noun stems or verb stems before "- und/- oder".
                let before_coord = text[end..].starts_with("- ")
                    && (text[end + 2..].starts_with("und ")
                        || text[end + 2..].starts_with("oder "));
                if dictionary.check(&capitalize(&normalized))
                    || (before_coord
                        && normalized.chars().count() >= 3
                        && dictionary.check(&format!("{}en", normalized.to_lowercase())))
                {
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
                let upper_entries = lexicon.lookup(&upper);
                let upper_is_common_noun = upper_entries
                    .iter()
                    .any(|entry| entry.morph.contains(crate::morph::MorphTag::NOUN));
                let upper_is_proper_only = !upper_entries.is_empty()
                    && !upper_is_common_noun
                    && upper_entries
                        .iter()
                        .all(|entry| entry.morph.contains(crate::morph::MorphTag::PROPER_NOUN));
                if !lower_lex_non_noun
                    && !is_idiom_lower
                    && !upper_is_proper_only
                    && upper != normalized
                    && (!compound || upper_is_common_noun)
                    && dictionary.check(&upper)
                    // Guard typos whose capitalized form happens to be a rare place/surname in
                    // Hunspell ("weingen" -> "Weingen") when a common lowercase word ("wenigen")
                    // is 1 edit away. Evaluate lazily only after all cheap checks pass.
                    && (upper_is_common_noun || {
                        let mut found = false;
                        spelling_variants(&normalized, |v| {
                            if !found && lexicon.freq_rank(v) < 5000 {
                                found = true;
                            }
                        });
                        !found
                    })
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
            // If a German compound's singular stem (dropping trailing -e/-en/-n/-s) is already
            // in the dictionary (e.g. "Gegenstandsbereich" -> "Gegenstandsbereiche"), do not
            // let a Hunspell compound without Fugen-s ("Gegenstandbereiche") override it.
            let plural_of_dict = german
                && part.starts_with(char::is_uppercase)
                && ["e", "en", "n", "s"].iter().any(|suf| {
                    part.strip_suffix(suf)
                        .is_some_and(|s| s.len() >= 8 && dictionary.check(s))
                });
            if compound
                && (plural_of_dict
                    || !suggestions
                        .first()
                        .is_some_and(|s| academic::linking_variant(part, s) && dictionary.check(s)))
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
    let lower = word.to_lowercase();
    if mode == SpellingMode::English {
        // Common English -ally adverb suffix slips ("normaly" -> "normally",
        // "basicly" -> "basically", "musicly" -> "musically", "accidently" -> "accidentally",
        // "eventully" -> "eventually", "spectraly" -> "spectrally", "ergodicly" -> "ergodically").
        for (src, dst) in [
            ("aly", "ally"),
            ("icly", "ically"),
            ("ntly", "ntally"),
            ("ully", "ually"),
            ("allly", "ally"),
            ("alley", "ally"),
            ("alyl", "ally"),
            ("laly", "ally"),
        ] {
            if let Some(stem) = lower.strip_suffix(src)
                && stem.len() >= 2
            {
                let candidate = format!("{stem}{dst}");
                let cased = if orig_cap {
                    match_case(part, &candidate)
                } else {
                    candidate
                };
                if !candidates.iter().any(|c| c == &cased)
                    && (dictionary.check(&cased)
                        || academic::technical_english(&cased, dictionary, lexicon))
                {
                    candidates.push(cased);
                }
            }
        }
    }

    let mut add = |value: &str| {
        let lower_val = if orig_cap {
            Some(value.to_lowercase())
        } else {
            None
        };
        let probe = lower_val.as_deref().unwrap_or(value);
        let in_lex = lexicon.find_word_id(value).is_some()
            || (orig_cap && lexicon.find_word_id(probe).is_some());
        let derived_en_ally = !in_lex
            && mode == SpellingMode::English
            && probe.ends_with("ally")
            && probe.len() >= 6
            && (lexicon.find_word_id(&probe[..probe.len() - 2]).is_some()
                || (probe.ends_with("ically")
                    && lexicon.find_word_id(&probe[..probe.len() - 4]).is_some()));
        if in_lex || derived_en_ally {
            let cased = if orig_cap && lexicon.find_word_id(value).is_none() {
                match_case(part, probe)
            } else {
                value.to_owned()
            };
            if !candidates.iter().any(|c| c == &cased)
                && (dictionary.check(&cased)
                    || mode == SpellingMode::English
                        && academic::technical_english(&cased, dictionary, lexicon))
            {
                candidates.push(cased);
            }
        }
    };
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
        academic::compound_candidates(lexicon, dictionary, word, candidates);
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
            "dont" => Some("don't"),
            "doesnt" => Some("doesn't"),
            "didnt" => Some("didn't"),
            "cant" => Some("can't"),
            "wont" => Some("won't"),
            "isnt" => Some("isn't"),
            "arent" => Some("aren't"),
            "wasnt" => Some("wasn't"),
            "werent" => Some("weren't"),
            "hasnt" => Some("hasn't"),
            "havent" => Some("haven't"),
            "hadnt" => Some("hadn't"),
            "couldnt" => Some("couldn't"),
            "wouldnt" => Some("wouldn't"),
            "shouldnt" => Some("shouldn't"),
            "mustnt" => Some("mustn't"),
            "youre" => Some("you're"),
            "theyre" => Some("they're"),
            "thats" => Some("that's"),
            "whats" => Some("what's"),
            "whos" => Some("who's"),
            "heres" => Some("here's"),
            "theres" => Some("there's"),
            "youve" => Some("you've"),
            "theyve" => Some("they've"),
            "weve" => Some("we've"),
            "couldve" => Some("could've"),
            "wouldve" => Some("would've"),
            "shouldve" => Some("should've"),
            "youll" => Some("you'll"),
            "theyll" => Some("they'll"),
            "youd" => Some("you'd"),
            "theyd" => Some("they'd"),
            "ive" => Some("I've"),
            "im" => Some("I'm"),
            "familys" => Some("families"),
            "choosed" => Some("chose"),
            "docter" => Some("doctor"),
            "docters" => Some("doctors"),
            "publically" => Some("publicly"),
            _ => None,
        };
        if let Some(first) = preferred {
            let cased = if first.starts_with("I'") {
                first.to_owned()
            } else {
                match_case(part, first)
            };
            suggestions.push(cased);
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
        let lower_norm = normalized.to_lowercase();
        for (src, dst) in [("sceptic", "skeptic"), ("skeptic", "sceptic")] {
            if let Some(rest) = lower_norm.strip_prefix(src) {
                let alt = match_case(part, &format!("{dst}{rest}"));
                if dictionary.check(&alt) || academic::technical_english(&alt, dictionary, lexicon)
                {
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
    let stage1_len = candidates.len();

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
            || (d == 2
                && fd <= 2
                && orig_chars >= 6
                && (lexicon.find_word_id(cand).is_some()
                    || (mode == SpellingMode::English
                        && english_ally_slip_bonus(&orig_lower, &cand_lower) > 0)))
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

    // Only check whether a high-frequency 1-edit candidate exists when there is actually
    // a diacritic-only candidate that could be a rare homograph ("écore", "éros", "Pâti").
    let has_diacritic_cand = candidates.iter().any(|cand| {
        !cand.contains(' ')
            && !cand.contains('-')
            && fold_diacritics(&cand.to_lowercase()) == orig_fold
    });
    let has_common_1edit = has_diacritic_cand
        && candidates.iter().any(|cand| {
            if cand.contains(' ') || cand.contains('-') {
                return false;
            }
            let cl = cand.to_lowercase();
            let direct = lexicon.freq_rank(cand).min(lexicon.freq_rank(&cl));
            damerau_levenshtein(&orig_lower, &cl) == 1
                && (direct < 2000
                    || (direct >= 5000 && effective_freq_rank(lexicon, cand, &cl) < 2000))
        });

    let mut scored: Vec<(i32, i32, usize, String)> = candidates
        .into_iter()
        .enumerate()
        .filter(|(_, cand)| {
            is_plausible_suggestion(&orig_lower, &orig_fold, orig_chars, cand, mode)
        })
        .map(|(cand_idx, cand)| {
            let cand_lower = cand.to_lowercase();
            let cand_fold = fold_diacritics(&cand_lower);
            let dist = damerau_levenshtein(&orig_lower, &cand_lower) as i32;
            let fold_dist = damerau_levenshtein(&orig_fold, &cand_fold) as i32;
            let in_lexicon = lexicon.find_word_id(&cand).is_some()
                || lexicon.find_word_id(&cand_lower).is_some();
            let direct_freq = lexicon.freq_rank(&cand).min(lexicon.freq_rank(&cand_lower)) as i32;
            let eff_freq = if dist <= 1 && direct_freq >= 5000 && in_lexicon {
                effective_freq_rank(lexicon, &cand, &cand_lower) as i32
            } else {
                direct_freq
            };
            // Lower score is better:
            // - Primary: edit distance + edit-type prior (adjacent transpositions & interior
            //   insertions beat first-letter changes / deletions)
            // - Secondary: lexicalized word in lexicon > synthetic Hunspell compound; penalize splits
            // - Tertiary: bounded frequency rank (0..=10) so frequency breaks ties without
            //   overriding stronger edit-type evidence (like transpositions)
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
            let ally_bonus = if mode == SpellingMode::English {
                english_ally_slip_bonus(&orig_lower, &cand_lower)
            } else {
                0
            };
            let lex_penalty = if in_lexicon
                || (mode == SpellingMode::English
                    && cand_lower.ends_with("ally")
                    && !cand.contains(' ')
                    && !cand.contains('-')
                    && (dictionary.check(&cand)
                        || academic::technical_english(&cand, dictionary, lexicon)))
            {
                0
            } else if !cand.contains(' ') && !cand.contains('-') && dictionary.check(&cand) {
                8
            } else {
                10
            };
            let freq_score = if direct_freq < 500 {
                0
            } else if direct_freq < 2000 {
                2
            } else if direct_freq < 10000 {
                4
            } else if direct_freq < 35000 {
                6
            } else if direct_freq < 65535 {
                8
            } else {
                10
            };
            let is_german_ss_sz =
                mode == SpellingMode::German && cand_lower.replace('ß', "ss") == orig_lower;
            let is_diacritic_only = fold_dist == 0 || is_german_ss_sz;
            let edit_cost = if is_diacritic_only {
                if !is_german_ss_sz && has_common_1edit && direct_freq >= 15000 {
                    // Rare diacritic homograph ("écore", "Pâti") vs top-2000 1-edit ("encore", "Parti")
                    14 + dist
                } else {
                    2 + dist
                }
            } else {
                dist * 14 + fold_dist * 6
            };
            let slip_bonus = if dist == 1 {
                edit_type_bonus(&orig_lower, &cand_lower)
            } else {
                0
            }
            .max(ally_bonus);
            // Only apply Hunspell order to Stage-2/3 Hunspell candidates, NOT to Stage-1
            // `fast_lexicon_candidates` which are enumerated in arbitrary alphabetical order.
            let order_penalty = if cand_idx >= stage1_len {
                ((cand_idx - stage1_len).min(6)) as i32
            } else {
                0
            };
            let score = edit_cost - slip_bonus
                + split_penalty
                + case_penalty
                + lex_penalty
                + freq_score
                + order_penalty;
            (score, direct_freq.min(eff_freq), cand_idx, cand)
        })
        .collect();

    scored.sort_by_key(|(score, freq, idx, _)| (*score, *freq, *idx));
    for (_, _, _, cand) in scored {
        if !suggestions.contains(&cand) {
            suggestions.push(cand);
        }
    }
    suggestions
}

/// Frequency rank of `cand` or its most frequent lemma (with a +500 offset so direct
/// high-frequency forms always outrank lemma-inferred forms).
fn effective_freq_rank(lexicon: &Lexicon, cand: &str, cand_lower: &str) -> u16 {
    let direct = lexicon.freq_rank(cand).min(lexicon.freq_rank(cand_lower));
    if direct < 5000 {
        return direct;
    }
    let mut best = direct;
    for entry in lexicon
        .lookup(cand)
        .iter()
        .chain(lexicon.lookup(cand_lower).iter())
    {
        let lemma = lexicon.lemma_str(entry.lemma_id);
        let lr = lexicon.freq_rank(lemma).saturating_add(500);
        if lr < best {
            best = lr;
        }
    }
    best
}

fn is_vowel(c: char) -> bool {
    matches!(
        c,
        'a' | 'e'
            | 'i'
            | 'o'
            | 'u'
            | 'y'
            | 'ä'
            | 'ö'
            | 'ü'
            | 'é'
            | 'è'
            | 'ê'
            | 'ë'
            | 'à'
            | 'â'
            | 'ù'
            | 'û'
            | 'î'
            | 'ï'
            | 'ô'
            | 'œ'
    )
}

/// Strong orthographic slip bonus for common English `-ally` adverb errors:
/// - Missing doubled `l` (`normaly` -> `normally`, `generaly` -> `generally`, `spectraly` -> `spectrally`)
/// - Naive `-ic + ly` (`basicly` -> `basically`, `specificly` -> `specifically`, `musicly` -> `musically`)
/// - Dropped `-al-` before `-ly` (`accidently` -> `accidentally`, `fundamently` -> `fundamentally`)
/// - Dropped `-a-` in `-ually` (`eventully` -> `eventually`)
fn english_ally_slip_bonus(orig: &str, cand: &str) -> i32 {
    if let Some(stem) = orig.strip_suffix("aly")
        && stem.len() >= 2
        && cand.strip_suffix("ally") == Some(stem)
    {
        return 16;
    }
    if let Some(stem) = orig.strip_suffix("icly")
        && stem.len() >= 2
        && cand.strip_suffix("ically") == Some(stem)
    {
        return 24;
    }
    if let Some(stem) = orig.strip_suffix("ntly")
        && stem.len() >= 4
        && cand.strip_suffix("ntally") == Some(stem)
    {
        return 16;
    }
    if let Some(stem) = orig.strip_suffix("ully")
        && stem.len() >= 2
        && cand.strip_suffix("ually") == Some(stem)
    {
        return 10;
    }
    0
}

/// Edit-type bonus for Damerau-Levenshtein distance 1:
/// - Interior adjacent transposition or interior insertion: strong human typo signal (+7, +8 for doubled letter)
/// - Interior deletion ONLY when removing a doubled letter ("writting" -> "writing"): +5
/// - Interior vowel-for-vowel substitution ("docter" -> "doctor"): +3
/// - Boundary-character change or non-doubled deletion: 0 (avoids "agued" -> "aged", "voitre" -> "votre")
fn edit_type_bonus(orig: &str, cand: &str) -> i32 {
    let a: Vec<char> = orig.chars().collect();
    let b: Vec<char> = cand.chars().collect();
    if a.len() < 4 || b.len() < 4 {
        return 0;
    }
    let same_bounds = a.first() == b.first() && a.last() == b.last();

    if a.len() == b.len() {
        let diffs: Vec<usize> = a
            .iter()
            .zip(b.iter())
            .enumerate()
            .filter_map(|(i, (x, y))| (x != y).then_some(i))
            .collect();
        // Adjacent transposition ("potery" -> "poetry", "rlued" -> "ruled", "Gebrut" -> "Geburt")
        if diffs.len() == 2
            && diffs[1] == diffs[0] + 1
            && a[diffs[0]] == b[diffs[1]]
            && a[diffs[1]] == b[diffs[0]]
        {
            return if same_bounds { 7 } else { 0 };
        }
        // Single-character vowel-for-vowel substitution ("docter" -> "doctor")
        if diffs.len() == 1 && same_bounds {
            let i = diffs[0];
            if is_vowel(a[i]) && is_vowel(b[i]) {
                return 3;
            }
        }
    } else if a.len() + 1 == b.len() {
        // Missing letter in input -> insertion ("haten" -> "hatten", "agued" -> "argued", "brke" -> "broke")
        if !same_bounds {
            return 0;
        }
        let mut i = 0;
        while i < a.len() && a[i] == b[i] {
            i += 1;
        }
        let inserted = b[i];
        let doubles = (i > 0 && b[i - 1] == inserted) || (i + 1 < b.len() && b[i + 1] == inserted);
        return if doubles { 8 } else { 7 };
    } else if b.len() + 1 == a.len() {
        // Extra doubled letter in input -> deletion ("writting" -> "writing")
        if !same_bounds {
            return 0;
        }
        let mut i = 0;
        while i < b.len() && a[i] == b[i] {
            i += 1;
        }
        let deleted = a[i];
        let doubles = (i > 0 && a[i - 1] == deleted) || (i + 1 < a.len() && a[i + 1] == deleted);
        if doubles {
            return 7;
        }
    }
    0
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
        if head_match == 0 {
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
