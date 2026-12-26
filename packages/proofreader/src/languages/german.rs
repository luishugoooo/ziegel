//! In-house German grammar, case/article, verb-complex, and confusable linters
//! built on `Document`, `Lexicon`, and `MorphTag`.

use crate::doc::{Document, Token, TokenKind};
use crate::expr::{Linter, for_each_sentence, match_case};
use crate::lexicon::Lexicon;
use crate::morph::MorphTag;
use crate::{Finding, Kind};

mod agreement;
mod clauses;

pub(super) fn linters() -> Vec<Box<dyn Linter>> {
    vec![
        Box::new(SubjectVerbLinter),
        Box::new(CaseArticleLinter),
        Box::new(agreement::Agreement),
        Box::new(VerbComplexLinter),
        Box::new(ConfusableLinter),
        Box::new(clauses::Clauses),
        Box::new(StyleLinter),
    ]
}

// ---------------------------------------------------------------------------
// Shared German morphological helpers
// ---------------------------------------------------------------------------

fn is_subord_conj(w: &str) -> bool {
    matches!(
        w,
        "dass"
            | "weil"
            | "obwohl"
            | "während"
            | "wenn"
            | "falls"
            | "bevor"
            | "nachdem"
            | "damit"
            | "seit"
            | "seitdem"
            | "ob"
            | "sobald"
            | "solange"
            | "indem"
            | "bis"
    )
}

fn is_main_clause_start(tokens: &[Token], idx: usize) -> bool {
    if idx == 0 {
        return true;
    }
    let prev = &tokens[idx - 1];
    if matches!(prev.text.as_str(), ";" | ":" | "—" | "–") {
        return true;
    }
    if prev.is_word() {
        match prev.lower.as_str() {
            "und" | "oder" | "aber" | "denn" => return true,
            // Only treat `doch` as a clause coordinator after punctuation (not as a mid-clause
            // modal particle like "dass es doch die Möglichkeiten gibt" or "du kannst mir doch...").
            "doch"
                if idx >= 2 && matches!(tokens[idx - 2].text.as_str(), "," | ";" | ":" | "—") =>
            {
                return true;
            }
            _ => {}
        }
    }
    false
}

fn is_de_preposition(tok: &Token) -> bool {
    tok.is_word()
        && (tok.has_entry(MorphTag::PREP)
            || matches!(
                tok.lower.as_str(),
                "aus"
                    | "in"
                    | "im"
                    | "an"
                    | "am"
                    | "auf"
                    | "bei"
                    | "beim"
                    | "mit"
                    | "nach"
                    | "von"
                    | "vom"
                    | "zu"
                    | "zum"
                    | "zur"
                    | "für"
                    | "durch"
                    | "gegen"
                    | "ohne"
                    | "um"
                    | "über"
                    | "unter"
                    | "vor"
                    | "hinter"
                    | "neben"
                    | "zwischen"
                    | "wegen"
                    | "trotz"
                    | "während"
            ))
}

/// Skip a German prepositional phrase or genitive attribute (`der Studie`, `des Labors`,
/// `aus dem Labor`, `in der Tabelle`) starting at `idx`.
fn skip_de_modifier(tokens: &[Token], mut idx: usize) -> usize {
    if idx >= tokens.len() {
        return idx;
    }
    let first = &tokens[idx];
    let is_genitive_attr =
        first.is_word() && matches!(first.lower.as_str(), "der" | "des" | "einer" | "eines");
    if !is_de_preposition(first) && !is_genitive_attr {
        return idx;
    }
    idx += 1;
    // Optional article after preposition
    if !is_genitive_attr
        && idx < tokens.len()
        && matches!(
            tokens[idx].lower.as_str(),
            "der"
                | "die"
                | "das"
                | "den"
                | "dem"
                | "des"
                | "ein"
                | "eine"
                | "einen"
                | "einem"
                | "einer"
                | "eines"
                | "diesem"
                | "dieser"
                | "diesen"
                | "dieses"
        )
    {
        idx += 1;
    }
    // Optional adjectives + head noun (stop at noun!)
    let mut steps = 0;
    while idx < tokens.len() && steps < 4 {
        let t = &tokens[idx];
        if t.is_word() && t.is_capitalized && t.has_entry(MorphTag::NOUN | MorphTag::EMPTY) {
            return idx + 1;
        }
        if t.is_word() && (t.has_entry(MorphTag::ADJ) || t.kind == TokenKind::Number) {
            idx += 1;
            steps += 1;
        } else {
            break;
        }
    }
    idx
}

/// Returns `(definite_article_forms, indefinite_article_forms)` for `(case, number, gender)`.
fn article_for(
    case: MorphTag,
    num: MorphTag,
    gender: MorphTag,
    indefinite: bool,
) -> Option<&'static str> {
    if num == MorphTag::PLURAL {
        if indefinite {
            return None;
        }
        return match case {
            MorphTag::NOMINATIVE | MorphTag::ACCUSATIVE => Some("die"),
            MorphTag::DATIVE => Some("den"),
            MorphTag::GENITIVE => Some("der"),
            _ => None,
        };
    }
    match (indefinite, case, gender) {
        (false, MorphTag::NOMINATIVE, MorphTag::MASCULINE) => Some("der"),
        (false, MorphTag::NOMINATIVE, MorphTag::FEMININE) => Some("die"),
        (false, MorphTag::NOMINATIVE, MorphTag::NEUTER) => Some("das"),
        (false, MorphTag::ACCUSATIVE, MorphTag::MASCULINE) => Some("den"),
        (false, MorphTag::ACCUSATIVE, MorphTag::FEMININE) => Some("die"),
        (false, MorphTag::ACCUSATIVE, MorphTag::NEUTER) => Some("das"),
        (false, MorphTag::DATIVE, MorphTag::MASCULINE | MorphTag::NEUTER) => Some("dem"),
        (false, MorphTag::DATIVE, MorphTag::FEMININE) => Some("der"),
        (false, MorphTag::GENITIVE, MorphTag::MASCULINE | MorphTag::NEUTER) => Some("des"),
        (false, MorphTag::GENITIVE, MorphTag::FEMININE) => Some("der"),
        (true, MorphTag::NOMINATIVE, MorphTag::MASCULINE | MorphTag::NEUTER) => Some("ein"),
        (true, MorphTag::NOMINATIVE, MorphTag::FEMININE) => Some("eine"),
        (true, MorphTag::ACCUSATIVE, MorphTag::MASCULINE) => Some("einen"),
        (true, MorphTag::ACCUSATIVE, MorphTag::FEMININE) => Some("eine"),
        (true, MorphTag::ACCUSATIVE, MorphTag::NEUTER) => Some("ein"),
        (true, MorphTag::DATIVE, MorphTag::MASCULINE | MorphTag::NEUTER) => Some("einem"),
        (true, MorphTag::DATIVE, MorphTag::FEMININE) => Some("einer"),
        (true, MorphTag::GENITIVE, MorphTag::MASCULINE | MorphTag::NEUTER) => Some("eines"),
        (true, MorphTag::GENITIVE, MorphTag::FEMININE) => Some("einer"),
        _ => None,
    }
}

/// Parse an article token into possible `(case, number, gender)` triples.
fn article_slots(word: &str) -> &'static [(MorphTag, MorphTag, MorphTag)] {
    use MorphTag as M;
    match word {
        "der" => &[
            (M::NOMINATIVE, M::SINGULAR, M::MASCULINE),
            (M::DATIVE, M::SINGULAR, M::FEMININE),
            (M::GENITIVE, M::SINGULAR, M::FEMININE),
            (M::GENITIVE, M::PLURAL, M::MASCULINE),
            (M::GENITIVE, M::PLURAL, M::FEMININE),
            (M::GENITIVE, M::PLURAL, M::NEUTER),
        ],
        "die" => &[
            (M::NOMINATIVE, M::SINGULAR, M::FEMININE),
            (M::ACCUSATIVE, M::SINGULAR, M::FEMININE),
            (M::NOMINATIVE, M::PLURAL, M::MASCULINE),
            (M::NOMINATIVE, M::PLURAL, M::FEMININE),
            (M::NOMINATIVE, M::PLURAL, M::NEUTER),
            (M::ACCUSATIVE, M::PLURAL, M::MASCULINE),
            (M::ACCUSATIVE, M::PLURAL, M::FEMININE),
            (M::ACCUSATIVE, M::PLURAL, M::NEUTER),
        ],
        "das" => &[
            (M::NOMINATIVE, M::SINGULAR, M::NEUTER),
            (M::ACCUSATIVE, M::SINGULAR, M::NEUTER),
        ],
        "den" => &[
            (M::ACCUSATIVE, M::SINGULAR, M::MASCULINE),
            (M::DATIVE, M::PLURAL, M::MASCULINE),
            (M::DATIVE, M::PLURAL, M::FEMININE),
            (M::DATIVE, M::PLURAL, M::NEUTER),
        ],
        "dem" => &[
            (M::DATIVE, M::SINGULAR, M::MASCULINE),
            (M::DATIVE, M::SINGULAR, M::NEUTER),
        ],
        "des" => &[
            (M::GENITIVE, M::SINGULAR, M::MASCULINE),
            (M::GENITIVE, M::SINGULAR, M::NEUTER),
        ],
        "ein" => &[
            (M::NOMINATIVE, M::SINGULAR, M::MASCULINE),
            (M::NOMINATIVE, M::SINGULAR, M::NEUTER),
            (M::ACCUSATIVE, M::SINGULAR, M::NEUTER),
        ],
        "eine" => &[
            (M::NOMINATIVE, M::SINGULAR, M::FEMININE),
            (M::ACCUSATIVE, M::SINGULAR, M::FEMININE),
        ],
        "einen" => &[(M::ACCUSATIVE, M::SINGULAR, M::MASCULINE)],
        "einem" => &[
            (M::DATIVE, M::SINGULAR, M::MASCULINE),
            (M::DATIVE, M::SINGULAR, M::NEUTER),
        ],
        "einer" => &[
            (M::DATIVE, M::SINGULAR, M::FEMININE),
            (M::GENITIVE, M::SINGULAR, M::FEMININE),
        ],
        "eines" => &[
            (M::GENITIVE, M::SINGULAR, M::MASCULINE),
            (M::GENITIVE, M::SINGULAR, M::NEUTER),
        ],
        _ => &[],
    }
}

