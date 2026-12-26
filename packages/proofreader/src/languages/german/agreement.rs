//! Agreement inside German noun phrases. Keep competing readings until the
//! determiner, adjective and noun constrain each other. In particular, a
//! dative or genitive reading of "der Frau" must survive without a governor.
use super::{Document, Finding, Kind, Linter, Token, article_for, for_each_sentence, match_case};
use crate::morph::MorphTag as M;

pub(super) struct Agreement;

#[derive(Clone, Copy)]
enum Determiner<'a> {
    Definite,
    Demonstrative(&'a str),
    Mixed(&'a str),
    Bare,
}

fn determiner(w: &str) -> Option<Determiner<'_>> {
    if matches!(w, "der" | "die" | "das" | "dem" | "den" | "des") {
        return Some(Determiner::Definite);
    }
    for stem in [
        "dies", "jed", "jen", "solch", "manch", "welch", "ein", "kein", "mein", "dein", "sein",
        "ihr", "unser", "euer", "eur",
    ] {
        if let Some("" | "e" | "en" | "em" | "es" | "er") = w.strip_prefix(stem) {
            return Some(
                if matches!(stem, "dies" | "jed" | "jen" | "solch" | "manch" | "welch") {
                    Determiner::Demonstrative(stem)
                } else {
                    Determiner::Mixed(stem)
                },
            );
        }
    }
    None
}

#[derive(Clone, Copy)]
struct Slot {
    case: M,
    num: M,
    gender: M,
}
impl Slot {
    fn strong(self) -> &'static str {
        match (self.case, self.num, self.gender) {
            (M::DATIVE, M::PLURAL, _) | (M::ACCUSATIVE, M::SINGULAR, M::MASCULINE) => "en",
            (M::GENITIVE, M::PLURAL, _) | (M::DATIVE | M::GENITIVE, _, M::FEMININE) => "er",
            (M::DATIVE, _, _) => "em",
            (M::GENITIVE, _, _) => "es",
            (_, M::PLURAL, _) | (_, _, M::FEMININE) => "e",
            (_, _, M::NEUTER) => "es",
            _ => "er",
        }
    }
    fn article(self, det: Determiner<'_>) -> Option<String> {
        match det {
            Determiner::Definite => {
                article_for(self.case, self.num, self.gender, false).map(str::to_owned)
            }
            Determiner::Demonstrative(stem) => {
                if self.num == M::PLURAL && stem == "jed" {
                    return None;
                }
                Some(format!("{stem}{}", self.strong()))
            }
            Determiner::Mixed(stem) => {
                if self.num == M::PLURAL && stem == "ein" {
                    return None;
                }
                let ending = if self.num == M::PLURAL {
                    self.strong()
                } else {
                    article_for(self.case, self.num, self.gender, true)?.strip_prefix("ein")?
                };
                let base = match stem {
                    "eur" | "euer" if ending.is_empty() => "euer",
                    "euer" => "eur",
                    _ => stem,
                };
                Some(format!("{base}{ending}"))
            }
            Determiner::Bare => Some(String::new()),
        }
    }
    fn adjective(self, det: Determiner<'_>) -> &'static str {
        if matches!(det, Determiner::Bare) {
            if self.case == M::GENITIVE && self.num == M::SINGULAR && self.gender != M::FEMININE {
                return "en";
            }
            return self.strong();
        }
        if self.num == M::PLURAL
            || self.case.intersects(M::DATIVE | M::GENITIVE)
            || (self.gender == M::MASCULINE && self.case == M::ACCUSATIVE)
        {
            return "en";
        }
        if matches!(det, Determiner::Mixed(_)) {
            return self.strong();
        }
        "e"
    }
}

fn government(w: &str) -> M {
    match w {
        "mit" | "aus" | "bei" | "von" | "seit" | "nach" | "zu" | "gegenüber" | "außer" => {
            M::DATIVE
        }
        "für" | "durch" | "gegen" | "ohne" | "um" => M::ACCUSATIVE,
        "in" | "auf" | "neben" | "hinter" | "vor" | "zwischen" | "unter" | "über" | "an" => {
            M::ACCUSATIVE | M::DATIVE
        }
        // Accept both standard genitive and colloquial dative so valid prose never
        // gets flagged, while nominative/accusative mismatches ("wegen seine ...") are caught.
        "wegen" | "trotz" | "während" | "innerhalb" | "außerhalb" | "statt" | "anstatt"
        | "aufgrund" | "infolge" => M::GENITIVE | M::DATIVE,
        _ => M::EMPTY,
    }
}

