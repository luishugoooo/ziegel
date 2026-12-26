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

fn is_clause_token(t: &Token) -> bool {
    t.is_word() || t.kind == crate::doc::TokenKind::Number
}

fn boundary(doc: &Document<'_>, ts: &[Token], i: usize, out: &mut Vec<Finding>) {
    let intro = &ts[i].lower;
    let before = &ts[..i];
    let after = &ts[i + 1..];
    let Some(next) = after.first() else { return };
    // A fronted subordinate clause ends in a finite verb. Exclude infinitive
    // clusters ("wenn wir kommen können") and require an overt main subject.
    if i == 0 && is_subord_conj(intro) && subject(next) {
        for w in after.windows(3).take(16) {
            if !is_clause_token(&w[0]) || matches!(w[0].lower.as_str(), "und" | "oder") {
                break;
            }
            if !w[0].is_capitalized
                && finite(&w[0])
                && !w[0].any(M::PAST_PART | M::ADJ)
                && !w[1].is_capitalized
                && finite(&w[1])
                && !w[1].any(M::PAST_PART | M::ADJ)
                && !matches!(
                    w[1].lower.as_str(),
                    "können"
                        | "müssen"
                        | "wollen"
                        | "sollen"
                        | "dürfen"
                        | "werden"
                        | "haben"
                        | "sein"
                )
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
            .take_while(|t| is_clause_token(t))
            .any(|t| finite(t) && (!t.is_capitalized || t.range == ts[0].range))
    {
        return;
    }
    let words = &after[..after
        .iter()
        .take(20)
        .take_while(|t| is_clause_token(t))
        .count()];
    if words.len() < 2 {
        return;
    }
    let end = &words[words.len() - 1];
    let unambiguous = finite(end) && !end.any(M::INFINITIVE | M::PAST_PART | M::ADJ);
    let is_sep_zu_inf = !end.is_capitalized
        && end.lower.rsplit_once("zu").is_some_and(|(pre, stem)| {
            pre.len() >= 2
                && stem.len() >= 4
                && doc
                    .lexicon
                    .lookup(stem)
                    .iter()
                    .any(|e| e.morph.contains(M::VERB | M::INFINITIVE))
        });
    let found = match intro.as_str() {
        "um" | "ohne" | "statt" | "anstatt" => {
            // Reflexive verbs such as "sich um etwas kümmern" govern
            // the preposition even inside an infinitive clause, and a short
            // NP modifier ("Aktivitäten ohne Auto zu suchen", "ihren Willen ohne
            // rechtliche Diskriminierung oder ... zu äußern") is not a separate clause.
            let ohne_pp_modifier = intro == "ohne"
                && prev.is_capitalized
                && (words.len() <= 3
                    || words
                        .iter()
                        .take(5)
                        .any(|w| matches!(w.lower.as_str(), "oder" | "und")));
            !ohne_pp_modifier
                && !matches!(
                    prev.lower.as_str(),
                    "sich" | "mich" | "dich" | "uns" | "euch"
                )
                && ((words[words.len() - 2].lower == "zu"
                    && end.has_entry(M::VERB | M::INFINITIVE))
                    || is_sep_zu_inf)
                && (intro != "um"
                    || !before.iter().rev().take(6).any(|t| {
                        matches!(
                            t.lower.as_str(),
                            "geht" | "ging" | "handelt" | "bitte" | "bitten" | "bat" | "gebeten"
                        )
                    }))
        }
        "als" => {
            // Comparative infinitive group: "nichts Schöneres, als ... zu sitzen"
            prev.is_capitalized
                && prev.lower.ends_with("eres")
                && ((words[words.len() - 2].lower == "zu"
                    && end.has_entry(M::VERB | M::INFINITIVE))
                    || is_sep_zu_inf)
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

fn is_modal_or_future(w: &str) -> bool {
    matches!(
        w,
        "kann"
            | "kannst"
            | "könnt"
            | "können"
            | "konnte"
            | "konntest"
            | "konnten"
            | "könnte"
            | "könntest"
            | "könnten"
            | "muss"
            | "musst"
            | "müsst"
            | "müssen"
            | "musste"
            | "musstest"
            | "mussten"
            | "müsste"
            | "müsstest"
            | "müssten"
            | "will"
            | "willst"
            | "wollt"
            | "wollen"
            | "wollte"
            | "wolltest"
            | "wollten"
            | "soll"
            | "sollst"
            | "sollt"
            | "sollen"
            | "sollte"
            | "solltest"
            | "sollten"
            | "darf"
            | "darfst"
            | "dürft"
            | "dürfen"
            | "durfte"
            | "durftest"
            | "durften"
            | "dürfte"
            | "dürftest"
            | "dürften"
            | "möchte"
            | "möchtest"
            | "möchtet"
            | "möchten"
            | "wird"
            | "wirst"
            | "werdet"
            | "werden"
            | "würde"
            | "würdest"
            | "würdet"
            | "würden"
    )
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
                        "um" | "ohne"
                            | "statt"
                            | "anstatt"
                            | "als"
                            | "sodass"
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
                    boundary(doc, ts, i, out);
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
                // Missing comma before coordinating `aber` / `denn` when preceded by a finite
                // clause and followed by a subject + finite verb (or another finite clause).
                if matches!(t.lower.as_str(), "aber" | "denn")
                    && i >= 2
                    && ts[i - 1].is_word()
                    && !matches!(
                        ts[i - 1].lower.as_str(),
                        "und" | "oder" | "als" | "wie" | "so" | "ja" | "doch" | "nicht"
                    )
                    && ts[..i]
                        .iter()
                        .rev()
                        .take(18)
                        .take_while(|w| w.is_word())
                        .any(|w| finite(w) && !w.is_capitalized)
                    && ts[i + 1..]
                        .iter()
                        .take(12)
                        .take_while(|w| {
                            is_clause_token(w) && !matches!(w.lower.as_str(), "und" | "oder")
                        })
                        .any(|w| finite(w) && !w.is_capitalized && !w.any(M::INFINITIVE | M::PAST_PART | M::ADJ))
                    // Guard mid-clause modal particle `aber` inside a Satzklammer
                    // ("konnte der Täter aber in der Zukunft reagieren").
                    && !ts[..i]
                        .iter()
                        .rev()
                        .take_while(|w| is_clause_token(w))
                        .any(|w| is_modal_or_future(&w.lower))
                    && ts
                        .get(i + 1)
                        .is_some_and(|n| {
                            n.is_word()
                                && (subject(n)
                                    || matches!(
                                        n.lower.as_str(),
                                        "es" | "in" | "auf" | "an" | "mit" | "für" | "bei" | "von"
                                            | "aus" | "heute" | "jetzt" | "dann" | "hier" | "dort"
                                            | "leider" | "trotzdem" | "vielleicht" | "oft" | "immer"
                                            | "wenn" | "weil" | "obwohl" | "auch" | "nicht"
                                    ))
                        })
                    // Guard coordinated adjectives ("langsam aber sicher", "klein aber fein")
                    && !(ts[i - 1].has_entry(M::ADJ)
                        && ts.get(i + 1).is_some_and(|n| n.has_entry(M::ADJ)))
                    // Guard adverbial `aber` after a verb ("Er hat aber recht", "Das ist aber gut"):
                    // `aber` is a modal particle when preceded directly by a finite verb or pronoun.
                    && !finite(&ts[i - 1])
                    && !matches!(
                        ts[i - 1].lower.as_str(),
                        "ich"
                            | "du"
                            | "er"
                            | "sie"
                            | "es"
                            | "wir"
                            | "ihr"
                            | "man"
                            | "sich"
                            | "mir"
                            | "mich"
                            | "dir"
                            | "dich"
                            | "ihm"
                            | "ihn"
                            | "uns"
                            | "euch"
                            | "das"
                            | "dies"
                            | "dort"
                            | "hier"
                            | "jetzt"
                            | "heute"
                            | "dann"
                            | "also"
                    )
                    // Also require `denn` not to be in a question ("Was ist denn los?").
                    && (t.lower != "denn" || !ts.last().is_some_and(|last| last.is_punct("?")))
                {
                    comma(&ts[i - 1], out);
                }
                // Missing comma before a clear relative clause:
                // `<Noun> der/die/das/denen/dessen/deren ... <unambiguous verb-final>`
                // ("viele Menschen die Wissenschaft oder Mathematik studieren, ...",
                //  "Männer die BA studieren, ...").
                if matches!(t.lower.as_str(), "der" | "die" | "das" | "denen" | "dessen" | "deren")
                    && i >= 2
                    && ts[i - 1].is_word()
                    && ts[i - 1].is_capitalized
                    && ts[i - 1].has_entry(M::NOUN)
                    && !ts[i - 1].has_entry(M::PROPER_NOUN)
                    // Guard genitive/dative NP after noun ("die Ergebnisse der Studie ..."):
                    // require `t` NOT to start a valid genitive/dative NP with the next word,
                    // AND require the clause after `t` to end in an unambiguous finite verb
                    // before `,` or sentence end, with a finite verb already in the preceding clause
                    // OR right after the relative clause's closing comma!
                    && let Some(next) = ts.get(i + 1)
                    && next.is_word()
                    && !(t.lower == "der"
                        && (next.is_capitalized || next.has_entry(M::ADJ)))
                    && {
                        let rel_words = &ts[i + 1..];
                        let rlen = rel_words.iter().take(12).take_while(|w| is_clause_token(w)).count();
                        let after_rel = rel_words.get(rlen);
                        let closed = after_rel.is_none_or(|p| p.is_punct(",") || p.is_punct(".") || p.is_punct("!") || p.is_punct("?"));
                        // Allow 3pl finite verbs (which also carry `M::INFINITIVE` in German, e.g.
                        // "Menschen, die Wissenschaft studieren", "Leute, die ... haben") as long as
                        // they are NOT preceded by `zu`!
                        let rel_ends_finite = rlen >= 2
                            && !rel_words[rlen - 1].is_capitalized
                            && finite(&rel_words[rlen - 1])
                            && !rel_words[rlen - 1].any(M::PAST_PART | M::ADJ | M::NOUN)
                            && rel_words[rlen - 2].lower != "zu";
                        // Ensure the relative clause itself doesn't have an earlier finite verb
                        // (which would mean `<Noun> <Art> ...` is actually a main clause, not a relative clause).
                        let no_early_finite = !rel_words[..rlen.saturating_sub(1)]
                            .iter()
                            .any(|w| finite(w) && !w.any(M::INFINITIVE | M::PAST_PART | M::ADJ | M::NOUN));
                        let has_outer_verb = ts[..i]
                            .iter()
                            .any(|w| finite(w) && !w.is_capitalized)
                            || (after_rel.is_some_and(|p| p.is_punct(","))
                                && rel_words
                                    .get(rlen + 1)
                                    .is_some_and(|w| !w.is_capitalized && finite(w)));
                        // Also check gender/number plausibility between antecedent noun and relative pronoun
                        // (`die` -> FEM/PL, `der` -> MASC/FEM-DAT, `das` -> NEUT) to prevent accidental hits
                        // on transitive V2 clauses like `gibt der Mann das Buch`.
                        let antecedent_fits = match t.lower.as_str() {
                            "die" => ts[i - 1].has_entry(M::NOUN | M::FEMININE)
                                || ts[i - 1].has_entry(M::NOUN | M::PLURAL),
                            "der" => ts[i - 1].has_entry(M::NOUN | M::MASCULINE),
                            "das" => ts[i - 1].has_entry(M::NOUN | M::NEUTER),
                            _ => true,
                        };
                        // Abort if the current clause (since the last punctuation boundary) was
                        // ALREADY opened by a subordinating conjunction, relative pronoun, or wh-word
                        // ("nachdem die US-Umweltschutzbehörde die Welt ... hatte",
                        //  "die trotz ihrer Einfachheit die verschiedenen Generationen ... laden",
                        //  "in welchen Formen das so ist", "dass ich zum Teil das Ziel verfehlt habe")!
                        let clause_start = ts[..i]
                            .iter()
                            .rposition(|w| !is_clause_token(w))
                            .map_or(0, |p| p + 1);
                        let is_rel_pron = |w: &str| {
                            matches!(
                                w,
                                "der" | "die" | "das" | "den" | "dem" | "dessen" | "deren" | "denen"
                            )
                        };
                        let in_existing_rel_clause = clause_start > 0
                            && ts[clause_start - 1].is_punct(",")
                            && (is_rel_pron(&ts[clause_start].lower)
                                || (matches!(
                                    ts[clause_start].lower.as_str(),
                                    "in" | "an"
                                        | "auf"
                                        | "mit"
                                        | "von"
                                        | "bei"
                                        | "zu"
                                        | "für"
                                        | "durch"
                                        | "über"
                                        | "unter"
                                        | "vor"
                                        | "nach"
                                        | "aus"
                                        | "um"
                                        | "gegen"
                                        | "ohne"
                                        | "zwischen"
                                        | "neben"
                                        | "hinter"
                                ) && ts
                                    .get(clause_start + 1)
                                    .is_some_and(|w| is_rel_pron(&w.lower))));
                        // Also abort if an open modal/future/causative/perception verb governs the
                        // final infinitive ("Du sollst jeden Tag das Wasser und Futter wechseln",
                        // "Der Lehrer lässt die Kinder die Aufgaben lösen",
                        // "Die Studenten müssen, um ... zu verbessern, ... die Sprache ... üben").
                        let modal_scope = if after_rel.is_none_or(|p| !p.is_punct(",")) {
                            &ts[..i]
                        } else {
                            &ts[clause_start..i]
                        };
                        let satzklammer_infinitive = rel_words[rlen - 1].has_entry(M::INFINITIVE)
                            && modal_scope.iter().any(|w| {
                                is_modal_or_future(&w.lower)
                                    || matches!(
                                        w.lower.as_str(),
                                        "lässt"
                                            | "lassen"
                                            | "ließ"
                                            | "ließen"
                                            | "sieht"
                                            | "sehen"
                                            | "sah"
                                            | "sahen"
                                            | "hört"
                                            | "hören"
                                            | "hörte"
                                            | "hörten"
                                            | "hilft"
                                            | "helfen"
                                            | "half"
                                            | "halfen"
                                            | "bleibt"
                                            | "bleiben"
                                            | "blieb"
                                            | "blieben"
                                            | "geht"
                                            | "gehen"
                                            | "ging"
                                            | "gingen"
                                    )
                            });
                        let in_subord_or_wh_clause = in_existing_rel_clause
                            || satzklammer_infinitive
                            || ts[clause_start..i]
                                .iter()
                                .any(|w| {
                                    is_subord_conj(&w.lower)
                                        || matches!(
                                            w.lower.as_str(),
                                            "da"
                                                | "als"
                                                | "wie"
                                                | "was"
                                                | "wer"
                                                | "wo"
                                                | "wohin"
                                                | "woher"
                                                | "warum"
                                                | "wann"
                                                | "wieso"
                                                | "weshalb"
                                                | "wieviel"
                                                | "wieviele"
                                                | "welcher"
                                                | "welche"
                                                | "welches"
                                                | "welchen"
                                                | "welchem"
                                                | "sodass"
                                                | "sofern"
                                                | "soweit"
                                                | "solange"
                                                | "zumal"
                                                | "inwieweit"
                                                | "inwiefern"
                                                | "wodurch"
                                                | "wobei"
                                                | "womit"
                                                | "wofür"
                                                | "worauf"
                                                | "woran"
                                                | "worin"
                                                | "worüber"
                                                | "wovor"
                                                | "wovon"
                                                | "wozu"
                                                | "wogegen"
                                                | "wonach"
                                        )
                                });
                        // Never fire if the verb right before the noun expects two objects
                        // ("gibt dem Kind das Buch", "schenkt der Frau die Blumen").
                        let preceded_by_verb_like = ts[..i]
                            .iter()
                            .rev()
                            .take(4)
                            .any(|w| matches!(w.lower.as_str(), "gibt" | "geben" | "gab" | "schenkt" | "zeigt" | "bringt" | "kauft" | "schickt" | "bietet" | "macht" | "nimmt"));
                        !in_subord_or_wh_clause && closed && rel_ends_finite && no_early_finite && has_outer_verb && antecedent_fits && !preceded_by_verb_like
                    }
                {
                    comma(&ts[i - 1], out);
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