fn noun_matches(noun: &Token, case: MorphTag, num: MorphTag, gender: MorphTag) -> bool {
    noun.analyses.iter().any(|e| {
        e.morph.contains(MorphTag::NOUN)
            && e.morph.contains(case)
            && e.morph.contains(num)
            && e.morph.contains(gender)
    })
}

/// Unique singular gender of a German noun if unambiguous across its noun entries.
fn noun_singular_gender(noun: &Token) -> Option<MorphTag> {
    let mut found = MorphTag::EMPTY;
    for e in &noun.analyses {
        if e.morph.contains(MorphTag::NOUN | MorphTag::SINGULAR) {
            found |= e.morph & MorphTag::GENDER_MASK;
        }
    }
    if found.0.count_ones() == 1 {
        Some(found)
    } else {
        None
    }
}

/// Synthesize a German finite verb form matching `(person, number, tense)` via the lexicon.
fn synthesize_de_verb(
    lex: &Lexicon,
    verb: &Token,
    person: MorphTag,
    number: MorphTag,
) -> Option<String> {
    // Determine tense from the existing verb token: preterite (`PAST`) vs present (`PRESENT`).
    let is_past_only = verb.has_entry(MorphTag::VERB | MorphTag::PAST | MorphTag::INDICATIVE)
        && !verb.has_entry(MorphTag::VERB | MorphTag::PRESENT | MorphTag::INDICATIVE)
        && !verb.has_entry(MorphTag::VERB | MorphTag::INFINITIVE);
    let tense = if is_past_only {
        MorphTag::PAST
    } else {
        MorphTag::PRESENT
    };

    // Already agrees?
    let needed = MorphTag::VERB | MorphTag::FINITE | MorphTag::INDICATIVE | tense | person | number;
    if verb.has_entry(needed) {
        return None;
    }

    // Also allow valid preterite / subjunctive / imperative if it already matches person+number.
    if verb.has_entry(MorphTag::VERB | MorphTag::FINITE | person | number) {
        return None;
    }

    // Must be a verb (finite or infinitive, not a noun/adj/adv).
    let lid = verb
        .lemma_matching(MorphTag::VERB | MorphTag::FINITE | tense)
        .or_else(|| verb.lemma_matching(MorphTag::VERB | MorphTag::INFINITIVE))
        .or_else(|| verb.lemma_matching(MorphTag::VERB))?;

    let target = lex
        .inflect(
            lid,
            MorphTag::VERB | MorphTag::FINITE | MorphTag::INDICATIVE | tense | person | number,
            MorphTag::SUBORD_VERB,
        )
        .or_else(|| {
            lex.inflect(
                lid,
                MorphTag::VERB | MorphTag::FINITE | MorphTag::INDICATIVE | tense | person | number,
                MorphTag::EMPTY,
            )
        })?;

    if target.eq_ignore_ascii_case(&verb.text) {
        None
    } else {
        Some(target.to_owned())
    }
}

// ---------------------------------------------------------------------------
// 1. German subject–verb agreement (pronouns + NPs with PP/genitive skipping)
// ---------------------------------------------------------------------------

struct SubjectVerbLinter;