// Use the actual lemma paradigm, including stem changes (hoch -> hohen).
// Some ZLEX entries merge several declensions, so also check the ending.
fn adjective_form(
    doc: &Document<'_>,
    adj: &Token,
    slot: Slot,
    det: Determiner<'_>,
) -> Option<String> {
    let ending = slot.adjective(det);
    // If the written adjective has a POSITIVE analysis, ignore predicative COMPARATIVE
    // homographs (e.g. "leerer" = NOM.SG.MASC positive AND comparative of "leer") so
    // they don't collide and suppress positive agreement repairs ("ein leerer Blatt" -> "leeres").
    let has_positive = adj
        .analyses
        .iter()
        .any(|e| e.morph.contains(M::ADJ | M::POSITIVE));
    let mut best: Option<(&str, u16)> = None;
    let mut lemma_seen = None;
    for entry in &adj.analyses {
        if !entry.morph.contains(M::ADJ) {
            continue;
        }
        let degree = entry.morph & (M::POSITIVE | M::SUPERLATIVE | M::COMPARATIVE);
        if has_positive && degree == M::COMPARATIVE {
            continue;
        }
        // Bail only if two genuinely different lemmas compete, NOT for syncopated variants
        // of the same lemma ("eigenes" vs poetic "eignes", "anderes" vs "andres").
        if lemma_seen.is_some_and(|l| l != entry.lemma_id) {
            return None;
        }
        lemma_seen = Some(entry.lemma_id);
        for f in doc.lexicon.forms_for_lemma(entry.lemma_id) {
            if !f
                .morph
                .contains(M::ADJ | slot.case | slot.num | slot.gender | degree)
            {
                continue;
            }
            let form = doc.lexicon.word_str(f.word_id);
            if !form.ends_with(ending) {
                continue;
            }
            if form == adj.lower {
                return None;
            }
            let freq = doc.lexicon.freq_rank(form);
            // Prefer the non-syncopated (longer) standard form when frequencies tie
            // ("eigenes" over poetic "eignes", "anderes" over "andres").
            let better = match best {
                None => true,
                Some((prev, prev_freq)) => {
                    (freq < prev_freq && prev_freq == u16::MAX)
                        || (form.len() > prev.len())
                        || (form.len() == prev.len() && freq < prev_freq)
                }
            };
            if better {
                best = Some((form, freq));
            }
        }
    }
    best.map(|(form, _)| form.to_owned())
}

fn propose(out: &mut Vec<Finding>, word: &Token, rule: &str, msg: &str, fix: &str) {
    if fix != word.lower && fix != word.text {
        out.push(Finding::new(
            word.range.clone(),
            rule,
            Kind::Grammar,
            msg,
            vec![match_case(&word.text, fix)],
        ))
    }
}

// A relative pronoun can look like an article ("die, die neue Bücher
// lesen"). "um/ohne ... zu" introduces a clause, so the preposition
// cannot assign accusative to the first noun.
pub(super) fn ambiguous_start(ts: &[Token], start: usize) -> bool {
    let Some(i) = start.checked_sub(1) else {
        return false;
    };
    let prev = &ts[i];
    // Prepositional relative pronoun introducing a relative clause
    // ("einen Termin geben, an dem Industrieländer sich ... befragen können"):
    // `dem`/`der`/`den`/`das`/`die` refers back to the antecedent before the comma,
    // NOT to the following noun phrase.
    if i >= 1
        && ts[i - 1].is_punct(",")
        && matches!(
            ts[start].lower.as_str(),
            "der" | "die" | "das" | "den" | "dem" | "denen" | "dessen" | "deren"
        )
        && matches!(
            prev.lower.as_str(),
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
        )
        && ts[start + 1..]
            .iter()
            .take(24)
            .take_while(|t| !matches!(t.text.as_str(), "." | "!" | "?" | ";"))
            .any(|t| !t.is_capitalized && t.has_entry(M::VERB | M::FINITE))
    {
        return true;
    }
    match prev.lower.as_str() {
        "um" | "ohne" | "statt" | "anstatt" => {
            ts.get(start + 2).is_some_and(|t| t.is_punct(","))
                || ts[start..]
                    .iter()
                    .take(18)
                    .take_while(|t| t.is_word())
                    .any(|t| {
                        t.lower == "zu"
                            || (t.has_entry(M::VERB) && !t.is_capitalized && t.lower.contains("zu"))
                    })
        }
        // "während" is also a subordinating conjunction ("während der lässige Sohn ... kennt",
        // "– während die Astronomie ...").
        "während" => {
            i == 0
                || matches!(ts[i - 1].text.as_str(), "," | "–" | "—" | ";" | ":")
                || ts[start..]
                    .iter()
                    .take(24)
                    .take_while(|t| !matches!(t.text.as_str(), "." | "!" | "?" | ";"))
                    .any(|t| !t.is_capitalized && t.has_entry(M::VERB | M::FINITE))
        }
        "außer" => {
            // Allow bare plural dative nouns ("außer Bedürfnisse" -> "Bedürfnissen"),
            // while skipping clause/determiner contexts ("außer dass", "außer wenn", "außer dem").
            !ts[start].is_capitalized || !ts[start].has_entry(M::NOUN | M::PLURAL)
        }
        _ => {
            matches!(
                ts[start].lower.as_str(),
                "der" | "die" | "das" | "den" | "dem"
            ) && (prev.is_punct(",")
                || (prev.is_capitalized
                    && prev.has_entry(M::NOUN)
                    && ts.get(start + 1).is_some_and(|t| t.has_entry(M::ADJ))))
        }
    }
}

pub(super) fn variable_noun(art: &Token, noun: &Token) -> bool {
    matches!(
        noun.lower.as_str(),
        "stereotyp" | "silvester" | "teil" | "band" | "gehalt" | "status" | "joghurt" | "virus"
    ) || (art.lower == "ein" && noun.lower == "uhr")
}

fn pronoun(ts: &[Token], start: usize, gov: M, out: &mut Vec<Finding>) {
    let t = &ts[start];
    let prev = &ts[start - 1];
    if prev.lower == "zu" && start > 1 && ts[start - 2].lower == "bis" {
        return;
    }
    // "für mir bekannte Personen", "um mich zu ...", and possessive "ihr".
    if ts
        .get(start + 1)
        .is_some_and(|n| n.has_entry(M::ADJ) || n.is_capitalized)
    {
        return;
    }
    let fix = match (gov, t.lower.as_str()) {
        (M::DATIVE, "mich") => "mir",
        (M::DATIVE, "dich") => "dir",
        (M::DATIVE, "ihn") => "ihm",
        (M::DATIVE, "jeden")
            if !ts[start - 1].has_entry(M::VERB | M::FINITE)
                && ts.get(start + 1).is_none_or(|n| !n.is_word()) =>
        {
            "jedem"
        }
        (M::ACCUSATIVE, "mir") => "mich",
        (M::ACCUSATIVE, "dir") => "dich",
        (M::ACCUSATIVE, "ihm") => "ihn",
        (M::ACCUSATIVE, "ihnen") => "sie",
        _ => return,
    };
    propose(
        out,
        t,
        "de.pronoun-case",
        "Prüfen Sie den Kasus des Personalpronomens in diesem Satz.",
        fix,
    );
}

