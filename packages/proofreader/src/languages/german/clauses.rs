//! Clause boundaries and agreement with explicit, unambiguous subject pronouns.
use super::{
    Document, Finding, Kind, Linter, Token, for_each_sentence, is_subord_conj, match_case,
    synthesize_de_verb,
};
use crate::morph::MorphTag as M;

pub(super) struct Clauses;

fn finite(t: &Token) -> bool {
    t.has_entry(M::VERB | M::FINITE) && !t.any(M::PREP | M::CONJ | M::ADV | M::PRON)
}

fn subject(t: &Token) -> bool {
    matches!(
        t.lower.as_str(),
        "ich"
            | "du"
            | "er"
            | "sie"
            | "es"
            | "wir"
            | "ihr"
            | "man"
            | "der"
            | "die"
            | "das"
            | "ein"
            | "eine"
            | "dieser"
            | "diese"
            | "dieses"
    ) || t.is_capitalized
}

fn comma(prev: &Token, out: &mut Vec<Finding>) {
    out.push(Finding::new(
        prev.range.clone(),
        "de.clause-comma",
        Kind::Punctuation,
        "Trennen Sie die beiden Teilsätze mit einem Komma.",
        vec![format!("{},", prev.text)],
    ))
}

fn boundary(ts: &[Token], i: usize, out: &mut Vec<Finding>) {
    let intro = &ts[i].lower;
    let before = &ts[..i];
    let after = &ts[i + 1..];
    let Some(next) = after.first() else { return };
    // A fronted subordinate clause ends in a finite verb. Exclude infinitive
    // clusters ("wenn wir kommen können") and require an overt main subject.
    if i == 0 && is_subord_conj(intro) && subject(next) {
        for w in after.windows(3).take(16) {
            if !w[0].is_word() || matches!(w[0].lower.as_str(), "und" | "oder") {
                break;
            }
            if !w[0].is_capitalized
                && finite(&w[0])
                && !w[0].any(M::INFINITIVE | M::PAST_PART | M::ADJ)
                && !w[1].is_capitalized
                && finite(&w[1])
                && subject(&w[2])
            {
                comma(&w[0], out);
                break;
            }
        }
        return;
    }
    let Some(prev) = before.last() else { return };
    if !prev.is_word()
        || matches!(
            prev.lower.as_str(),
            "und"
                | "oder"
                | "aber"
                | "sondern"
                | "nur"
                | "auch"
                | "selbst"
                | "besonders"
                | "gerade"
                | "erst"
                | "außer"
                | "allem"
                | "als"
                | "ohne"
                | "statt"
                | "anstatt"
                | "so"
                | "egal"
                | "entweder"
                | "weder"
                | "noch"
                | "sowie"
                | "doch"
                | "je"
                | "wie"
                | "geschweige"
        )
        || !before
            .iter()
            .rev()
            .take(20)
            .take_while(|t| t.is_word())
            .any(|t| finite(t) && (!t.is_capitalized || t.range == ts[0].range))
    {
        return;
    }
    let words = &after[..after.iter().take(20).take_while(|t| t.is_word()).count()];
    if words.len() < 2 {
        return;
    }
    let end = &words[words.len() - 1];
    let unambiguous = finite(end) && !end.any(M::INFINITIVE | M::PAST_PART | M::ADJ);
    let found = match intro.as_str() {
        "um" => {
            // Reflexive verbs such as "sich um etwas kümmern" govern
            // the preposition even inside an infinitive clause.
            !matches!(
                prev.lower.as_str(),
                "sich" | "mich" | "dich" | "uns" | "euch"
            ) && words[words.len() - 2].lower == "zu"
                && end.has_entry(M::VERB | M::INFINITIVE)
                && !before.iter().rev().take(6).any(|t| {
                    matches!(
                        t.lower.as_str(),
                        "geht" | "ging" | "handelt" | "bitte" | "bitten" | "bat" | "gebeten"
                    )
                })
        }
        "dass" | "weil" | "obwohl" | "falls" | "bevor" | "nachdem" | "sobald" | "sodass"
        | "indem" | "ob" | "solange" => finite(end),
        "wenn" => finite(end) && (subject(next) || unambiguous),
        "warum" | "wann" | "wo" | "wie" | "was" | "wer" | "wohin" | "wieso" => {
            unambiguous
                && before
                    .iter()
                    .rev()
                    .take(6)
                    .take_while(|t| t.is_word())
                    .any(|t| {
                        matches!(
                            t.lower.as_str(),
                            "weiß"
                                | "weißt"
                                | "wissen"
                                | "wusste"
                                | "wussten"
                                | "fragen"
                                | "fragt"
                                | "frage"
                                | "fragte"
                                | "gefragt"
                                | "erklären"
                                | "erklärt"
                                | "sagen"
                                | "sagt"
                                | "gesagt"
                                | "sehen"
                                | "sehe"
                                | "gesehen"
                                | "sah"
                                | "sahen"
                                | "hören"
                                | "gehört"
                                | "hörte"
                                | "verstehen"
                                | "verstehe"
                                | "verstanden"
                                | "überlegen"
                                | "zeigen"
                                | "zeigt"
                                | "gezeigt"
                                | "entscheiden"
                                | "versteht"
                                | "bemerkt"
                                | "bemerken"
                                | "festgestellt"
                                | "erfahren"
                                | "vergessen"
                                | "prüfen"
                                | "geprüft"
                                | "untersucht"
                                | "untersuchen"
                                | "beobachtet"
                                | "beobachten"
                        )
                    })
                && (subject(next) || intro == "wer")
        }
        "damit" | "während" | "seitdem" | "bis" | "seit" => subject(next) && unambiguous,
        _ => false,
    };
    if found && !end.is_capitalized {
        comma(prev, out);
    }
}