impl Linter for SubjectVerbLinter {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        for_each_sentence(doc, |_, tokens| {
            // A. Personal pronoun subjects in main clauses
            for i in 0..tokens.len().saturating_sub(1) {
                if !is_main_clause_start(tokens, i) {
                    continue;
                }
                let subj = &tokens[i];
                let verb = &tokens[i + 1];
                if !subj.is_word() || !verb.is_word() {
                    continue;
                }
                // Guard subordinate clauses where verb goes to end.
                if i > 0 && is_subord_conj(&tokens[i - 1].lower) {
                    continue;
                }
                // "Ihr alter Job" and coordinated subjects like "Anna und ich".
                if (subj.lower == "ihr" && (verb.is_capitalized || verb.has_entry(MorphTag::ADJ)))
                    || (i >= 2
                        && matches!(tokens[i - 1].lower.as_str(), "und" | "oder")
                        && (tokens[i - 2].is_capitalized
                            || matches!(
                                tokens[i - 2].lower.as_str(),
                                "du" | "er" | "sie" | "ich" | "wir"
                            )))
                {
                    continue;
                }
                let (person, number) = match subj.lower.as_str() {
                    "ich" => (MorphTag::FIRST, MorphTag::SINGULAR),
                    "du" => (MorphTag::SECOND, MorphTag::SINGULAR),
                    "er" => (MorphTag::THIRD, MorphTag::SINGULAR),
                    // Guard German Vorfeld expletive "Es" with a post-verbal plural subject
                    // ("Es verbleiben jedoch viele Graphen-Eigenschaften...", "Es sind/waren/werden...").
                    "es" if !(matches!(verb.lower.as_str(), "sind" | "waren" | "werden")
                        || (i == 0
                            && tokens.len() > i + 2
                            && verb.has_entry(
                                MorphTag::VERB
                                    | MorphTag::FINITE
                                    | MorphTag::THIRD
                                    | MorphTag::PLURAL,
                            ))) =>
                    {
                        (MorphTag::THIRD, MorphTag::SINGULAR)
                    }
                    "wir" => (MorphTag::FIRST, MorphTag::PLURAL),
                    "man" => (MorphTag::THIRD, MorphTag::SINGULAR),
                    // Guard sentence-initial dative singular feminine `Ihr` ("Ihr gelangen wundervolle Fotos",
                    // "Ihr entsprechen in der Religionswissenschaft...").
                    "ihr"
                        if i == 0
                            && !matches!(
                                verb.lower.as_str(),
                                "gelang"
                                    | "gelangen"
                                    | "gefiel"
                                    | "gefielen"
                                    | "fehlte"
                                    | "fehlten"
                                    | "blieb"
                                    | "blieben"
                                    | "schien"
                                    | "schienen"
                                    | "half"
                                    | "halfen"
                                    | "passte"
                                    | "passten"
                                    | "reichte"
                                    | "reichten"
                                    | "entging"
                                    | "entgingen"
                                    | "entsprach"
                                    | "entsprachen"
                                    | "entspricht"
                                    | "entsprechen"
                                    | "folgte"
                                    | "folgten"
                                    | "folgt"
                                    | "folgen"
                                    | "gehörte"
                                    | "gehörten"
                                    | "gehört"
                                    | "gehören"
                                    | "diente"
                                    | "dienten"
                                    | "dient"
                                    | "dienen"
                                    | "stand"
                                    | "standen"
                                    | "steht"
                                    | "stehen"
                                    | "lag"
                                    | "lagen"
                                    | "liegt"
                                    | "liegen"
                                    | "war"
                                    | "waren"
                                    | "ist"
                                    | "sind"
                                    | "wurde"
                                    | "wurden"
                            ) =>
                    {
                        (MorphTag::SECOND, MorphTag::PLURAL)
                    }
                    _ => continue,
                };
                if !verb.has_entry(MorphTag::VERB)
                    || verb.has_entry(MorphTag::PREP)
                    || verb.has_entry(MorphTag::ADV)
                    || verb.has_entry(MorphTag::PRON)
                    || verb.has_entry(MorphTag::CONJ)
                {
                    continue;
                }
                if let Some(fix) = synthesize_de_verb(doc.lexicon, verb, person, number) {
                    out.push(Finding::new(
                        verb.range.clone(),
                        "de.subject-verb",
                        Kind::Grammar,
                        format!("Das Verb muss zu „{}“ passen.", subj.text),
                        vec![match_case(&verb.text, &fix)],
                    ));
                }
            }

            // B. Clause-initial noun-phrase subjects + optional PP/genitive attribute
            for i in 0..tokens.len().saturating_sub(2) {
                if !is_main_clause_start(tokens, i) {
                    continue;
                }
                let art = &tokens[i];
                if !art.is_word()
                    || !matches!(
                        art.lower.as_str(),
                        "der" | "die" | "das" | "ein" | "eine" | "dieser" | "diese" | "dieses"
                    )
                {
                    continue;
                }
                // Optional cardinal numeral or adjective before noun ("Diese drei Leidenschaften hat ...")
                let mut n_idx = i + 1;
                if tokens.get(n_idx).is_some_and(|t| {
                    t.kind == TokenKind::Number
                        || matches!(
                            t.lower.as_str(),
                            "zwei"
                                | "drei"
                                | "vier"
                                | "fünf"
                                | "sechs"
                                | "sieben"
                                | "acht"
                                | "neun"
                                | "zehn"
                                | "beide"
                                | "beiden"
                                | "viele"
                                | "vielen"
                                | "einige"
                                | "einigen"
                                | "mehrere"
                        )
                }) {
                    n_idx += 1;
                }
                if tokens
                    .get(n_idx)
                    .is_some_and(|t| t.is_word() && !t.is_capitalized && t.has_entry(MorphTag::ADJ))
                {
                    n_idx += 1;
                }
                let Some(noun) = tokens.get(n_idx) else {
                    continue;
                };
                if !noun.is_word() || !noun.is_capitalized || !noun.has_entry(MorphTag::NOUN) {
                    continue;
                }

                // Determine whether `(art, noun)` is unambiguously nominative singular or plural.
                let slots = match art.lower.as_str() {
                    "dieser" => article_slots("der"),
                    "diese" => article_slots("die"),
                    "dieses" => article_slots("das"),
                    w => article_slots(w),
                };
                let mut can_nom_sing = false;
                let mut can_nom_plur = false;

                for &(case, num, gender) in slots {
                    if case == MorphTag::NOMINATIVE && noun_matches(noun, case, num, gender) {
                        if num == MorphTag::SINGULAR {
                            can_nom_sing = true;
                        } else {
                            can_nom_plur = true;
                        }
                    }
                }
                // Guard fronted dative NPs like "Der Frau gefällt das."
                if !can_nom_sing && !can_nom_plur {
                    continue;
                }
                if can_nom_sing && can_nom_plur {
                    continue;
                }
                let number = if can_nom_plur {
                    MorphTag::PLURAL
                } else {
                    MorphTag::SINGULAR
                };

                // Skip up to 2 optional PPs or genitive attributes
                // (`aus dem Labor`, `dieser Welle des Feminismus`).
                let mut v_idx = n_idx + 1;
                for _ in 0..2 {
                    if v_idx < tokens.len() {
                        let next_v = skip_de_modifier(tokens, v_idx);
                        if next_v > v_idx {
                            v_idx = next_v;
                        } else {
                            break;
                        }
                    }
                }
                // Don't cross conjunctions ("Der Bericht und die Tabelle ...")
                if tokens
                    .get(v_idx)
                    .is_some_and(|t| matches!(t.lower.as_str(), "und" | "oder" | ","))
                {
                    continue;
                }
                // After a coordinator the apparent subject may also be a second
                // object or part of a coordinated subject.
                if i > 0 && matches!(tokens[i - 1].lower.as_str(), "und" | "oder" | "denn") {
                    continue;
                }
                let Some(verb) = tokens.get(v_idx) else {
                    continue;
                };
                // Fronted objects ("Diese Bücher lese ich", "Diese Methode verwenden viele Forscher",
                // "Die Ergebnisse zeigt Abbildung 2") and collective heads with a plural complement
                // permit other agreement.
                let syncretic_nom_acc = !matches!(art.lower.as_str(), "der" | "ein" | "dieser");
                let post_verbal_subject = syncretic_nom_acc
                    && !matches!(verb.lower.as_str(), "hat" | "ist" | "war")
                    && tokens.get(v_idx + 1).is_some_and(|t| {
                        t.is_word()
                            && (t.is_capitalized
                                || t.has_entry(MorphTag::DET)
                                || t.has_entry(MorphTag::ADJ)
                                || t.has_entry(MorphTag::NUM)
                                || (is_de_preposition(t) && verb.has_entry(MorphTag::MODAL))
                                || matches!(
                                    t.lower.as_str(),
                                    "viele"
                                        | "einige"
                                        | "mehrere"
                                        | "alle"
                                        | "beide"
                                        | "manche"
                                        | "wenige"
                                        | "verschiedene"
                                        | "zahlreiche"
                                ))
                    });
                if post_verbal_subject
                    || tokens.get(v_idx + 1).is_some_and(|t| {
                        matches!(
                            t.lower.as_str(),
                            "ich" | "du" | "wir" | "er" | "man" | "sie" | "ihr"
                        )
                    })
                    || (v_idx > n_idx + 1
                        && matches!(
                            noun.lower.as_str(),
                            "mehrheit" | "menge" | "zahl" | "teil" | "reihe" | "gruppe"
                        ))
                    || (verb.has_entry(MorphTag::SUBJUNCTIVE)
                        && !verb.has_entry(MorphTag::INDICATIVE))
                {
                    continue;
                }
                // A postposed plural predicate nominative determines copula number
                // ("Ein Beispiel sind alternative Penicillin-Bindeproteine", "Der Grund sind die Kosten").
                if matches!(verb.lower.as_str(), "sind" | "waren" | "wären")
                    && tokens.get(v_idx + 1).is_some_and(|t| {
                        matches!(t.lower.as_str(), "die" | "diese" | "seine" | "ihre")
                            || t.has_entry(MorphTag::ADJ | MorphTag::PLURAL)
                            || t.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                    })
                {
                    continue;
                }
                // Guard `zu + infinitive` ("die menschliche Existenz zu ergründen") and bare
                // infinitive fragments without sentence-ending punctuation ("das Fürchten lehren").
                if v_idx > 0 && tokens[v_idx - 1].lower == "zu" {
                    continue;
                }
                if v_idx == tokens.len() - 1
                    && verb.has_entry(MorphTag::VERB | MorphTag::INFINITIVE)
                    && tokens.len() <= 4
                {
                    continue;
                }
                if !verb.is_word()
                    || verb.is_capitalized
                    || !verb.has_entry(MorphTag::VERB)
                    || verb.has_entry(MorphTag::PRES_PART)
                    || (verb.has_entry(MorphTag::PAST_PART) && !verb.has_entry(MorphTag::FINITE))
                {
                    continue;
                }
                // Guard impersonal `es gibt` ("dass es doch die Möglichkeiten gibt").
                if verb.lower == "gibt" && tokens[..i].iter().rev().take(6).any(|t| t.lower == "es")
                {
                    continue;
                }
                // Guard words that are adverbs/prepositions/conjunctions.
                if verb.has_entry(MorphTag::ADV)
                    || verb.has_entry(MorphTag::PREP)
                    || verb.has_entry(MorphTag::CONJ)
                {
                    continue;
                }
                if let Some(fix) = synthesize_de_verb(doc.lexicon, verb, MorphTag::THIRD, number) {
                    out.push(Finding::new(
                        verb.range.clone(),
                        "de.subject-verb",
                        Kind::Grammar,
                        format!("Das Verb muss zu „{}“ passen.", noun.text),
                        vec![match_case(&verb.text, &fix)],
                    ));
                }
            }

            // C. Bare unambiguously-plural subject noun at sentence start
            //    ("Eltern habe nicht nur...", "Kinder spielt...", "Menschen hat...")
            //    Require direct lexicon attestation so unknown surnames (e.g. "Vorländer"
            //    falling back to compound suffix "Länder") and singular Greek/Latin -os
            //    nouns ("Demos") are not forced into plural agreement.
            if tokens.len() >= 3 {
                let first = &tokens[0];
                let verb = &tokens[1];
                if first.is_word()
                    && first.is_capitalized
                    && !first.is_all_caps
                    && doc.lexicon.find_word_id(&first.text).is_some()
                    && !matches!(
                        first.lower.as_str(),
                        "demos" | "mythos" | "ethos" | "logos" | "kosmos" | "topos" | "pathos"
                    )
                    && first.has_entry(MorphTag::NOUN | MorphTag::PLURAL | MorphTag::NOMINATIVE)
                    && !first.has_entry(MorphTag::NOUN | MorphTag::SINGULAR)
                    && !first.has_entry(MorphTag::PROPER_NOUN)
                    && verb.is_word()
                    && !verb.is_capitalized
                    && verb.has_entry(MorphTag::VERB | MorphTag::FINITE | MorphTag::INDICATIVE)
                    && !verb.any(
                        MorphTag::ADV
                            | MorphTag::PREP
                            | MorphTag::CONJ
                            | MorphTag::PRES_PART
                            | MorphTag::PAST_PART,
                    )
                    && !matches!(
                        tokens[2].lower.as_str(),
                        "ich" | "du" | "er" | "sie" | "es" | "wir" | "ihr" | "man"
                    )
                    && let Some(fix) =
                        synthesize_de_verb(doc.lexicon, verb, MorphTag::THIRD, MorphTag::PLURAL)
                {
                    out.push(Finding::new(
                        verb.range.clone(),
                        "de.subject-verb",
                        Kind::Grammar,
                        format!("Das Verb muss zu „{}“ passen.", first.text),
                        vec![match_case(&verb.text, &fix)],
                    ));
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// 2. German case, gender, and article agreement
// ---------------------------------------------------------------------------

struct CaseArticleLinter;

impl Linter for CaseArticleLinter {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        for_each_sentence(doc, |_, tokens| {
            for i in 0..tokens.len().saturating_sub(1) {
                let art = &tokens[i];
                if !art.is_word() {
                    continue;
                }
                let aw = art.lower.as_str();
                if agreement::ambiguous_start(tokens, i) {
                    continue;
                }
                // With a plural definite article, possessive, or "keine",
                // attributive adjectives take -en in nominative and accusative.
                if matches!(
                    aw,
                    "die"
                        | "diese"
                        | "keine"
                        | "meine"
                        | "deine"
                        | "ihre"
                        | "seine"
                        | "unsere"
                        | "eure"
                ) && let Some(noun) = tokens.get(i + 2)
                    && noun.is_capitalized
                    && noun.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                    && !noun.has_entry(MorphTag::NOUN | MorphTag::SINGULAR | MorphTag::FEMININE)
                {
                    let adj = &tokens[i + 1];
                    let fix = format!("{}n", adj.lower);
                    if !adj.is_capitalized
                        && adj.lower.ends_with('e')
                        && adj.has_entry(MorphTag::ADJ)
                        && doc
                            .lexicon
                            .lookup(&fix)
                            .iter()
                            .any(|e| e.morph.contains(MorphTag::ADJ | MorphTag::PLURAL))
                    {
                        out.push(Finding::new(
                            adj.range.clone(),
                            "de.plural-adjective",
                            Kind::Grammar,
                            "Nach diesem Artikel endet das Adjektiv im Plural auf „-en“.",
                            vec![fix],
                        ));
                    }
                }
                let slots = article_slots(aw);
                if slots.is_empty() {
                    continue;
                }
                let indefinite = aw.starts_with("ein");

                // Find following optional adjective + head noun (capitalized `SUB`).
                let mut adj_idx = None;
                let mut n_idx = i + 1;
                if tokens
                    .get(n_idx)
                    .is_some_and(|t| t.is_word() && !t.is_capitalized && t.has_entry(MorphTag::ADJ))
                {
                    adj_idx = Some(n_idx);
                    n_idx += 1;
                }
                let Some(noun) = tokens.get(n_idx) else {
                    continue;
                };
                if !noun.is_word() || !noun.is_capitalized || !noun.has_entry(MorphTag::NOUN) {
                    continue;
                }

                if tokens
                    .get(n_idx + 1)
                    .is_some_and(|next| next.is_capitalized)
                    || doc.text[noun.range.end..].starts_with('-')
                {
                    continue; // multiword name or suspended compound ("die Tier- und Pflanzenwelt")
                }
                if agreement::variable_noun(art, noun) || agreement::ambiguous_start(tokens, i) {
                    continue;
                }
                // Determine required case from preceding preposition, copula, transitive verb, or sentence start.
                let prev = (i > 0).then(|| tokens[i - 1].lower.as_str());
                let prev2 = (i >= 2).then(|| tokens[i - 2].lower.as_str());

                let required_case = match prev {
                    // Guard postposition `nach` ("meiner Meinung nach ein großes Thema")
                    Some("nach") if agreement::is_postposition_nach(tokens, i) => None,
                    // Unambiguous dative prepositions
                    Some("mit" | "aus" | "bei" | "nach" | "seit" | "von" | "zu" | "außer") => {
                        Some(MorphTag::DATIVE)
                    }
                    // Unambiguous accusative prepositions
                    Some("für" | "durch" | "gegen" | "ohne" | "um") => Some(MorphTag::ACCUSATIVE),
                    // Wechselpräpositionen governed by static/verb context:
                    // "arbeitet an einem Projekt", "diskutiert über ein Problem"
                    Some("an")
                        if matches!(
                            prev2,
                            Some(
                                "arbeitet"
                                    | "arbeiten"
                                    | "arbeite"
                                    | "liegt"
                                    | "liegen"
                                    | "nimmt"
                                    | "nehmen"
                            )
                        ) =>
                    {
                        Some(MorphTag::DATIVE)
                    }
                    Some("über")
                        if matches!(
                            prev2,
                            Some(
                                "diskutiert"
                                    | "diskutieren"
                                    | "berichtet"
                                    | "berichten"
                                    | "spricht"
                                    | "sprechen"
                            )
                        ) =>
                    {
                        Some(MorphTag::ACCUSATIVE)
                    }
                    // Werden/sein may introduce the future or passive with a dative complement
                    // ("wird der industriellen Revolution eine Bedeutung zugeschrieben",
                    // "ist dem ... ähnlich").
                    Some("wird" | "werden")
                        if tokens[n_idx + 1..]
                            .iter()
                            .any(|t| t.has_entry(MorphTag::INFINITIVE)) =>
                    {
                        None
                    }
                    Some(
                        "ist" | "war" | "sind" | "waren" | "wird" | "wurde" | "werden" | "wurden",
                    ) if slots
                        .iter()
                        .any(|&(c, n, g)| c == MorphTag::DATIVE && noun_matches(noun, c, n, g)) =>
                    {
                        None
                    }
                    // Copula -> nominative
                    Some("ist" | "war" | "wird" | "sind" | "waren" | "bleibt" | "bleiben") => {
                        Some(MorphTag::NOMINATIVE)
                    }
                    // Require evidence of a preceding subject before assigning
                    // accusative. Inversion ("Heute hat der Mann Zeit") and
                    // dative complements ("Sie hat dem Kind geholfen") are common.
                    Some(
                        "habe" | "hast" | "hat" | "haben" | "habt" | "sehe" | "sieht" | "sehen"
                        | "brauche" | "braucht" | "brauchen" | "liefert" | "liefern" | "sucht"
                        | "suchen" | "suche" | "zeigt" | "zeigen" | "enthält" | "enthalten"
                        | "enthielt" | "prüft" | "prüfen" | "findet" | "finden" | "kauft"
                        | "kaufen",
                    ) => {
                        let fronted_pp = i > 2
                            && tokens[i - 2].is_capitalized
                            && tokens[i - 2].has_entry(MorphTag::NOUN)
                            && {
                                // Check whether `tokens[i - 2]` is the object of a fronted
                                // prepositional phrase ("Im großen Ganzen hat der Feminismus...",
                                // "In den letzten Jahren hat der Anteil...", "Zum Beispiel hat ein...").
                                let mut k = i - 2;
                                let mut is_pp = false;
                                while k > 0 && i - 2 - k < 8 {
                                    k -= 1;
                                    let t = &tokens[k];
                                    if !t.is_word()
                                        || matches!(
                                            t.lower.as_str(),
                                            "und" | "oder" | "aber" | "denn" | "sondern"
                                        )
                                    {
                                        break;
                                    }
                                    if matches!(
                                        t.lower.as_str(),
                                        "in" | "im"
                                            | "ins"
                                            | "an"
                                            | "am"
                                            | "ans"
                                            | "auf"
                                            | "aufs"
                                            | "zu"
                                            | "zum"
                                            | "zur"
                                            | "bei"
                                            | "beim"
                                            | "von"
                                            | "vom"
                                            | "mit"
                                            | "aus"
                                            | "nach"
                                            | "vor"
                                            | "für"
                                            | "durch"
                                            | "über"
                                            | "unter"
                                            | "seit"
                                            | "während"
                                            | "trotz"
                                            | "wegen"
                                            | "zwischen"
                                            | "ohne"
                                            | "gegen"
                                            | "um"
                                            | "neben"
                                            | "hinter"
                                    ) {
                                        is_pp = true;
                                        break;
                                    }
                                }
                                is_pp
                            };
                        // Check if the fronted NP before `hat/haben` is actually a fronted
                        // accusative object ("Diesen Stoff hat der Nürnberger...",
                        // "die Arbeitswelt und die Politik hat der Fußball...").
                        let fronted_acc_obj = i >= 3
                            && (matches!(
                                tokens[i - 3].lower.as_str(),
                                "den"
                                    | "einen"
                                    | "diesen"
                                    | "keinen"
                                    | "meinen"
                                    | "seinen"
                                    | "ihren"
                                    | "unseren"
                                    | "jeden"
                                    | "welchen"
                            ) || (matches!(aw, "der" | "ein" | "dieser")
                                && matches!(
                                    prev,
                                    Some(
                                        "hat"
                                            | "haben"
                                            | "hatte"
                                            | "hatten"
                                            | "habe"
                                            | "hätte"
                                            | "hätten"
                                    )
                                )
                                && slots.iter().any(|&(c, n, g)| {
                                    c == MorphTag::NOMINATIVE && noun_matches(noun, c, n, g)
                                })
                                && (tokens[..i - 1].iter().any(|t| t.lower == "und")
                                    || tokens[n_idx + 1..].iter().take(24).any(|t| {
                                        t.has_entry(MorphTag::PAST_PART)
                                            || t.has_entry(MorphTag::VERB | MorphTag::INFINITIVE)
                                    }))));
                        let subject_before = matches!(
                            prev2,
                            Some("ich" | "du" | "er" | "sie" | "wir" | "es" | "man" | "ihr")
                        ) || (i > 2
                            && tokens[i - 2].is_capitalized
                            && tokens[i - 2].has_entry(MorphTag::NOUN)
                            && !fronted_pp
                            && !fronted_acc_obj);
                        let dative = slots
                            .iter()
                            .any(|&(c, n, g)| c == MorphTag::DATIVE && noun_matches(noun, c, n, g));
                        if (!subject_before
                            && slots.iter().any(|&(c, n, g)| noun_matches(noun, c, n, g)))
                            || (dative
                                && tokens[n_idx + 1..]
                                    .iter()
                                    .take(12)
                                    .take_while(|t| t.is_word())
                                    .any(|t| t.has_entry(MorphTag::PAST_PART)))
                        {
                            continue;
                        }
                        Some(MorphTag::ACCUSATIVE)
                    }
                    // Sentence-initial: only flag if `(art, noun)` matches NO valid case at all
                    // (e.g., "Der Auto" is impossible in every case, whereas "Der Frau gefällt" is valid DAT!).
                    None => {
                        let any_valid = slots.iter().any(|&(c, n, g)| noun_matches(noun, c, n, g));
                        if any_valid {
                            continue;
                        }
                        Some(MorphTag::NOMINATIVE)
                    }
                    _ => None,
                };

                let Some(req_case) = required_case else {
                    continue;
                };

                // Check if current `(art, noun)` already agrees in `req_case`.
                let agrees = slots
                    .iter()
                    .any(|&(c, n, g)| c == req_case && noun_matches(noun, c, n, g));
                if agrees {
                    continue;
                }

                // Guard plural nouns after dative/accusative prepositions where article may be plural.
                let Some(gender) = noun_singular_gender(noun) else {
                    continue;
                };
                let is_sing_noun =
                    noun.has_entry(MorphTag::NOUN | MorphTag::SINGULAR | req_case | gender);
                if !is_sing_noun {
                    continue;
                }
                // Extra check: if an adjective sits between article and noun, verify the noun isn't
                // plural-only here.
                if let Some(ai) = adj_idx
                    && !tokens[ai].has_entry(MorphTag::ADJ | MorphTag::SINGULAR)
                {
                    continue;
                }

                if let Some(expected) =
                    article_for(req_case, MorphTag::SINGULAR, gender, indefinite)
                    && expected != aw
                {
                    out.push(Finding::new(
                        art.range.clone(),
                        "de.article",
                        Kind::Grammar,
                        format!("Prüfen Sie Artikel und Kasus von „{}“.", noun.text),
                        vec![match_case(&art.text, expected)],
                    ));
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// 3. German verb complexes (perfect & passive past participles)
// ---------------------------------------------------------------------------

struct VerbComplexLinter;

impl Linter for VerbComplexLinter {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        for_each_sentence(doc, |_, tokens| {
            // Find the last word token of the sentence (right before `.`, `!`, `?` or `,`).
            let Some(last_idx) = tokens.iter().rposition(|t| t.is_word()) else {
                return;
            };
            if last_idx < 2 {
                return;
            }
            let last = &tokens[last_idx];
            // A. Modal verb in V2 + clause-final finite verb that should be an infinitive
            //    ("Ich möchte eine gute Dolmetscherin werde." -> "werden",
            //     "konnte die Verantwortung nicht allein trägt." -> "tragen").
            if !last.is_capitalized
                && last.has_entry(MorphTag::VERB | MorphTag::FINITE)
                && !last.has_entry(MorphTag::VERB | MorphTag::INFINITIVE)
                && !last.has_entry(MorphTag::PAST_PART)
                && !last.has_entry(MorphTag::ADJ)
                && !last.has_entry(MorphTag::ADV)
                && !last.has_entry(MorphTag::PREP)
                && !tokens[..last_idx]
                    .iter()
                    .any(|t| matches!(t.text.as_str(), "," | ";" | ":" | "–" | "—" | "(" | ")"))
                && tokens[1..last_idx.min(5)].iter().any(|t| {
                    t.is_word()
                        && matches!(
                            t.lower.as_str(),
                            "kann"
                                | "kannst"
                                | "können"
                                | "könnt"
                                | "konnte"
                                | "konnten"
                                | "will"
                                | "willst"
                                | "wollen"
                                | "wollt"
                                | "wollte"
                                | "wollten"
                                | "muss"
                                | "musst"
                                | "müssen"
                                | "müsst"
                                | "musste"
                                | "mussten"
                                | "soll"
                                | "sollst"
                                | "sollen"
                                | "sollt"
                                | "sollte"
                                | "sollten"
                                | "darf"
                                | "darfst"
                                | "dürfen"
                                | "dürft"
                                | "durfte"
                                | "möchte"
                                | "möchtest"
                                | "möchten"
                                | "möchtet"
                        )
                })
                && !tokens[..last_idx].iter().any(|t| {
                    matches!(
                        t.lower.as_str(),
                        "und" | "oder" | "aber" | "sondern" | "denn"
                    )
                })
                && let Some(lid) = last.lemma_matching(MorphTag::VERB | MorphTag::FINITE)
                && let Some(inf) =
                    doc.lexicon
                        .inflect(lid, MorphTag::VERB | MorphTag::INFINITIVE, MorphTag::EMPTY)
                && !inf.eq_ignore_ascii_case(&last.text)
            {
                out.push(Finding::new(
                    last.range.clone(),
                    "de.modal-infinitive",
                    Kind::Grammar,
                    "Nach einem Modalverb steht der Infinitiv.",
                    vec![match_case(&last.text, inf)],
                ));
                return;
            }
            // Candidate must be an infinitive verb and NOT already a valid past participle
            // (which automatically skips "verstanden", "erhalten", "bekommen", etc.),
            // NOT a modal verb ("verwirklicht werden sollen"), and NOT preceded by "zu".
            if !last.has_entry(MorphTag::VERB | MorphTag::INFINITIVE)
                || last.has_entry(MorphTag::PAST_PART)
                || last.has_entry(MorphTag::MODAL)
                || matches!(
                    last.lower.as_str(),
                    "können" | "müssen" | "wollen" | "sollen" | "dürfen" | "mögen"
                )
                || last.is_capitalized
                || matches!(tokens[last_idx - 1].lower.as_str(), "zu" | "als" | "wie")
            {
                return;
            }
            // Don't fire if punctuation or a coordinating conjunction splits multiple clauses
            // ("Wir sind hier und arbeiten.", "Das ist klar; wir beginnen.").
            if tokens[..last_idx].iter().any(|t| {
                matches!(t.text.as_str(), "," | ";" | ":" | "–" | "—" | "(" | ")")
                    || matches!(
                        t.lower.as_str(),
                        "und" | "oder" | "aber" | "sondern" | "denn"
                    )
            }) {
                return;
            }
            // Guard modal / perception / causative / motion auxiliaries anywhere in the clause.
            let has_modal_or_inf_trigger = tokens[..last_idx].iter().any(|t| {
                t.has_entry(MorphTag::MODAL)
                    || matches!(
                        t.lower.as_str(),
                        "kann"
                            | "kannst"
                            | "können"
                            | "könnt"
                            | "konnte"
                            | "konnten"
                            | "will"
                            | "willst"
                            | "wollen"
                            | "wollt"
                            | "wollte"
                            | "wollten"
                            | "muss"
                            | "musst"
                            | "müssen"
                            | "müsst"
                            | "musste"
                            | "mussten"
                            | "soll"
                            | "sollst"
                            | "sollen"
                            | "sollt"
                            | "sollte"
                            | "sollten"
                            | "darf"
                            | "darfst"
                            | "dürfen"
                            | "dürft"
                            | "durfte"
                            | "mag"
                            | "möchte"
                            | "möchten"
                            | "lässt"
                            | "lassen"
                            | "ließ"
                            | "sieht"
                            | "sah"
                            | "hört"
                            | "hörte"
                            | "hilft"
                            | "half"
                            | "bleibt"
                            | "blieb"
                            | "geht"
                            | "ging"
                    )
            });
            if has_modal_or_inf_trigger {
                return;
            }

            // Look for governing auxiliary in verb-second position (indices 1..=4).
            let aux = tokens[1..last_idx.min(5)]
                .iter()
                .enumerate()
                .find(|(_, t)| {
                    t.is_word()
                        && matches!(
                            t.lower.as_str(),
                            "habe"
                                | "hast"
                                | "hat"
                                | "haben"
                                | "habt"
                                | "hatte"
                                | "hatten"
                                | "bin"
                                | "bist"
                                | "ist"
                                | "sind"
                                | "seid"
                                | "war"
                                | "waren"
                                | "wurde"
                                | "wurden"
                                | "wird"
                                | "werden"
                        )
                });
            let Some((rel_aux_idx, aux_tok)) = aux else {
                return;
            };
            let aux_idx = 1 + rel_aux_idx;

            // Distinguish German future active ("Er wird das Buch morgen lesen",
            // "Wir werden die Ergebnisse ... diskutieren") from passive error
            // ("Der Versuch wird morgen wiederholen").
            if matches!(aux_tok.lower.as_str(), "wird" | "werden") {
                let first_is_animate_pron = matches!(
                    tokens[0].lower.as_str(),
                    "ich" | "du" | "er" | "sie" | "wir" | "ihr" | "man"
                );
                // If there is a noun phrase between `wird/werden` and the final verb, it could be
                // an accusative object of a future-tense active verb ("wird das Buch lesen").
                let has_middle_noun = tokens[aux_idx + 1..last_idx]
                    .iter()
                    .any(|t| t.is_word() && t.is_capitalized && t.has_entry(MorphTag::NOUN));
                if first_is_animate_pron
                    || has_middle_noun
                    || matches!(last.lower.as_str(), "werden" | "sein" | "haben")
                {
                    return;
                }
            }

            // Synthesize the past participle from the German lexicon!
            let Some(lid) = last.lemma_matching(MorphTag::VERB | MorphTag::INFINITIVE) else {
                return;
            };
            let pa2 = doc
                .lexicon
                .inflect(
                    lid,
                    MorphTag::PAST_PART | MorphTag::PREDICATIVE,
                    MorphTag::EMPTY,
                )
                .or_else(|| {
                    doc.lexicon
                        .inflect(lid, MorphTag::VERB | MorphTag::PAST_PART, MorphTag::EMPTY)
                });
            if let Some(participle) = pa2
                && !participle.eq_ignore_ascii_case(&last.text)
            {
                out.push(Finding::new(
                    last.range.clone(),
                    "de.participle",
                    Kind::Grammar,
                    "Nach diesem Hilfsverb steht das Partizip II.",
                    vec![match_case(&last.text, participle)],
                ));
            }
        });
    }
}

// ---------------------------------------------------------------------------
// 4. German confusables: das/dass, seit/seid, als/wie, verb+preposition
// ---------------------------------------------------------------------------

struct ConfusableLinter;

const DASS_INTRO_VERBS: &[&str] = &[
    "glaube",
    "glauben",
    "glaubt",
    "denke",
    "denken",
    "denkt",
    "hoffe",
    "hoffen",
    "hofft",
    "weiß",
    "wissen",
    "wisst",
    "zeigen",
    "zeigt",
    "zeigte",
    "zeigten",
    "beweisen",
    "beweist",
    "bewies",
    "bedeutet",
    "bedeuten",
    "sagt",
    "sagen",
    "sagte",
    "bestätigt",
    "bestätigen",
    "festgestellt",
    "vermuten",
    "vermutet",
    "annehmen",
    "nimmt",
];

impl Linter for ConfusableLinter {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        for_each_sentence(doc, |_, tokens| {
            for i in 0..tokens.len() {
                let tok = &tokens[i];
                if !tok.is_word() {
                    continue;
                }
                let w = tok.lower.as_str();

                // 1. Missing comma before `dass` (or `das` + subject pronoun):
                //    "Die Daten zeigen dass...", "Ich glaube das er recht hat."
                if DASS_INTRO_VERBS.contains(&w)
                    && (!tok.is_capitalized || i == 0)
                    && let Some(next) = tokens.get(i + 1)
                {
                    if next.lower == "dass" {
                        out.push(Finding::new(
                            tok.range.start..next.range.end,
                            "de.dass-clause",
                            Kind::Grammar,
                            "Der Nebensatz mit „dass“ wird durch ein Komma getrennt.",
                            vec![format!("{}, dass", tok.text)],
                        ));
                    } else if next.lower == "das"
                        && tokens.get(i + 2).is_some_and(|n2| {
                            matches!(
                                n2.lower.as_str(),
                                "ich" | "du" | "er" | "sie" | "es" | "wir" | "ihr" | "man"
                            )
                        })
                    {
                        out.push(Finding::new(
                            tok.range.start..next.range.end,
                            "de.dass-clause",
                            Kind::Grammar,
                            "Der Nebensatz beginnt mit „dass“ und wird durch ein Komma getrennt.",
                            vec![format!("{}, dass", tok.text)],
                        ));
                    } else if next.is_punct(",")
                        && tokens.get(i + 2).is_some_and(|n2| n2.lower == "das")
                        && tokens.get(i + 3).is_some_and(|n3| {
                            n3.is_word()
                                && (matches!(
                                    n3.lower.as_str(),
                                    "der"
                                        | "die"
                                        | "das"
                                        | "ein"
                                        | "eine"
                                        | "ich"
                                        | "du"
                                        | "er"
                                        | "sie"
                                        | "es"
                                        | "wir"
                                        | "ihr"
                                        | "man"
                                        | "diese"
                                        | "dieser"
                                        | "dieses"
                                        | "unsere"
                                        | "unser"
                                ) || n3.is_capitalized)
                        })
                    {
                        // "Wir wissen, das die Zeit knapp ist." -> "dass"
                        let das_tok = &tokens[i + 2];
                        out.push(Finding::new(
                            das_tok.range.clone(),
                            "de.das-dass",
                            Kind::Grammar,
                            "Hier leitet die Konjunktion „dass“ einen Nebensatz ein.",
                            vec![match_case(&das_tok.text, "dass")],
                        ));
                    }
                }

                // 2. Relative clause after neuter singular noun: "Das Modell, dass wir verwenden..." -> "das"
                if w == "dass"
                    && i >= 2
                    && tokens[i - 1].is_punct(",")
                    && tokens[i - 2].is_capitalized
                    // Only commit to a relative clause with a closing comma.
                    // Abstract nouns frequently take genuine content clauses.
                    && tokens[i+1..].iter().take(16).any(|t|t.is_punct(","))
                    && !matches!(tokens[i-2].lower.as_str(), "problem"|"gefühl"|"argument"|"glück"|"risiko"|"wissen"|"zeichen"|"recht"|"ziel"|"ergebnis"|"versprechen"|"gerücht"|"bewusstsein"|"verbrechen"|"beispiel"|"verständnis"|"interesse"|"prinzip"|"vertrauen"|"pech"|"indiz"|"signal"|"phänomen"|"fazit"|"bild"|"anliegen")
                    && noun_singular_gender(&tokens[i - 2]) == Some(MorphTag::NEUTER)
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "de.das-dass",
                        Kind::Grammar,
                        "Nach einem sächlichen Substantiv steht das Relativpronomen „das“.",
                        vec![match_case(&tok.text, "das")],
                    ));
                }

                // 3. `seit` vs `seid`
                if w == "seid"
                    && let Some(next) = tokens.get(i + 1)
                    && matches!(
                        next.lower.as_str(),
                        "dem"
                            | "gestern"
                            | "heute"
                            | "damals"
                            | "langem"
                            | "kurzem"
                            | "jahren"
                            | "monaten"
                            | "wochen"
                            | "tagen"
                            | "stunden"
                            | "sommer"
                            | "winter"
                            | "frühjahr"
                            | "herbst"
                            | "montag"
                            | "dienstag"
                            | "mittwoch"
                            | "donnerstag"
                            | "freitag"
                            | "samstag"
                            | "sonntag"
                            | "januar"
                            | "februar"
                            | "märz"
                            | "april"
                            | "mai"
                            | "juni"
                            | "juli"
                            | "august"
                            | "september"
                            | "oktober"
                            | "november"
                            | "dezember"
                            | "einigen"
                            | "mehreren"
                            | "vielen"
                    )
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "de.seit-seid",
                        Kind::Grammar,
                        "„Seit“ bezeichnet einen Zeitraum; „seid“ ist eine Verbform.",
                        vec![match_case(&tok.text, "seit")],
                    ));
                }

                if w == "seit" && i + 1 < tokens.len() && tokens[i + 1].lower == "ihr" {
                    // Guard subordinate "Seit ihr hier seid, ..." (has another finite verb before comma/end).
                    let has_clause_verb = tokens[i + 2..]
                        .iter()
                        .take_while(|t| !t.is_punct(",") && !t.is_punct("."))
                        .any(|t| {
                            matches!(
                                t.lower.as_str(),
                                "seid" | "habt" | "wart" | "werdet" | "arbeitet" | "kommt" | "geht"
                            )
                        });
                    if !has_clause_verb {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "de.seit-seid",
                            Kind::Grammar,
                            "„Seid“ ist die Verbform zu „ihr“.",
                            vec![match_case(&tok.text, "seid")],
                        ));
                    }
                }

                if w == "seit"
                    && i > 0
                    && tokens[i - 1].lower == "ihr"
                    && is_main_clause_start(tokens, i - 1)
                {
                    // "Ihr seit herzlich eingeladen." -> "seid"
                    // Guard time expressions ("Ihr seit gestern...", "ihr seit Monaten/2015...").
                    let next_is_time = tokens.get(i + 1).is_some_and(|n| {
                        n.kind == TokenKind::Number
                            || matches!(
                                n.lower.as_str(),
                                "gestern"
                                    | "heute"
                                    | "dem"
                                    | "der"
                                    | "einem"
                                    | "einer"
                                    | "langem"
                                    | "kurzem"
                                    | "jahren"
                                    | "monaten"
                                    | "wochen"
                                    | "tagen"
                                    | "stunden"
                                    | "vielen"
                                    | "einigen"
                                    | "mehreren"
                            )
                    });
                    if !next_is_time {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "de.seit-seid",
                            Kind::Grammar,
                            "„Seid“ ist die Verbform zu „ihr“.",
                            vec![match_case(&tok.text, "seid")],
                        ));
                    }
                }

                // 4. Comparative adjective + `wie` -> `als` ("schneller wie", "genauer wie", "größer wie")
                if w == "wie" && i > 0 {
                    let prev = &tokens[i - 1];
                    let predicative_context = i >= 2
                        && matches!(
                            tokens[i - 2].lower.as_str(),
                            "ist"
                                | "war"
                                | "wird"
                                | "sind"
                                | "waren"
                                | "bleibt"
                                | "bleiben"
                                | "deutlich"
                                | "viel"
                                | "wesentlich"
                                | "etwas"
                                | "noch"
                                | "weit"
                        );
                    if prev.is_word()
                        && prev.has_entry(MorphTag::ADJ | MorphTag::COMPARATIVE)
                        && (predicative_context
                            || !prev.has_entry(MorphTag::ADJ | MorphTag::POSITIVE))
                    {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "de.als-wie",
                            Kind::Grammar,
                            "Nach einem Komparativ steht „als“ statt „wie“.",
                            vec![match_case(&tok.text, "als")],
                        ));
                    }
                }