// A contraction constrains both the case and the article. Checking just
// the ending avoids guessing which preposition the author intended.
fn contracted(doc: &Document<'_>, ts: &[Token], start: usize, out: &mut Vec<Finding>) {
    // Also check "im/am/zum/beim/vom <feminine-only singular noun>" ("im Praxis" -> "in der").
    if let [prep, noun, ..] = &ts[start..]
        && matches!(prep.lower.as_str(), "im" | "vom" | "beim" | "zum")
        && noun.is_capitalized
        && !noun.is_all_caps
        && !noun.has_entry(M::PROPER_NOUN)
        && !noun.has_entry(M::ADJ)
        && doc.lexicon.lookup(&noun.text).iter().any(|e| {
            e.morph
                .contains(M::NOUN | M::SINGULAR | M::FEMININE | M::DATIVE)
        })
        && !doc.lexicon.lookup(&noun.text).iter().any(|e| {
            e.morph.contains(M::NOUN)
                && (e.morph.intersects(M::MASCULINE | M::NEUTER) || e.morph.contains(M::PLURAL))
        })
        && ts
            .get(start + 2)
            .is_none_or(|n| !n.is_capitalized && !n.is_punct("-"))
    {
        let fix = match prep.lower.as_str() {
            "im" => "in der",
            "vom" => "von der",
            "beim" => "bei der",
            "zum" => "zur",
            _ => return,
        };
        propose(
            out,
            prep,
            "de.article",
            "Der verschmolzene Artikel passt nicht zum Genus des Substantivs.",
            fix,
        );
        return;
    }
    let [prep, adj, noun, ..] = &ts[start..] else {
        return;
    };
    let (case, gender) = match prep.lower.as_str() {
        "im" | "am" | "beim" | "vom" | "zum" => (M::DATIVE, M::MASCULINE | M::NEUTER),
        "zur" => (M::DATIVE, M::FEMININE),
        "ins" | "ans" | "aufs" | "fürs" | "ums" | "übers" | "durchs" => {
            (M::ACCUSATIVE, M::NEUTER)
        }
        _ => return,
    };
    if adj.is_capitalized
        || !adj.has_entry(M::ADJ)
        || adj.text.contains('-')
        || adj.has_entry(M::NUM)
        || adj.has_entry(M::ADV)
        || !noun.is_capitalized
        || noun.has_entry(M::PROPER_NOUN)
        || noun.has_entry(M::ADJ)
    {
        return;
    }
    let Some(entry) = noun
        .analyses
        .iter()
        .find(|e| e.morph.contains(M::NOUN | M::SINGULAR | case) && e.morph.intersects(gender))
    else {
        return;
    };
    let slot = Slot {
        case,
        num: M::SINGULAR,
        gender: entry.morph & M::GENDER_MASK,
    };
    if let Some(fix) = adjective_form(doc, adj, slot, Determiner::Definite) {
        propose(
            out,
            adj,
            "de.adjective-ending",
            "Prüfen Sie die Endung nach dem verschmolzenen Artikel.",
            &fix,
        );
    }
}

// Weak masculines share the oblique singular with the genitive. Many
// dictionaries admit the colloquial short form in the accusative/dative.
// Require a second, explicitly inflected form of the same lemma.
fn oblique_noun(
    doc: &Document<'_>,
    noun: &Token,
    article: &str,
    prev: Option<&Token>,
    out: &mut Vec<Finding>,
) {
    let genitive = matches!(
        article,
        "des" | "eines" | "meines" | "deines" | "seines" | "ihres" | "unseres" | "dieses" | "jedes"
    );
    if !genitive
        && !matches!(
            article,
            "dem"
                | "einem"
                | "einen"
                | "den"
                | "diesem"
                | "meinem"
                | "meinen"
                | "ihrem"
                | "ihren"
                | "seinem"
                | "seinen"
        )
    {
        return;
    }
    if noun.has_entry(M::NOUN | M::GENITIVE)
        || noun.has_entry(M::NOUN | M::PLURAL)
        || matches!(noun.lower.as_str(), "typ" | "magnet" | "autor" | "motor")
    {
        return;
    }
    let Some(lid) = noun.lemma_matching(M::NOUN | M::SINGULAR | M::NOMINATIVE) else {
        return;
    };
    if genitive
        && !prev.is_some_and(|p| {
            p.is_capitalized && p.has_entry(M::NOUN)
                || matches!(
                    p.lower.as_str(),
                    "wegen" | "während" | "trotz" | "innerhalb" | "außerhalb" | "statt"
                )
        })
    {
        return;
    }
    let weak_form = doc
        .lexicon
        .forms_for_lemma(lid)
        .iter()
        .find(|f| {
            f.morph.contains(
                M::NOUN | M::MASCULINE | M::SINGULAR | M::GENITIVE | M::DATIVE | M::ACCUSATIVE,
            ) && matches!(
                doc.lexicon.word_str(f.word_id).strip_prefix(&noun.text),
                Some("n" | "en")
            )
        })
        .map(|f| doc.lexicon.word_str(f.word_id));
    let Some(form) = weak_form.or_else(|| {
        doc.lexicon
            .inflect(lid, M::NOUN | M::SINGULAR | M::GENITIVE, M::EMPTY)
    }) else {
        return;
    };
    let Some(suffix) = form.strip_prefix(&noun.text) else {
        return;
    };

    // "dieses" is also nominative or accusative neuter.
    if genitive && noun.has_entry(M::NEUTER) && matches!(article, "dieses" | "jedes") {
        return;
    }
    if weak_form.is_some() || genitive && matches!(suffix, "s" | "es") {
        propose(
            out,
            noun,
            "de.noun-ending",
            "Prüfen Sie die Kasusendung des Substantivs.",
            form,
        );
    }
}