fn agreement(doc: &Document<'_>, subj: &Token, verb: &Token, out: &mut Vec<Finding>) {
    if subj.is_capitalized && subj.lower != "du" {
        return;
    }
    let (person, number) = match subj.lower.as_str() {
        "ich" => (M::FIRST, M::SINGULAR),
        "du" => (M::SECOND, M::SINGULAR),
        "wir" => (M::FIRST, M::PLURAL),
        "er" | "man" => (M::THIRD, M::SINGULAR),
        _ => return,
    };
    if !finite(verb)
        || !verb.has_entry(M::INDICATIVE)
        || verb.any(M::ADJ | M::PAST_PART)
        || verb.is_capitalized && verb.has_entry(M::NOUN)
    {
        return;
    }
    if let Some(fix) = synthesize_de_verb(doc.lexicon, verb, person, number) {
        out.push(Finding::new(
            verb.range.clone(),
            "de.subject-verb",
            Kind::Grammar,
            format!("Das Verb muss zu „{}“ passen.", subj.text),
            vec![match_case(&verb.text, &fix)],
        ))
    }
}

impl Linter for Clauses {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        for_each_sentence(doc, |_, ts| {
            for (i, t) in ts.iter().enumerate() {
                if !t.is_word() {
                    continue;
                }
                if is_subord_conj(&t.lower)
                    || matches!(
                        t.lower.as_str(),
                        "um" | "sodass"
                            | "warum"
                            | "wann"
                            | "wo"
                            | "wie"
                            | "was"
                            | "wer"
                            | "wohin"
                            | "wieso"
                    )
                {
                    boundary(ts, i, out);
                    // In a short dependent clause, the finite verb comes last.
                    let words = &ts[i + 1..];
                    let count = words.iter().take(11).take_while(|w| w.is_word()).count();
                    if (2..=10).contains(&count)
                        && is_subord_conj(&t.lower)
                        && !words[1..count - 1].iter().any(|w| {
                            matches!(w.lower.as_str(), "und" | "oder" | "als" | "wie")
                                || is_subord_conj(&w.lower)
                                || finite(w) && !w.any(M::INFINITIVE | M::PAST_PART)
                        })
                        // A shared auxiliary can follow coordinated infinitives
                        // ("dass ich lernen, aber auch arbeiten werde").
                        && !(words[count-1].has_entry(M::INFINITIVE) &&
                            words.get(count).is_some_and(|t|t.is_punct(",")) &&
                            words.get(count+1).is_some_and(|t| matches!(t.lower.as_str(),"aber"|"und"|"oder"|"sondern"|"sowie")))
                        && !words[count - 1].is_capitalized
                    {
                        agreement(doc, &words[0], &words[count - 1], out)
                    }
                }
                // V2 after a fronted adverbial, or V1 in a question.
                if i > 0
                    && matches!(t.lower.as_str(), "ich" | "du" | "wir" | "er" | "man")
                    && (i == 1
                        || ts[i - 2].is_punct(",")
                        || matches!(
                            ts[i - 2].lower.as_str(),
                            "heute"
                                | "morgen"
                                | "gestern"
                                | "jetzt"
                                | "danach"
                                | "dann"
                                | "hier"
                                | "dort"
                                | "bald"
                                | "also"
                                | "deshalb"
                                | "darum"
                                | "deswegen"
                                | "leider"
                                | "immer"
                                | "oft"
                                | "meistens"
                                | "trotzdem"
                                | "vielleicht"
                                | "warum"
                                | "wann"
                                | "wo"
                                | "wie"
                                | "was"
                                | "wohin"
                        ))
                    && ts
                        .get(i + 1)
                        .is_none_or(|n| !matches!(n.lower.as_str(), "und" | "oder" | "als"))
                {
                    agreement(doc, t, &ts[i - 1], out)
                }
            }
        })
    }
}