                // 5. German verb + preposition government
                if w == "an" && i > 0 {
                    // "interessieren uns an" -> "für"
                    if i >= 2
                        && matches!(
                            tokens[i - 2].lower.as_str(),
                            "interessiere" | "interessierst" | "interessiert" | "interessieren"
                        )
                        && matches!(
                            tokens[i - 1].lower.as_str(),
                            "mich" | "dich" | "sich" | "uns" | "euch"
                        )
                    {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "de.preposition",
                            Kind::Grammar,
                            "Es heißt „sich interessieren für“.",
                            vec![match_case(&tok.text, "für")],
                        ));
                    }
                    // "basiert an" -> "auf"
                    if matches!(
                        tokens[i - 1].lower.as_str(),
                        "basiert" | "basieren" | "basierte" | "basierten"
                    ) {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "de.preposition",
                            Kind::Grammar,
                            "Es heißt „basieren auf“.",
                            vec![match_case(&tok.text, "auf")],
                        ));
                    }
                    // "hängt an ... ab" -> "von"
                    if matches!(
                        tokens[i - 1].lower.as_str(),
                        "hängt" | "hängen" | "hing" | "hingen"
                    ) && tokens[i + 1..].iter().any(|t| t.lower == "ab")
                    {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "de.preposition",
                            Kind::Grammar,
                            "Es heißt „abhängen von“.",
                            vec![match_case(&tok.text, "von")],
                        ));
                    }
                    // "berichtet an <possessive/det + accusative noun>" -> "über"
                    if matches!(
                        tokens[i - 1].lower.as_str(),
                        "berichtet" | "berichten" | "berichtete" | "berichteten"
                    ) && tokens.get(i + 1).is_some_and(|n| {
                        matches!(
                            n.lower.as_str(),
                            "ihre" | "seine" | "unsere" | "die" | "das" | "einen"
                        )
                    }) {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "de.preposition",
                            Kind::Grammar,
                            "Es heißt „berichten über“.",
                            vec![match_case(&tok.text, "über")],
                        ));
                    }
                }

                // "bedankt sich bei die Unterstützung" -> "für" (while keeping "bei dem Kollegen" clean!)
                if w == "bei"
                    && i >= 2
                    && matches!(
                        tokens[i - 2].lower.as_str(),
                        "bedanke" | "bedankst" | "bedankt" | "bedanken" | "bedankte"
                    )
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "mich" | "dich" | "sich" | "uns" | "euch"
                    )
                    && tokens.get(i + 1).is_some_and(|n| {
                        matches!(n.lower.as_str(), "die" | "das" | "eine" | "einen")
                    })
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "de.preposition",
                        Kind::Grammar,
                        "Man bedankt sich „bei“ einer Person, aber „für“ eine Sache.",
                        vec![match_case(&tok.text, "für")],
                    ));
                }

                // "besteht in drei ... Phasen" -> "aus"
                // Restrict to component nouns so "besteht in vielen Ländern" stays clean.
                if w == "in"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "besteht" | "bestehen" | "bestand" | "bestanden"
                    )
                    && tokens.get(i + 1).is_some_and(|n| {
                        n.kind == TokenKind::Number
                            || matches!(
                                n.lower.as_str(),
                                "zwei" | "drei" | "vier" | "fünf" | "sechs" | "mehreren" | "vielen"
                            )
                    })
                    && tokens[i + 2..tokens.len().min(i + 5)].iter().any(|t| {
                        matches!(
                            t.lower.as_str(),
                            "teilen"
                                | "phasen"
                                | "schritten"
                                | "elementen"
                                | "modulen"
                                | "kapiteln"
                                | "stufen"
                                | "komponenten"
                                | "abschnitten"
                                | "gruppen"
                        )
                    })
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "de.preposition",
                        Kind::Grammar,
                        "Bei Bestandteilen heißt es „bestehen aus“.",
                        vec![match_case(&tok.text, "aus")],
                    ));
                }

                // "warten für" -> "auf"
                if w == "für"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "warte" | "wartest" | "wartet" | "warten" | "wartete" | "warteten"
                    )
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "de.preposition",
                        Kind::Grammar,
                        "Es heißt „warten auf“.",
                        vec![match_case(&tok.text, "auf")],
                    ));
                }

                // "nehmen in ... teil" -> "an"
                if w == "in"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "nehme" | "nimmst" | "nimmt" | "nehmen" | "nehmt" | "nahm" | "nahmen"
                    )
                    && tokens[i + 1..].iter().any(|t| t.lower == "teil")
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "de.preposition",
                        Kind::Grammar,
                        "Es heißt „teilnehmen an“.",
                        vec![match_case(&tok.text, "an")],
                    ));
                }

                // 6. Missing comma before `sondern` ("Es ist nicht Sommer sondern Winter.")
                //    Guard the verb `sondern ... ab` ("Die Drüsen sondern Sekret ab.") by
                //    requiring a preceding negation and no following `ab`.
                if w == "sondern"
                    && i > 0
                    && tokens[i - 1].is_word()
                    && tokens[i - 1].lower != "zu"
                    && tokens[..i].iter().any(|t| {
                        matches!(
                            t.lower.as_str(),
                            "nicht"
                                | "nie"
                                | "niemals"
                                | "nichts"
                                | "weder"
                                | "kaum"
                                | "ohne"
                                | "nirgends"
                        ) || t.lower.starts_with("kein")
                    })
                    && !tokens[i + 1..].iter().take(6).any(|t| t.lower == "ab")
                {
                    let prev = &tokens[i - 1];
                    out.push(Finding::new(
                        prev.range.start..tok.range.end,
                        "de.comma-sondern",
                        Kind::Punctuation,
                        "Vor „sondern“ steht ein Komma.",
                        vec![format!("{}, {}", prev.text, tok.text)],
                    ));
                }

                // 7. `weder ... weder` -> `weder ... noch`
                if w == "weder"
                    && i >= 2
                    && tokens[..i].iter().any(|t| t.lower == "weder")
                    && !tokens[..i].iter().any(|t| t.lower == "noch")
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "de.weder-noch",
                        Kind::Grammar,
                        "Auf „weder“ folgt „noch“.",
                        vec![match_case(&tok.text, "noch")],
                    ));
                }

                // 8. Missing comma after `Um/Ohne/Anstatt ... zu <INF>` before finite verb
                if matches!(w, "um" | "ohne" | "anstatt" | "statt") && i == 0 {
                    for j in 2..tokens.len().saturating_sub(1) {
                        let inf = &tokens[j];
                        // Stop at clause punctuation or an earlier non-infinitive finite verb
                        // ("Um die Frage zu klären, ob das zu tun ist", "Ohne Zweifel hat er ...").
                        if matches!(inf.text.as_str(), "," | ";" | ":" | "–" | "—")
                            || (inf.is_word()
                                && !inf.is_capitalized
                                && inf.has_entry(MorphTag::VERB | MorphTag::FINITE)
                                && !inf.has_entry(MorphTag::VERB | MorphTag::INFINITIVE))
                        {
                            break;
                        }
                        let next = &tokens[j + 1];
                        let is_separable_zu_inf = inf.is_word()
                            && !inf.is_capitalized
                            && inf.lower.rsplit_once("zu").is_some_and(|(pre, stem)| {
                                pre.len() >= 2
                                    && stem.len() >= 4
                                    && doc.lexicon.lookup(stem).iter().any(|e| {
                                        e.morph.contains(MorphTag::VERB | MorphTag::INFINITIVE)
                                    })
                            });
                        let is_zu_inf = inf.is_word()
                            && ((inf.has_entry(MorphTag::VERB | MorphTag::INFINITIVE)
                                && tokens[j - 1].lower == "zu")
                                || is_separable_zu_inf);
                        if is_zu_inf
                            && next.is_word()
                            && !next.is_capitalized
                            && next.has_entry(MorphTag::VERB | MorphTag::FINITE)
                            && !matches!(next.lower.as_str(), "und" | "oder")
                        {
                            out.push(Finding::new(
                                inf.range.start..next.range.end,
                                "de.comma-infinitive",
                                Kind::Punctuation,
                                "Nach einer Infinitivgruppe mit „um/ohne/anstatt … zu“ steht ein Komma.",
                                vec![format!("{}, {}", inf.text, next.text)],
                            ));
                            break;
                        }
                    }
                }

                // 8b. Common German orthography compounds written together ("zuviel" -> "zu viel",
                //     "zuviele" -> "zu viele", "auf jedenfall" -> "auf jeden Fall").
                if matches!(w, "zuviel" | "zuviele") {
                    let fix = if w == "zuviel" { "zu viel" } else { "zu viele" };
                    out.push(Finding::new(
                        tok.range.clone(),
                        "de.orthography",
                        Kind::Grammar,
                        format!("„{fix}“ wird getrennt geschrieben."),
                        vec![match_case(&tok.text, fix)],
                    ));
                }
                if w == "jedenfall" && i > 0 && tokens[i - 1].lower == "auf" {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "de.orthography",
                        Kind::Grammar,
                        "Es heißt „auf jeden Fall“.",
                        vec!["jeden Fall".to_owned()],
                    ));
                }
                // Salutation: "Sehr geehrt Damen und Herren" -> "geehrte"
                if w == "geehrt"
                    && i > 0
                    && tokens[i - 1].lower == "sehr"
                    && tokens
                        .get(i + 1)
                        .is_some_and(|n| matches!(n.text.as_str(), "Damen" | "Frau"))
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "de.adjective-ending",
                        Kind::Grammar,
                        "Es heißt „Sehr geehrte …“.",
                        vec!["geehrte".to_owned()],
                    ));
                }
                // Mid-sentence wrongly capitalized finite auxiliary after unambiguous subject pronoun
                // ("Ich Habe deinen Joghurt..." -> "habe", "Wir Haben..." -> "haben").
                if tok.is_capitalized
                    && !tok.is_all_caps
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "ich" | "du" | "er" | "wir" | "man"
                    )
                    && matches!(
                        tok.text.as_str(),
                        "Habe"
                            | "Hast"
                            | "Hat"
                            | "Haben"
                            | "Hatte"
                            | "Hatten"
                            | "Bin"
                            | "Bist"
                            | "Ist"
                            | "Sind"
                            | "War"
                            | "Waren"
                            | "Kann"
                            | "Kannst"
                            | "Können"
                            | "Konnte"
                            | "Muss"
                            | "Musst"
                            | "Müssen"
                            | "Will"
                            | "Willst"
                            | "Wollen"
                            | "Werde"
                            | "Wirst"
                            | "Wird"
                            | "Werden"
                    )
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "de.verb-case",
                        Kind::Capitalization,
                        "Verben werden im Satzinneren kleingeschrieben.",
                        vec![tok.lower.clone()],
                    ));
                }

                // 8c. Lowercase German noun after unambiguous article when followed by verb/prep/punct
                //     ("eine pause machen" -> "Pause", "Das alter ist" -> "Alter"), catching nouns
                //     whose lowercase homograph is a verb/adj so `spelling.rs` skipped them.
                //     Never fire on adjectives ("eine gerechte und...", "des späten 15.") or
                //     infinitives ("wie das gehen soll", "wer sollte das machen").
                if !tok.is_capitalized
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "eine" | "einen" | "einem" | "einer" | "eines" | "das" | "dem" | "des"
                    )
                    && !(i >= 2 && tokens[i - 2].is_punct(","))
                    && !tok.any(
                        MorphTag::ADV
                            | MorphTag::PREP
                            | MorphTag::CONJ
                            | MorphTag::PRON
                            | MorphTag::DET
                            | MorphTag::INFINITIVE,
                    )
                    // Guard pronoun + 3sg indicative finite verb ("Einer sucht nach Lösungen",
                    // "Eine macht aus...", "Das schloss an...", "Dem stand entgegen") while
                    // still catching nouns whose lowercase homograph is only Konjunktiv I ("eine pause machen").
                    && !tok.has_entry(
                        MorphTag::VERB
                            | MorphTag::FINITE
                            | MorphTag::INDICATIVE
                            | MorphTag::THIRD
                            | MorphTag::SINGULAR,
                    )
                    && (!tok.has_entry(MorphTag::ADJ) || w == "alter")
                    && tokens.get(i + 1).is_some_and(|n| {
                        n.is_word()
                            && !n.is_capitalized
                            && (n.has_entry(MorphTag::VERB)
                                || (n.has_entry(MorphTag::PREP) && !n.has_entry(MorphTag::CONJ)))
                    })
                {
                    let upper = crate::expr::capitalize(&tok.text);
                    let art_slots = article_slots(&tokens[i - 1].lower);
                    let upper_entries = doc.lexicon.lookup(&upper);
                    let agrees_as_noun = !upper_entries.is_empty()
                        && art_slots.iter().any(|&(c, n, g)| {
                            upper_entries.iter().any(|e| {
                                e.morph.contains(MorphTag::NOUN | c | n | g)
                                    && !e.morph.contains(MorphTag::PROPER_NOUN)
                            })
                        });
                    if agrees_as_noun {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "de.noun-case",
                            Kind::Capitalization,
                            "Substantive werden großgeschrieben.",
                            vec![upper],
                        ));
                    }
                }

                // 9. Dative nominalized adjective idioms: `auf den Laufenden` -> `dem`, `aus den Vollen` -> `dem`
                if w == "den"
                    && i > 0
                    && matches!(tokens[i - 1].lower.as_str(), "auf" | "aus")
                    && tokens
                        .get(i + 1)
                        .is_some_and(|n| matches!(n.text.as_str(), "Laufenden" | "Vollen"))
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "de.idiom-case",
                        Kind::Grammar,
                        "Diese feste Wendung steht im Dativ Singular („dem“).",
                        vec![match_case(&tok.text, "dem")],
                    ));
                }

                // 10. Missing comma before explanatory `nämlich` followed by a capitalized list/noun
                //     Guard mid-clause adverbial `nämlich` in subordinate clauses ("Weil Menschen
                //     nämlich Fehler machen") and V1 questions ("Braucht Deutschland nämlich Energie?").
                if w == "nämlich"
                    && i > 0
                    && tokens[i - 1].is_word()
                    && tokens[i - 1].is_capitalized
                    && !tokens[0].has_entry(MorphTag::VERB | MorphTag::FINITE)
                    && tokens
                        .get(i + 1)
                        .is_some_and(|n| n.is_word() && n.is_capitalized)
                    && !tokens[i + 1..].iter().any(|t| {
                        !t.is_capitalized && t.has_entry(MorphTag::VERB | MorphTag::FINITE)
                    })
                {
                    let prev = &tokens[i - 1];
                    out.push(Finding::new(
                        prev.range.start..tok.range.end,
                        "de.comma-naemlich",
                        Kind::Punctuation,
                        "Vor einer Erläuterung mit „nämlich“ steht ein Komma.",
                        vec![format!("{}, {}", prev.text, tok.text)],
                    ));
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// 5. Opt-in German style linter (`options.style = true`)
// ---------------------------------------------------------------------------

struct StyleLinter;

impl Linter for StyleLinter {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        const PHRASES: &[(&[&str], &str, &str)] = &[
            (
                &["zum", "gegenwärtigen", "zeitpunkt"],
                "derzeit",
                "Kürzer und klarer: „derzeit“.",
            ),
            (
                &["aufgrund", "der", "tatsache"],
                "weil",
                "Prüfen Sie eine kürzere Formulierung statt „aufgrund der Tatsache“.",
            ),
        ];
        for_each_sentence(doc, |_, tokens| {
            for &(pat, fix, msg) in PHRASES {
                if tokens.len() < pat.len() {
                    continue;
                }
                for start in 0..=tokens.len() - pat.len() {
                    if pat
                        .iter()
                        .enumerate()
                        .all(|(k, &w)| tokens[start + k].is_word() && tokens[start + k].lower == w)
                    {
                        let end = start + pat.len() - 1;
                        out.push(Finding::new(
                            tokens[start].range.start..tokens[end].range.end,
                            "de.style.wordy",
                            Kind::Style,
                            msg,
                            vec![match_case(&tokens[start].text, fix)],
                        ));
                    }
                }
            }
        });
    }
}