pub(super) fn is_postposition_nach(ts: &[Token], start: usize) -> bool {
    start >= 2
        && ts[start - 1].lower == "nach"
        && matches!(
            ts[start - 2].lower.as_str(),
            "meinung"
                | "ansicht"
                | "erfahrung"
                | "auffassung"
                | "überzeugung"
                | "einschätzung"
                | "angaben"
                | "aussage"
                | "aussagen"
                | "berichten"
                | "definition"
                | "erwartungen"
                | "gesetz"
                | "plan"
                | "regel"
                | "regeln"
                | "theorie"
                | "tradition"
                | "vermutung"
                | "wissen"
                | "worten"
        )
}

fn check_phrase(doc: &Document<'_>, ts: &[Token], start: usize, out: &mut Vec<Finding>) {
    let first = &ts[start];
    let mut gov = start
        .checked_sub(1)
        .map_or(M::EMPTY, |i| government(&ts[i].lower));
    // Guard postposition `nach` ("meiner Meinung nach ein großes Thema",
    // "ihrer Ansicht nach eine gute Idee"): `nach` governs the preceding noun,
    // not the following noun phrase.
    if is_postposition_nach(ts, start) {
        gov = M::EMPTY;
    }
    // Preposition + "so" + determiner ("nach so eine Studium" -> "einem").
    if gov.is_empty()
        && start >= 2
        && ts[start - 1].lower == "so"
        && determiner(&first.lower).is_some()
    {
        gov = government(&ts[start - 2].lower);
    }
    // Only assign verbal case with a clear subject. "Hilft der Mann?"
    // could have an inverted nominative subject. Distinguish strictly
    // monotransitive accusative verbs from ditransitive verbs ("wünschen",
    // "machen", "bringen", "kaufen", "schreiben"), which legitimately take a
    // dative recipient ("Ich wünsche mir...", "Ich mache mir Gedanken").
    let mut from_dative_verb = false;
    let mut ditransitive_acc = false;
    if start >= 2
        && matches!(
            ts[start - 2].lower.as_str(),
            "ich" | "du" | "er" | "es" | "wir" | "sie" | "man" | "ihr" | "das"
        )
        && let Some(lid) = ts[start - 1].lemma_matching(M::VERB | M::FINITE)
    {
        match doc.lexicon.lemma_str(lid) {
            "helfen" | "danken" | "gefallen" | "gehören" | "folgen" | "fehlen" | "gratulieren"
            | "vertrauen" | "begegnen" | "widersprechen" | "schaden" | "antworten" | "zuhören"
            | "zustimmen" | "dienen" | "drohen" | "nützen" | "ähneln" | "gelingen"
            | "verzeihen" => {
                gov = M::DATIVE;
                from_dative_verb = true;
            }
            "haben"
                if !ts[start..]
                    .iter()
                    .take(12)
                    .any(|t| t.has_entry(M::PAST_PART) || t.has_entry(M::VERB | M::INFINITIVE)) =>
            {
                gov = M::ACCUSATIVE
            }
            "besuchen" | "sehen" | "lieben" | "kennen" | "treffen" | "brauchen" | "verstehen"
            | "unterstützen" | "fragen" | "suchen" | "vermissen" | "begrüßen" | "begleiten"
            | "finden" | "lesen" | "trinken" | "essen" | "öffnen" | "schließen" | "bekommen"
            | "erhalten" | "verlieren" | "gewinnen" | "erreichen" | "nutzen" | "benutzen"
            | "verwenden" | "planen" | "organisieren" | "verändern" | "verbessern"
            | "beobachten" | "untersuchen" | "analysieren" | "entwickeln" | "entdecken"
            | "erstellen" | "wählen" | "bevorzugen" | "genießen" | "hassen" | "behalten"
            | "vergessen" | "fordern" | "akzeptieren" | "ablehnen" | "erinnern" | "erwarten"
            | "studieren" => gov = M::ACCUSATIVE,
            "mögen"
                if !matches!(
                    ts[start - 1].lower.as_str(),
                    "möchte" | "möchtest" | "möchten" | "möchtet"
                ) && !ts[start..]
                    .iter()
                    .take(12)
                    .any(|t| t.has_entry(M::VERB | M::INFINITIVE)) =>
            {
                gov = M::ACCUSATIVE
            }
            "machen" | "nehmen" | "kaufen" | "verkaufen" | "schreiben" | "tragen" | "bringen"
            | "holen" | "bauen" | "bezahlen" | "erklären" | "beschreiben" | "empfehlen"
            | "vorschlagen" | "wünschen" => {
                // Allow dative recipient pronouns/NPs ("Ich mache mir Gedanken",
                // "Ich wünsche ihrer Familie Glück"), while still catching broken
                // non-dative NPs ("Ich mache meine Urlaub" -> "meinen").
                gov = M::ACCUSATIVE | M::DATIVE;
                ditransitive_acc = true;
            }
            _ => {}
        }
    }
    let det = determiner(&first.lower).unwrap_or(Determiner::Bare);
    let bare = matches!(det, Determiner::Bare);
    if bare && gov != M::DATIVE && gov != M::ACCUSATIVE {
        return;
    }
    if ambiguous_start(ts, start) {
        return;
    }
    // Extended participial attribute: "die [aus ihr] abgeleitete Analyse",
    // "das [mit ihm] verbundene Risiko". Here `ihr` is a dative personal pronoun
    // governed by the preposition, and the following participle agrees with the
    // outer article (`die`), not with the inner preposition (`aus`).
    if first.lower == "ihr"
        && gov == M::DATIVE
        && start >= 2
        && matches!(
            ts[start - 2].lower.as_str(),
            "der"
                | "die"
                | "das"
                | "den"
                | "dem"
                | "des"
                | "ein"
                | "eine"
                | "einem"
                | "einer"
                | "einen"
                | "eines"
        )
        && ts
            .get(start + 1)
            .is_some_and(|n| !n.is_capitalized && n.has_entry(M::ADJ))
    {
        return;
    }
    if bare {
        if !ditransitive_acc {
            pronoun(ts, start, gov, out);
        }
        // "zu" can also modify an adjective ("zu lange Vorträge").
        // Allow bare plural dative nouns after explicit dative-governing verbs
        // ("Sie begegnen Probleme" -> "Problemen"), while keeping accusative verbs skipped.
        if ts[start - 1].lower == "zu"
            || (ts[start - 1].has_entry(M::VERB | M::FINITE)
                && !(from_dative_verb
                    && first.is_capitalized
                    && first.has_entry(M::NOUN | M::PLURAL)))
        {
            return;
        }
    } else if !ditransitive_acc
        && matches!(gov, M::DATIVE | M::ACCUSATIVE)
        && ts.get(start + 1).is_none_or(|n| !n.is_word())
    {
        // Standalone pronominal determiner after a preposition ("von jeden," -> "jedem").
        pronoun(ts, start, gov, out);
    }
    let mut i = start + usize::from(!bare);
    let Some(t) = ts.get(i) else { return };
    let adj =
        (!t.is_capitalized && t.has_entry(M::ADJ) && determiner(&t.lower).is_none()).then_some(t);
    i += usize::from(adj.is_some());
    let Some(noun) = ts.get(i) else { return };
    if adj.is_some_and(|a| {
        a.text.contains('-')
            || a.has_entry(M::NUM)
            || matches!(
                a.lower.as_str(),
                "mehr"
                    | "weniger"
                    | "viel"
                    | "wenig"
                    | "einige"
                    | "manche"
                    | "mehrere"
                    | "meisten"
                    | "wenigsten"
                    | "alle"
                    | "genug"
            )
            || (!a.lower.ends_with(['e', 'n', 'r', 's', 'm']) && noun.has_entry(M::ADJ))
            || (a.has_entry(M::PREDICATIVE)
                && (noun.lower.ends_with("enden") || noun.lower.ends_with("ende")))
            || (matches!(
                a.lower.as_str(),
                "geringer"
                    | "höher"
                    | "besser"
                    | "schlechter"
                    | "weiter"
                    | "stärker"
                    | "länger"
                    | "kürzer"
                    | "schwächer"
                    | "früher"
                    | "später"
            ) && (noun.has_entry(M::ADJ)
                || noun.lower.ends_with("ten")
                || noun.lower.ends_with("den")
                || noun.lower.ends_with("te")
                || noun.lower.ends_with("de")))
    }) || variable_noun(first, noun)
        || !noun.is_capitalized
        || noun.is_all_caps
        || !noun.has_entry(M::NOUN)
        || noun.has_entry(M::PROPER_NOUN)
        || (noun.lower == "top"
            && ts
                .get(i + 1)
                .is_some_and(|n| n.text.chars().next().is_some_and(|c| c.is_ascii_digit())))
        || ts.get(i + 1).is_some_and(|n| {
            n.is_capitalized
                    || n.is_punct("-")
                    // Guard extended participial attributes ("Sein lange Zeit vernachlässigtes Werk").
                    || (!n.is_capitalized
                        && (n.has_entry(M::ADJ) || n.has_entry(M::PAST_PART))
                        && ts.get(i + 2).is_some_and(|n2| n2.is_capitalized))
        })
        || doc.text[noun.range.end..].starts_with(['-', ':', '·', '*', '/'])
    {
        return;
    }
    // Guard dative personal pronoun `ihr` ("die ihr vertrauliche Informationen lieferten",
    // "er gab ihr gute Bücher") after relative/personal pronouns or finite verbs.
    if !bare
        && first.lower == "ihr"
        && gov == M::EMPTY
        && start > 0
        && (matches!(
            ts[start - 1].lower.as_str(),
            "die" | "der" | "das" | "wer" | "ich" | "du" | "er" | "sie" | "es" | "wir" | "man"
        ) || ts[start - 1].has_entry(M::VERB | M::FINITE))
    {
        return;
    }
    // Guard plural-looking nouns ending in -n that ZLEX only indexes as neuter nominalized
    // infinitives ("Diese Nachfolgen haben...").
    if !bare
        && first.lower == "diese"
        && noun.lower.ends_with("en")
        && noun.has_entry(M::NOUN | M::SINGULAR | M::NEUTER)
        && !noun.has_entry(M::NOUN | M::PLURAL)
        && ts
            .get(i + 1)
            .is_some_and(|v| v.has_entry(M::VERB | M::FINITE | M::PLURAL))
    {
        return;
    }
    // After an inverted copula a demonstrative can stand on its own
    // before a predicative genitive ("sind diese technischer Natur").
    if start > 0
        && matches!(det, Determiner::Demonstrative(_))
        && matches!(
            ts[start - 1].lower.as_str(),
            "ist" | "sind" | "war" | "waren" | "sei" | "seien" | "bleiben"
        )
        && adj.is_some_and(|a| a.has_entry(M::ADJ | M::GENITIVE))
        && noun.has_entry(M::NOUN | M::GENITIVE)
    {
        return;
    }
    // Postposition "nach": "Meine Meinung nach" -> "Meiner Meinung nach",
    // "Deine Ansicht nach" -> "Deiner Ansicht nach".
    if !bare
        && gov == M::EMPTY
        && adj.is_none()
        && matches!(
            noun.lower.as_str(),
            "meinung" | "ansicht" | "erfahrung" | "auffassung" | "überzeugung" | "einschätzung"
        )
        && ts.get(i + 1).is_some_and(|n| n.lower == "nach")
    {
        gov = M::DATIVE;
    }
    // Static `in` with abstract/location feminine nouns ("es gibt ... in unsere Gesellschaft",
    // "leben in diese Welt") requires dative. Stop backward scan at punctuation, bail on
    // perfect/directional participles or infinitives ("ist in die Politik gegangen",
    // "ist in die Zukunft gerichtet", "wichtig, in die Forschung zu investieren"), and
    // restrict to strictly static verbs.
    if !bare
        && start > 0
        && ts[start - 1].lower == "in"
        && matches!(
            noun.lower.as_str(),
            "gesellschaft"
                | "welt"
                | "zukunft"
                | "realität"
                | "praxis"
                | "theorie"
                | "lage"
                | "zeit"
                | "regel"
                | "hinsicht"
                | "weise"
                | "wirtschaft"
                | "politik"
                | "forschung"
                | "wissenschaft"
                | "geschichte"
                | "natur"
        )
        && !ts[i + 1..]
            .iter()
            .take(12)
            .take_while(|t| t.is_word())
            .any(|t| {
                t.has_entry(M::PAST_PART) || t.has_entry(M::VERB | M::INFINITIVE) || t.lower == "zu"
            })
        && {
            let clause_before: Vec<&Token> = ts[..start - 1]
                .iter()
                .rev()
                .take(8)
                .take_while(|t| t.is_word())
                .collect();
            let has_directional_cue = clause_before.iter().any(|t| {
                matches!(
                    t.lower.as_str(),
                    "geht"
                        | "gehen"
                        | "ging"
                        | "kommt"
                        | "kommen"
                        | "kam"
                        | "führt"
                        | "führen"
                        | "bringt"
                        | "bringen"
                        | "setzt"
                        | "setzen"
                        | "tritt"
                        | "treten"
                        | "schritt"
                        | "blick"
                        | "einblick"
                        | "eingriff"
                        | "eintritt"
                        | "wechsel"
                        | "weg"
                        | "investition"
                        | "investitionen"
                )
            });
            let has_static_verb = clause_before.iter().any(|t| {
                matches!(
                    t.lower.as_str(),
                    "gibt"
                        | "gab"
                        | "geben"
                        | "lebt"
                        | "leben"
                        | "lebte"
                        | "arbeitet"
                        | "arbeiten"
                        | "existiert"
                        | "existieren"
                )
            });
            has_static_verb && !has_directional_cue
        }
    {
        gov = M::DATIVE;
    }
    // In Wechselpräpositionen (`in`/`auf`/`an`/...), if the written determiner is ALREADY
    // unambiguously dative ("in einem Gesellschaft", "in dem Welt") or the noun is unambiguously
    // dative plural ("in die Ländern", "in die letzten Jahren"), disambiguate to DATIVE.
    if gov == (M::ACCUSATIVE | M::DATIVE) {
        let written_det_is_dat = !bare
            && matches!(
                first.lower.as_str(),
                "dem"
                    | "einem"
                    | "meinem"
                    | "deinem"
                    | "seinem"
                    | "ihrem"
                    | "unserem"
                    | "diesem"
                    | "jedem"
            );
        let noun_is_dat_pl_only = noun.has_entry(M::NOUN | M::PLURAL | M::DATIVE)
            && !noun.has_entry(M::NOUN | M::PLURAL | M::NOMINATIVE)
            && !noun.has_entry(M::NOUN | M::SINGULAR);
        if written_det_is_dat || noun_is_dat_pl_only {
            gov = M::DATIVE;
        }
    }
    let written = if bare { "" } else { first.lower.as_str() };
    if !bare {
        oblique_noun(
            doc,
            noun,
            written,
            start.checked_sub(1).map(|p| &ts[p]),
            out,
        );
    }
    let external_gov = gov;
    if !bare && gov.is_empty() {
        // A form with a valid case remains ambiguous. When a phrase has
        // no compatible reading, retain the case of the original article.
        // Skip demonstrative pronoun `das`/`die` right after a subordinating conjunction
        // ("dass das Zeit braucht", "weil das Probleme macht", "dass die Geld brauchen").
        let after_subord = start > 0
            && matches!(
                ts[start - 1].lower.as_str(),
                "dass"
                    | "weil"
                    | "wenn"
                    | "ob"
                    | "obwohl"
                    | "falls"
                    | "bevor"
                    | "nachdem"
                    | "sobald"
                    | "sodass"
                    | "indem"
                    | "solange"
                    | "damit"
                    | "während"
                    | "seitdem"
                    | "da"
                    | "was"
                    | "wer"
                    | "wie"
                    | "wo"
                    | "warum"
                    | "wann"
            );
        if matches!(
            written,
            "eine"
                | "ein"
                | "mein"
                | "meine"
                | "dein"
                | "deine"
                | "kein"
                | "keine"
                | "unser"
                | "unsere"
                | "ihr"
                | "ihre"
                | "sein"
                | "seine"
                | "diese"
                | "dieses"
                | "jede"
                | "jedes"
                | "solche"
                | "die"
                | "das"
        ) && !(after_subord && matches!(written, "die" | "das"))
            && (start == 0
                || (!ts[start - 1].is_punct(",")
                    && (!ts[start - 1].is_capitalized
                        || matches!(
                            written,
                            "die" | "das" | "eine" | "meine" | "keine" | "diese" | "solche"
                        ))))
            && (noun.has_entry(M::NOUN | M::FEMININE)
                || noun.has_entry(M::NOUN | M::NEUTER)
                || noun.has_entry(M::NOUN | M::PLURAL))
            && !(matches!(
                written,
                "ein" | "mein" | "dein" | "kein" | "unser" | "ihr" | "sein"
            ) && noun.has_entry(M::NOUN | M::MASCULINE))
        {
            gov = M::NOMINATIVE | M::ACCUSATIVE;
        }
    }
    // Some apparent determiners also occur as verbs or independent pronouns.
    if gov == M::EMPTY
        && matches!(written, "sein" | "ihr" | "meine" | "meinen" | "ein")
        && start > 0
        && adj.is_none()
    {
        return;
    }
    let mut options = Vec::new();
    for e in &noun.analyses {
        if !e.morph.contains(M::NOUN) {
            continue;
        }
        let gender = e.morph & M::GENDER_MASK;
        // Plural-only nouns such as "Eltern" need no grammatical gender.
        if gender.0.count_ones() != 1 && (e.morph.contains(M::SINGULAR) || !gender.is_empty()) {
            return;
        }
        for num in [M::SINGULAR, M::PLURAL] {
            if !e.morph.contains(num) {
                continue;
            }
            for case in [M::NOMINATIVE, M::ACCUSATIVE, M::DATIVE, M::GENITIVE] {
                if gov != M::EMPTY && !gov.intersects(case) {
                    continue;
                }
                // "Grüßen" can also denote the act of greeting. Only
                // prefer the plural if the adjective rules out that reading.
                if bare
                    && case == M::DATIVE
                    && num == M::SINGULAR
                    && gender == M::NEUTER
                    && noun.has_entry(M::NOUN | M::PLURAL | M::DATIVE)
                    && noun.lower.ends_with("en")
                    && adj.is_some_and(|a| !a.lower.ends_with("em"))
                    && doc
                        .lexicon
                        .lookup(&noun.lower)
                        .iter()
                        .any(|e| e.morph.contains(M::VERB | M::INFINITIVE))
                {
                    continue;
                }
                // Dative singular -e homographs of productive plurals
                // ("Freunde", "Tage" etc.) are poor correction targets.
                if case == M::DATIVE
                    && num == M::SINGULAR
                    && noun.lower.ends_with('e')
                    && noun.has_entry(M::NOUN | M::PLURAL)
                    && !e.morph.contains(M::NOMINATIVE)
                    && !matches!(written, "dem" | "einem" | "meinem" | "diesem")
                {
                    continue;
                }
                let slot = Slot { case, num, gender };
                let Some(article) = slot.article(det) else {
                    continue;
                };
                let noun_fix = if e.morph.contains(case) {
                    None
                } else if num == M::PLURAL
                    && (case == M::DATIVE || e.morph.contains(M::DATIVE))
                    && ((gov == M::DATIVE || gov == M::ACCUSATIVE) || (!bare && article == written))
                {
                    // Only productive dative -n, never replace a compound by its head.
                    // Scan all forms of the lemma so dual-plural nouns ("Mütter" vs "Muttern")
                    // find the matching stem rather than stopping at an unrelated plural.
                    let Some(form) = doc
                        .lexicon
                        .forms_for_lemma(e.lemma_id)
                        .iter()
                        .filter(|f| f.morph.contains(M::NOUN | num | case))
                        .map(|f| doc.lexicon.word_str(f.word_id))
                        .find(|form| {
                            form.strip_suffix('n') == Some(noun.text.as_str())
                                || noun.text.strip_suffix('n') == Some(*form)
                        })
                    else {
                        continue;
                    };
                    Some(form)
                } else {
                    continue;
                };
                let cost = u8::from(written != article) + u8::from(noun_fix.is_some());
                options.push((cost, slot, article, noun_fix));
            }
        }
    }
    let Some(cost) = options.iter().map(|o| o.0).min() else {
        return;
    };
    options.retain(|o| o.0 == cost);
    // For ditransitive verbs ("Ich mache meine Urlaub" -> cost 1 in both ACC "meinen" and DAT "meinem"),
    // prefer ACCUSATIVE when the written determiner isn't already dative, since an inanimate direct
    // object is far more common than a broken dative recipient.
    if ditransitive_acc
        && cost > 0
        && options.iter().any(|o| o.1.case == M::ACCUSATIVE)
        && !matches!(
            written,
            "dem" | "einem" | "meinem" | "deinem" | "seinem" | "ihrem" | "unserem" | "diesem"
        )
    {
        options.retain(|o| o.1.case == M::ACCUSATIVE);
    }
    // For genitive prepositions ("wegen seine Unfähigkeiten"), both GENITIVE ("seiner")
    // and colloquial DATIVE ("seinen") are allowed when valid (cost == 0), but when fixing
    // an actual error (cost > 0) prefer standard written GENITIVE.
    if gov == (M::GENITIVE | M::DATIVE)
        && cost > 0
        && options.iter().any(|o| o.1.case == M::GENITIVE)
    {
        options.retain(|o| o.1.case == M::GENITIVE);
    }
    let (_, slot, ref article, noun_fix) = options[0];
    if cost > 0 && options.iter().all(|o| o.2 == *article && o.3 == noun_fix) {
        if let Some(form) = noun_fix {
            // The unmarked form may have a separate, valid singular reading (ignoring
            // obsolete dative singular -e homographs of productive plurals like "Probleme").
            let has_real_sing = noun.analyses.iter().any(|e| {
                e.morph.contains(M::NOUN | M::SINGULAR | slot.case)
                    && !(slot.case == M::DATIVE
                        && noun.lower.ends_with('e')
                        && noun.has_entry(M::NOUN | M::PLURAL)
                        && !e.morph.contains(M::NOMINATIVE))
            });
            if !bare || !has_real_sing {
                propose(
                    out,
                    noun,
                    "de.plural-case",
                    "Prüfen Sie die Kasusendung im Plural.",
                    form,
                );
            }
        }
        // Allow mid-sentence definite-article gender fixes ("die Ingenieurstudium" -> "das",
        // "das Idee" -> "die") when the written article is impossible in every case/number.
        let impossible_def = matches!(det, Determiner::Definite)
            && matches!(written, "die" | "das")
            && !noun.has_entry(M::NOUN | M::PLURAL)
            && !ts
                .get(start.wrapping_sub(1))
                .is_some_and(|p| p.is_punct(",") || p.is_capitalized);
        if !bare
            && article != written
            // A guessed compound head can be an unrelated suffix
            // ("Kriminalist" ends in "List"). Require either a direct lexicon entry
            // or a productive German compound whose head is attested (>= 5 chars).
            && (doc
                .lexicon
                .lookup(&noun.text)
                .iter()
                .any(|e| e.morph.contains(M::NOUN))
                || super::super::academic::german_compound(doc.lexicon, None, &noun.text))
            && (external_gov != M::EMPTY
                || !matches!(det, Determiner::Definite)
                || start == 0
                || impossible_def)
            && (gov != M::EMPTY || slot.case.intersects(M::NOMINATIVE | M::ACCUSATIVE))
            && (gov != M::EMPTY
                || !matches!(det, Determiner::Mixed("ein"))
                || !noun.has_entry(M::NOUN | M::PLURAL))
        {
            propose(
                out,
                first,
                "de.determiner",
                "Passen Sie den Begleiter an Kasus, Genus und Zahl an.",
                article,
            )
        }
    }
    if let Some(adj) = adj
        && (cost == 0 || options.iter().all(|o| o.2 == *article && o.3 == noun_fix))
        && options
            .iter()
            .all(|o| o.1.adjective(det) == slot.adjective(det))
        && let Some(fix) = adjective_form(doc, adj, slot, det)
    {
        propose(
            out,
            adj,
            "de.adjective-ending",
            "Prüfen Sie die Endung des Adjektivs.",
            &fix,
        )
    }
}

/// Coordinated dative plural after a dative preposition + `und`
/// ("zwischen Frauen und Männer" -> "Männern", "mit Kindern und Freunde" -> "Freunden"),
/// plus plural greeting "liebe/viele/freundliche Gruße" -> "Grüße".
fn check_extra_plural(doc: &Document<'_>, ts: &[Token], i: usize, out: &mut Vec<Finding>) {
    let tok = &ts[i];
    // 1. "liebe/viele/freundliche/herzliche/beste Gruße" -> "Grüße"
    if tok.text == "Gruße"
        && i > 0
        && matches!(
            ts[i - 1].lower.as_str(),
            "liebe" | "viele" | "freundliche" | "herzliche" | "beste" | "schöne"
        )
    {
        propose(
            out,
            tok,
            "de.noun-ending",
            "Im Plural heißt es „Grüße“.",
            "Grüße",
        );
        return;
    }
    // 2. "<DAT-prep> <PL-noun> und <PL-noun missing -n>" ("zwischen Frauen und Männer" -> "Männern")
    if i >= 3
        && ts[i - 1].lower == "und"
        && ts[i - 2].is_capitalized
        && ts[i - 2].has_entry(M::NOUN | M::PLURAL | M::DATIVE)
        && matches!(
            ts[i - 3].lower.as_str(),
            "mit"
                | "von"
                | "bei"
                | "aus"
                | "zu"
                | "nach"
                | "seit"
                | "gegenüber"
                | "zwischen"
                | "unter"
        )
        && tok.is_capitalized
        && !tok.is_all_caps
        && tok.has_entry(M::NOUN | M::PLURAL)
        && !tok.has_entry(M::NOUN | M::PLURAL | M::DATIVE)
        && !tok.has_entry(M::NOUN | M::SINGULAR)
        && let Some(lid) = tok.lemma_matching(M::NOUN | M::PLURAL)
        && let Some(dat_pl) = doc
            .lexicon
            .inflect(lid, M::NOUN | M::PLURAL | M::DATIVE, M::EMPTY)
        && dat_pl.strip_suffix('n') == Some(tok.text.as_str())
    {
        propose(
            out,
            tok,
            "de.plural-case",
            "Prüfen Sie die Dativendung im Plural.",
            dat_pl,
        );
    }
}

impl Linter for Agreement {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        for_each_sentence(doc, |_, ts| {
            for (i, t) in ts.iter().enumerate() {
                if t.is_word() {
                    contracted(doc, ts, i, out);
                    check_phrase(doc, ts, i, out);
                    check_extra_plural(doc, ts, i, out);
                }
            }
        })
    }
}
