//! In-house French grammar, agreement, mood/participle, and homophone linters
//! built on `Document`, `Lexicon`, and `MorphTag`.

use crate::doc::{Document, Token};
use crate::expr::{Linter, for_each_sentence, match_case};
use crate::lexicon::Lexicon;
use crate::morph::MorphTag;
use crate::{Finding, Kind};

pub(super) fn linters() -> Vec<Box<dyn Linter>> {
    vec![
        Box::new(AgreementLinter),
        Box::new(VerbMoodParticipleLinter),
        Box::new(HomophonePrepositionLinter),
        Box::new(StyleLinter),
    ]
}

// ---------------------------------------------------------------------------
// Shared French morphological helpers
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
struct NpFeatures {
    gender: Option<MorphTag>,
    number: MorphTag,
    head_idx: usize,
    end_idx: usize,
}

fn is_fr_clause_start(tokens: &[Token], idx: usize) -> bool {
    if idx == 0 {
        return true;
    }
    let prev = &tokens[idx - 1];
    if matches!(prev.text.as_str(), ";" | ":" | "," | "—" | "–") {
        return true;
    }
    prev.is_word()
        && matches!(
            prev.lower.as_str(),
            "et" | "mais"
                | "ou"
                | "donc"
                | "or"
                | "ni"
                | "car"
                | "que"
                | "qu'"
                | "qui"
                | "quand"
                | "lorsque"
                | "lorsqu'"
                | "puisque"
                | "puisqu'"
                | "comme"
                | "si"
                | "pendant"
                | "alors"
                | "quoique"
                | "quoiqu'"
        )
}

fn is_fr_clitic(w: &str) -> bool {
    matches!(
        w,
        "ne" | "n'"
            | "me"
            | "m'"
            | "te"
            | "t'"
            | "se"
            | "s'"
            | "le"
            | "la"
            | "les"
            | "l'"
            | "nous"
            | "vous"
            | "lui"
            | "leur"
            | "y"
            | "en"
    )
}

fn det_gender_number(w: &str) -> Option<(Option<MorphTag>, MorphTag)> {
    match w {
        "un" | "le" | "ce" | "cet" | "mon" | "ton" | "son" | "du" | "au" => {
            Some((Some(MorphTag::MASCULINE), MorphTag::SINGULAR))
        }
        "une" | "la" | "cette" | "ma" | "ta" | "sa" => {
            Some((Some(MorphTag::FEMININE), MorphTag::SINGULAR))
        }
        "l'" | "chaque" | "notre" | "votre" | "leur" | "aucun" | "aucune" | "quelque" => {
            let g = match w {
                "aucun" => Some(MorphTag::MASCULINE),
                "aucune" => Some(MorphTag::FEMININE),
                _ => None,
            };
            Some((g, MorphTag::SINGULAR))
        }
        "les" | "des" | "ces" | "mes" | "tes" | "ses" | "nos" | "vos" | "leurs" | "plusieurs"
        | "quelques" | "aux" | "tous" | "toutes" => {
            let g = match w {
                "tous" => Some(MorphTag::MASCULINE),
                "toutes" => Some(MorphTag::FEMININE),
                _ => None,
            };
            Some((g, MorphTag::PLURAL))
        }
        _ => None,
    }
}

/// Unique gender of a French noun across its `NOUN` entries (`MASCULINE` or `FEMININE`, or `None` if epicene/ambiguous).
fn noun_unique_gender(tok: &Token) -> Option<MorphTag> {
    let mut g = MorphTag::EMPTY;
    for e in &tok.analyses {
        if e.morph.contains(MorphTag::NOUN) {
            g |= e.morph & (MorphTag::MASCULINE | MorphTag::FEMININE);
        }
    }
    if g == MorphTag::MASCULINE || g == MorphTag::FEMININE {
        Some(g)
    } else {
        None
    }
}

fn noun_unique_number(tok: &Token) -> Option<MorphTag> {
    let mut n = MorphTag::EMPTY;
    for e in &tok.analyses {
        if e.morph.contains(MorphTag::NOUN) {
            n |= e.morph & MorphTag::NUMBER_MASK;
        }
    }
    if n == MorphTag::SINGULAR || n == MorphTag::PLURAL {
        Some(n)
    } else {
        None
    }
}

fn is_fr_prenominal_adj(w: &str) -> bool {
    matches!(
        w,
        "nouveau"
            | "nouvel"
            | "nouvelle"
            | "nouveaux"
            | "nouvelles"
            | "bon"
            | "bonne"
            | "bons"
            | "bonnes"
            | "mauvais"
            | "mauvaise"
            | "mauvaises"
            | "grand"
            | "grande"
            | "grands"
            | "grandes"
            | "petit"
            | "petite"
            | "petits"
            | "petites"
            | "jeune"
            | "jeunes"
            | "vieux"
            | "vieil"
            | "vieille"
            | "vieilles"
            | "beau"
            | "bel"
            | "belle"
            | "beaux"
            | "belles"
            | "haut"
            | "haute"
            | "hauts"
            | "hautes"
            | "gros"
            | "grosse"
            | "grosses"
            | "long"
            | "longue"
            | "longs"
            | "longues"
            | "premier"
            | "première"
            | "premiers"
            | "premières"
            | "dernier"
            | "dernière"
            | "derniers"
            | "dernières"
            | "autre"
            | "autres"
            | "même"
            | "mêmes"
            | "ancien"
            | "ancienne"
            | "anciens"
            | "anciennes"
            | "seul"
            | "seule"
            | "seuls"
            | "seules"
            | "vrai"
            | "vraie"
            | "vrais"
            | "vraies"
            | "faux"
            | "fausse"
            | "fausses"
            | "meilleur"
            | "meilleure"
            | "meilleurs"
            | "meilleures"
            | "prochain"
            | "prochaine"
            | "prochains"
            | "prochaines"
            | "simple"
            | "simples"
            | "double"
            | "doubles"
            | "faible"
            | "faibles"
            | "fort"
            | "forte"
            | "forts"
            | "fortes"
            | "plein"
            | "pleine"
            | "pleins"
            | "pleines"
            | "tel"
            | "telle"
            | "tels"
            | "telles"
            | "deuxième"
            | "troisième"
            | "quatrième"
            | "cinquième"
            | "large"
            | "larges"
            | "nécessaire"
            | "nécessaires"
            | "vaste"
            | "vastes"
            | "véritable"
            | "véritables"
            | "principal"
            | "principale"
            | "principaux"
            | "principales"
            | "future"
            | "futur"
            | "futurs"
            | "futures"
            | "rare"
            | "rares"
            | "brève"
            | "bref"
            | "brefs"
            | "brèves"
            | "court"
            | "courte"
            | "courts"
            | "courtes"
            | "propre"
            | "propres"
    )
}

/// Parse a French determiner + optional pre-nominal adj + head noun starting at `idx`.
fn parse_fr_np(tokens: &[Token], idx: usize) -> Option<NpFeatures> {
    let det = tokens.get(idx)?;
    if !det.is_word() {
        return None;
    }
    let (det_g, det_n) = det_gender_number(&det.lower)?;
    // Guard superlative "les plus <adj>" / "la plus <adj>" / "le moins <adj>" and clitic "l'a".
    if tokens.get(idx + 1).is_some_and(|t| {
        matches!(
            t.lower.as_str(),
            "plus" | "moins" | "mieux" | "a" | "ont" | "est"
        )
    }) {
        return None;
    }
    let mut j = idx + 1;
    // Allow up to 1 genuine pre-nominal adjective (e.g., "nouvelle approche", "grands résultats")
    if tokens.get(j).is_some_and(|t| {
        t.is_word()
            && is_fr_prenominal_adj(&t.lower)
            && tokens
                .get(j + 1)
                .is_some_and(|n| n.is_word() && n.has_entry(MorphTag::NOUN))
    }) {
        j += 1;
    }
    let head = tokens.get(j)?;
    if !head.is_word()
        || !head.has_entry(MorphTag::NOUN)
        || head.has_entry(MorphTag::DET)
        || head.is_all_caps
    {
        return None;
    }
    // Possessives use the masculine form before a feminine vowel onset.
    // Keep `None` for epicene nouns with ungendered determiners ("Les voiles") so
    // agreement checks number only without forcing masculine.
    let gender = noun_unique_gender(head).or(det_g);
    Some(NpFeatures {
        gender,
        number: det_n,
        head_idx: j,
        end_idx: j + 1,
    })
}

/// Skip optional French prepositional phrase (`de cet article`, `des mesures`, `d'étude`, `en ligne`)
/// and post-nominal adjective(s) after a subject NP.
fn skip_fr_np_modifiers(tokens: &[Token], mut idx: usize) -> usize {
    // Optional post-nominal adjective
    if tokens.get(idx).is_some_and(|t| {
        t.is_word() && t.has_entry(MorphTag::ADJ) && !t.has_entry(MorphTag::VERB | MorphTag::FINITE)
    }) {
        idx += 1;
    }
    // Optional PP: `de/d'/du/des/en/à/dans/sur/avec/pour/par + [det] + [adj] + noun`
    if tokens.get(idx).is_some_and(|t| {
        t.is_word()
            && matches!(
                t.lower.as_str(),
                "de" | "d'" | "du" | "des" | "en" | "à" | "dans" | "sur" | "avec" | "pour" | "par"
            )
    }) {
        let mut j = idx + 1;
        if tokens
            .get(j)
            .is_some_and(|t| t.is_word() && det_gender_number(&t.lower).is_some())
        {
            j += 1;
        }
        let mut steps = 0;
        while j < tokens.len() && steps < 3 {
            let t = &tokens[j];
            if t.is_word()
                && (t.has_entry(MorphTag::NOUN)
                    || t.has_entry(MorphTag::ADJ)
                    || t.has_entry(MorphTag::PROPER_NOUN))
                && !matches!(
                    t.lower.as_str(),
                    "est"
                        | "sont"
                        | "a"
                        | "ont"
                        | "reste"
                        | "restent"
                        | "peut"
                        | "peuvent"
                        | "doit"
                        | "doivent"
                        | "va"
                        | "vont"
                        | "fait"
                        | "font"
                )
            {
                j += 1;
                steps += 1;
            } else {
                break;
            }
        }
        if j > idx + 1 {
            idx = j;
        }
    }
    idx
}

fn starts_with_vowel_or_h(word: &str) -> bool {
    let lower = word.to_lowercase();
    lower.starts_with([
        'a', 'e', 'i', 'o', 'u', 'y', 'à', 'â', 'é', 'è', 'ê', 'ë', 'î', 'ï', 'ô', 'ù', 'û', 'ü',
        'œ', 'h',
    ])
}

fn synthesize_fr_verb(
    lex: &Lexicon,
    verb: &Token,
    person: MorphTag,
    number: MorphTag,
    required_mood: Option<MorphTag>,
) -> Option<String> {
    // When `required_mood` is `None` (general subject–verb agreement), accept ANY finite mood
    // (indicative, conditional, subjunctive) that already agrees in person & number!
    if let Some(mood) = required_mood {
        if verb.has_entry(MorphTag::VERB | MorphTag::FINITE | mood | person | number) {
            return None;
        }
    } else if verb.has_entry(MorphTag::VERB | MorphTag::FINITE | person | number) {
        return None;
    }

    let mood = required_mood.unwrap_or_else(|| {
        if verb.has_entry(MorphTag::VERB | MorphTag::CONDITIONAL)
            && !verb.has_entry(MorphTag::VERB | MorphTag::INDICATIVE)
        {
            MorphTag::CONDITIONAL
        } else if verb.has_entry(MorphTag::VERB | MorphTag::SUBJUNCTIVE)
            && !verb.has_entry(MorphTag::VERB | MorphTag::INDICATIVE)
        {
            MorphTag::SUBJUNCTIVE
        } else {
            MorphTag::INDICATIVE
        }
    });
    // Preserve tense if imperfect/future, otherwise present.
    let tense = if verb.has_entry(MorphTag::VERB | MorphTag::IMPERFECT)
        && !verb.has_entry(MorphTag::VERB | MorphTag::PRESENT)
    {
        MorphTag::IMPERFECT
    } else if verb.has_entry(MorphTag::VERB | MorphTag::FUTURE)
        && !verb.has_entry(MorphTag::VERB | MorphTag::PRESENT)
    {
        MorphTag::FUTURE
    } else {
        MorphTag::PRESENT
    };

    let lid = verb
        .lemma_matching(MorphTag::AUXILIARY)
        .or_else(|| verb.lemma_matching(MorphTag::VERB | MorphTag::FINITE))
        .or_else(|| verb.lemma_matching(MorphTag::VERB))?;

    let target = lex.inflect(
        lid,
        MorphTag::VERB | MorphTag::FINITE | mood | tense | person | number,
        MorphTag::EMPTY,
    )?;
    if target.eq_ignore_ascii_case(&verb.text) {
        None
    } else {
        Some(target.to_owned())
    }
}

/// Returns `(optional_gender, number)` for the clause subject. `None` gender means
/// speaker-dependent (`je`/`tu`/`nous`/`vous`) where both masculine and feminine are valid.
fn extract_clause_subject_gn(
    tokens: &[Token],
    copula_idx: usize,
) -> Option<(Option<MorphTag>, MorphTag)> {
    // Walk backwards from copula/aux to find pronoun or NP subject in the same clause.
    let mut start = copula_idx;
    while start > 0 {
        let t = &tokens[start - 1];
        if matches!(t.text.as_str(), "," | ";" | ":" | "." | "!" | "?")
            || matches!(
                t.lower.as_str(),
                "que"
                    | "qu'"
                    | "qui"
                    | "dont"
                    | "où"
                    | "lequel"
                    | "laquelle"
                    | "lesquels"
                    | "lesquelles"
                    | "auquel"
                    | "auxquels"
                    | "auxquelles"
                    | "duquel"
                    | "desquels"
                    | "desquelles"
                    | "mais"
                    | "et"
                    | "car"
                    | "si"
                    | "quand"
                    | "lorsque"
                    | "lorsqu'"
                    | "comme"
                    | "puisque"
                    | "puisqu'"
                    | "pendant"
                    | "alors"
            )
        {
            // Guard coordinated subjects ("la qualité et la précision ... sont discutés",
            // "ni le nombre ni la nature ... n'aient été prédéterminés"): abort rather than picking only the second NP!
            if matches!(t.lower.as_str(), "et" | "ni")
                && tokens
                    .get(start)
                    .is_some_and(|t| det_gender_number(&t.lower).is_some())
            {
                return None;
            }
            break;
        }
        start -= 1;
    }
    let slice_start = start;
    // Guard "ainsi que" coordinated subjects ("X ainsi que Y sont ...")
    if slice_start >= 2
        && tokens[slice_start - 2].lower == "ainsi"
        && tokens[slice_start - 1].lower == "que"
    {
        return None;
    }
    // "qui nous fait rire" or "par lesquels sont produites les richesses" has a relative
    // clause boundary or inverted post-verbal subject.
    if slice_start > 0
        && matches!(
            tokens[slice_start - 1].lower.as_str(),
            "qui"
                | "lequel"
                | "laquelle"
                | "lesquels"
                | "lesquelles"
                | "auquel"
                | "auxquels"
                | "auxquelles"
                | "duquel"
                | "desquels"
                | "desquelles"
                | "où"
        )
    {
        return None;
    }
    let has_intervening_verb = |from: usize| {
        tokens[from..copula_idx].iter().any(|t| {
            (t.has_entry(MorphTag::VERB | MorphTag::FINITE)
                || t.has_entry(MorphTag::VERB | MorphTag::INFINITIVE))
                && !t.has_entry(MorphTag::NOUN)
                && !t.has_entry(MorphTag::ADJ)
                && !t.has_entry(MorphTag::PRON)
        })
    };
    let cop_lower = tokens
        .get(copula_idx)
        .map(|t| t.lower.as_str())
        .unwrap_or("");
    let cop_is_plural = matches!(
        cop_lower,
        "sont"
            | "sommes"
            | "êtes"
            | "étaient"
            | "étions"
            | "étiez"
            | "paraissent"
            | "semblent"
            | "restent"
            | "deviennent"
    );
    let cop_is_singular = matches!(cop_lower, "est" | "était" | "suis" | "es");
    let check_num = |num: MorphTag| {
        !(cop_is_plural && num == MorphTag::SINGULAR)
            && !(cop_is_singular && num == MorphTag::PLURAL)
    };
    if let Some(subj) = tokens.get(slice_start) {
        if matches!(subj.lower.as_str(), "au" | "aux" | "du") {
            return None;
        }
        let pron_gn = match subj.lower.as_str() {
            "il" | "on" => Some((Some(MorphTag::MASCULINE), MorphTag::SINGULAR)),
            "elle" => Some((Some(MorphTag::FEMININE), MorphTag::SINGULAR)),
            "ils" => Some((Some(MorphTag::MASCULINE), MorphTag::PLURAL)),
            "elles" => Some((Some(MorphTag::FEMININE), MorphTag::PLURAL)),
            "nous" | "vous" => Some((None, MorphTag::PLURAL)),
            "je" | "j'" | "tu" => Some((None, MorphTag::SINGULAR)),
            _ => None,
        };
        if let Some((g, n)) = pron_gn {
            if slice_start + 1 > copula_idx
                || has_intervening_verb(slice_start + 1)
                || !check_num(n)
            {
                return None;
            }
            return Some((g, n));
        }
        if let Some(np) = parse_fr_np(tokens, slice_start) {
            // Do not carry agreement across another finite/infinitive clause when the
            // subject search had to cross an embedded predicate.
            if np.end_idx > copula_idx || has_intervening_verb(np.end_idx) || !check_num(np.number)
            {
                return None;
            }
            return Some((np.gender, np.number));
        }
    }
    None
}

// ---------------------------------------------------------------------------
// 1. French agreement: subject–verb, determiner–noun, and adjectives
// ---------------------------------------------------------------------------

struct AgreementLinter;

impl Linter for AgreementLinter {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        for_each_sentence(doc, |_, tokens| {
            // A. Subject pronoun + finite verb agreement
            for i in 0..tokens.len().saturating_sub(1) {
                let subj = &tokens[i];
                if !subj.is_word() {
                    continue;
                }
                // Guard object pronouns like "nous" in "Il nous a dit" or "X, nous a orientés":
                if matches!(subj.lower.as_str(), "nous" | "vous") {
                    if !is_fr_clause_start(tokens, i) || (i > 0 && tokens[i - 1].lower == "qui") {
                        continue;
                    }
                    if i > 0
                        && tokens[i - 1].is_punct(",")
                        && tokens.get(i + 1).is_some_and(|n| {
                            matches!(n.lower.as_str(), "a" | "est" | "ont" | "sont")
                        })
                    {
                        continue;
                    }
                }
                let (person, number) = match subj.lower.as_str() {
                    "je" | "j'" => (MorphTag::FIRST, MorphTag::SINGULAR),
                    "tu" => (MorphTag::SECOND, MorphTag::SINGULAR),
                    "il" | "elle" | "on" => (MorphTag::THIRD, MorphTag::SINGULAR),
                    "nous" => (MorphTag::FIRST, MorphTag::PLURAL),
                    "vous" => (MorphTag::SECOND, MorphTag::PLURAL),
                    "ils" | "elles" => (MorphTag::THIRD, MorphTag::PLURAL),
                    _ => continue,
                };
                // Skip up to 2 intervening clitics ("nous nous sommes", "il s'est", "elle n'a")
                let mut v_idx = i + 1;
                let mut clitics = 0;
                while v_idx < tokens.len()
                    && clitics < 2
                    && is_fr_clitic(&tokens[v_idx].lower)
                    && tokens
                        .get(v_idx + 1)
                        .is_some_and(|n| n.has_entry(MorphTag::VERB))
                {
                    v_idx += 1;
                    clitics += 1;
                }
                let Some(verb) = tokens.get(v_idx) else {
                    continue;
                };
                if !verb.is_word()
                    || verb.is_capitalized
                    || !verb.has_entry(MorphTag::VERB | MorphTag::FINITE)
                    || (verb.has_entry(MorphTag::SUBJUNCTIVE)
                        && !verb.has_entry(MorphTag::AUXILIARY))
                    || verb.has_entry(MorphTag::PRON)
                    || verb.has_entry(MorphTag::ADV)
                {
                    continue;
                }
                // Guard subjunctive contexts (handled separately by VerbMoodParticipleLinter)
                if i >= 2
                    && matches!(tokens[i - 1].lower.as_str(), "que" | "qu'")
                    && matches!(
                        tokens[i - 2].lower.as_str(),
                        "faut" | "bien" | "pour" | "afin" | "avant" | "sans" | "quoique"
                    )
                {
                    continue;
                }
                // Guard "c'est" / "s'est" handled by homophone linter ("Il c'est trompé")
                if tokens[i + 1].lower == "c'" {
                    continue;
                }
                if let Some(fix) = synthesize_fr_verb(doc.lexicon, verb, person, number, None) {
                    out.push(Finding::new(
                        verb.range.clone(),
                        "fr.subject-verb",
                        Kind::Grammar,
                        format!("Accordez le verbe avec le sujet « {} ».", subj.text),
                        vec![match_case(&verb.text, &fix)],
                    ));
                }
            }

            // B. Subject NP + optional PP + finite verb agreement
            for i in 0..tokens.len().saturating_sub(2) {
                if !is_fr_clause_start(tokens, i) {
                    continue;
                }
                // Don't treat an NP after `que`/`qu'` when followed by a subjunctive trigger (handled in VerbMoodParticipleLinter)
                if i >= 2
                    && matches!(tokens[i - 1].lower.as_str(), "que" | "qu'")
                    && matches!(
                        tokens[i - 2].lower.as_str(),
                        "faut" | "bien" | "pour" | "afin" | "avant" | "sans"
                    )
                {
                    continue;
                }
                // Skip if preceded by preposition ("dans le laboratoire", "de cette étude")
                if i > 0
                    && tokens[i - 1].has_entry(MorphTag::PREP)
                    && !tokens[i - 1].has_entry(MorphTag::SUB_CONJ)
                {
                    continue;
                }
                // Skip coordinated subject NPs ("le coton et le lin sont", "X ainsi que Y sont",
                // "de l'industrie, du commerce puissent"): guard `ainsi que` unconditionally since
                // `ainsi que` links two coordinated NPs into a plural subject.
                if i >= 2 && tokens[i - 2].lower == "ainsi" && tokens[i - 1].lower == "que" {
                    continue;
                }
                if i > 0 && matches!(tokens[i - 1].lower.as_str(), "et" | "ou" | "ni") {
                    continue;
                }
                if i > 0
                    && tokens[i - 1].is_punct(",")
                    && !tokens[..i]
                        .iter()
                        .any(|t| t.is_word() && t.has_entry(MorphTag::VERB | MorphTag::FINITE))
                {
                    continue;
                }
                // Skip contracted preposition+article phrases ("Au niveau de ces frontières se produisent...",
                // "Aux termes de...", "Du fait de...") which are prepositional phrases, never subjects.
                if matches!(tokens[i].lower.as_str(), "au" | "aux" | "du") {
                    continue;
                }
                let Some(np) = parse_fr_np(tokens, i) else {
                    continue;
                };
                // Skip collective heads ("l'ensemble des...", "la plupart des...", "une partie des...")
                if matches!(
                    tokens[np.head_idx].lower.as_str(),
                    "ensemble"
                        | "plupart"
                        | "majorité"
                        | "minorité"
                        | "partie"
                        | "nombre"
                        | "groupe"
                ) && tokens
                    .get(np.end_idx)
                    .is_some_and(|t| matches!(t.lower.as_str(), "de" | "des" | "d'"))
                {
                    continue;
                }

                let mut v_idx = skip_fr_np_modifiers(tokens, np.end_idx);
                // Skip up to 2 clitics (`se`, `ne`, `n'`, `s'`) before verb
                let mut clitics = 0;
                while v_idx < tokens.len()
                    && clitics < 2
                    && is_fr_clitic(&tokens[v_idx].lower)
                    && tokens
                        .get(v_idx + 1)
                        .is_some_and(|n| n.has_entry(MorphTag::VERB))
                {
                    v_idx += 1;
                    clitics += 1;
                }
                let Some(verb) = tokens.get(v_idx) else {
                    continue;
                };
                if !verb.is_word()
                    || verb.is_capitalized
                    || !verb.has_entry(MorphTag::VERB | MorphTag::FINITE)
                    || verb.has_entry(MorphTag::ADV)
                    || verb.has_entry(MorphTag::PREP)
                    || verb.has_entry(MorphTag::CONJ)
                {
                    continue;
                }
                // Guard if `verb` is actually a post-nominal adjective (e.g. "Les mesures observées"),
                // but never skip auxiliary `être`/`avoir` ("est" also has an ADJ "east" entry!).
                if (verb.has_entry(MorphTag::ADJ) || verb.has_entry(MorphTag::PAST_PART))
                    && !verb.has_entry(MorphTag::AUXILIARY)
                {
                    continue;
                }
                // Guard fixed PP "en cours" and nouns inside a PP whose modifier stopped early
                // ("dans certaines séries").
                if (verb.lower == "cours" && v_idx > 0 && tokens[v_idx - 1].lower == "en")
                    || (verb.has_entry(MorphTag::NOUN)
                        && v_idx > 0
                        && (tokens[v_idx - 1].has_entry(MorphTag::DET)
                            || tokens[v_idx - 1].has_entry(MorphTag::PREP)
                            || matches!(
                                tokens[v_idx - 1].lower.as_str(),
                                "certaines"
                                    | "certains"
                                    | "quelques"
                                    | "plusieurs"
                                    | "différentes"
                                    | "différents"
                                    | "diverses"
                                    | "divers"
                                    | "autres"
                                    | "toutes"
                                    | "tous"
                            )))
                {
                    continue;
                }
                // Guard "son" / "on" / "et" homophones handled by HomophonePrepositionLinter
                if matches!(verb.lower.as_str(), "son" | "on" | "et" | "a") {
                    continue;
                }
                // Guard relative clauses where the NP is the object, not subject ("La méthode que le groupe a choisie")
                if tokens
                    .get(np.end_idx)
                    .is_some_and(|t| matches!(t.lower.as_str(), "que" | "qu'" | "dont" | "où"))
                {
                    continue;
                }
                if let Some(fix) =
                    synthesize_fr_verb(doc.lexicon, verb, MorphTag::THIRD, np.number, None)
                {
                    out.push(Finding::new(
                        verb.range.clone(),
                        "fr.subject-verb",
                        Kind::Grammar,
                        format!("Accordez le verbe avec « {} ».", tokens[np.head_idx].text),
                        vec![match_case(&verb.text, &fix)],
                    ));
                }
            }

            // C. Determiner + (optional pre-nominal adj) + Noun gender & number agreement
            for i in 0..tokens.len().saturating_sub(1) {
                let det = &tokens[i];
                if !det.is_word() {
                    continue;
                }
                let dw = det.lower.as_str();
                // Guard object clitic "le/la/les" preceded by subject pronoun ("nous les avons")
                // or gerund preposition "en" ("en les représentant").
                if matches!(dw, "le" | "la" | "les")
                    && i > 0
                    && (matches!(
                        tokens[i - 1].lower.as_str(),
                        "je" | "j'"
                            | "tu"
                            | "il"
                            | "elle"
                            | "on"
                            | "nous"
                            | "vous"
                            | "ils"
                            | "elles"
                            | "qui"
                            | "ne"
                            | "n'"
                    ) || (tokens[i - 1].lower == "en"
                        && tokens
                            .get(i + 1)
                            .is_some_and(|n| n.raw_morph.contains(MorphTag::PRES_PART))))
                {
                    continue;
                }
                let Some((det_g, det_n)) = det_gender_number(dw) else {
                    continue;
                };
                // Check optional pre-nominal adjective before head noun ("un nouvelle approche",
                // "une large part"). Allow nouns that also have a verb homograph ("part", "place",
                // "forme", "note", "marche") as long as they aren't auxiliaries.
                let mut n_idx = i + 1;
                if tokens.get(n_idx).is_some_and(|t| {
                    t.is_word()
                        && is_fr_prenominal_adj(&t.lower)
                        && tokens.get(n_idx + 1).is_some_and(|n| {
                            n.is_word()
                                && n.has_entry(MorphTag::NOUN)
                                && !n.has_entry(MorphTag::AUXILIARY)
                        })
                }) {
                    n_idx += 1;
                }
                let Some(noun) = tokens.get(n_idx) else {
                    continue;
                };
                // C2b. `au`/`du` + unambiguous plural noun ("au Pays-Bas" -> "aux", "du résultats" -> "des")
                //      (check plural countries before the capitalized-noun skip too!)
                if dw == "au"
                    && n_idx == i + 1
                    && matches!(
                        tokens[n_idx].text.as_str(),
                        "Pays-Bas"
                            | "États-Unis"
                            | "Etats-Unis"
                            | "Émirats"
                            | "Philippines"
                            | "Maldives"
                            | "Seychelles"
                            | "Antilles"
                            | "Balkans"
                            | "Alpes"
                            | "Pyrénées"
                    )
                {
                    out.push(Finding::new(
                        det.range.clone(),
                        "fr.det-noun-number",
                        Kind::Grammar,
                        format!("Utilisez « aux » devant « {} ».", tokens[n_idx].text),
                        vec![match_case(&det.text, "aux")],
                    ));
                    continue;
                }
                // Guard superlative ("la plus faible"), inclusive writing ("habitant·e·s", "expert·es"),
                // optional parenthetical plural ("tâche(s)"), all-caps acronyms ("La CPI"),
                // foreign capitalized titles ("la Service Dominant Logic"), and determiners ("un").
                if !noun.is_word()
                    || !noun.has_entry(MorphTag::NOUN)
                    || noun.has_entry(MorphTag::DET)
                    || (n_idx == i + 1 && noun.has_entry(MorphTag::VERB | MorphTag::FINITE))
                    || noun.has_entry(MorphTag::PREP)
                    || noun.has_entry(MorphTag::CONJ)
                    || noun.has_entry(MorphTag::NUM)
                    || matches!(
                        noun.lower.as_str(),
                        "deux"
                            | "trois"
                            | "quatre"
                            | "cinq"
                            | "six"
                            | "sept"
                            | "huit"
                            | "neuf"
                            | "dix"
                            | "onze"
                            | "douze"
                            | "treize"
                            | "quatorze"
                            | "quinze"
                            | "seize"
                            | "vingt"
                            | "trente"
                            | "quarante"
                            | "cinquante"
                            | "soixante"
                            | "cent"
                            | "mille"
                    )
                    || noun.is_all_caps
                    || noun.is_capitalized
                    || matches!(noun.lower.as_str(), "plus" | "moins" | "mieux")
                    || doc.text[noun.range.end..].starts_with('·')
                    || doc.text[noun.range.end..].starts_with("(s)")
                    || doc.text[noun.range.end..].starts_with("(x)")
                    || doc.text[noun.range.end..].starts_with("(e)")
                {
                    continue;
                }
                // Guard appositive compounds ("la variable sexe", "le secret défense") when N1 is epicene.
                if n_idx == i + 1
                    && tokens.get(n_idx + 1).is_some_and(|n2| {
                        n2.is_word()
                            && n2.has_entry(MorphTag::NOUN)
                            && !n2.has_entry(MorphTag::VERB)
                    })
                    && noun_unique_gender(noun).is_none()
                {
                    continue;
                }

                // C1. Number mismatch: plural determiner + singular-only noun ("Les résultat", "Les mesure", "Les enfant")
                if det_n == MorphTag::PLURAL && noun_unique_number(noun) == Some(MorphTag::SINGULAR)
                {
                    // Guard if `noun` is actually a singular adjective before a plural noun
                    if let Some(lid) = noun.lemma_matching(MorphTag::NOUN)
                        && let Some(plural_form) = doc.lexicon.inflect(
                            lid,
                            MorphTag::NOUN | MorphTag::PLURAL,
                            MorphTag::EMPTY,
                        )
                        && !plural_form.eq_ignore_ascii_case(&noun.text)
                    {
                        out.push(Finding::new(
                            noun.range.clone(),
                            "fr.det-noun-number",
                            Kind::Grammar,
                            format!(
                                "Accordez « {} » au pluriel avec « {} ».",
                                noun.text, det.text
                            ),
                            vec![match_case(&noun.text, plural_form)],
                        ));
                    }
                    continue;
                }

                // C2. Gender mismatch: singular gendered determiner (`un`/`une`/`le`/`la`/`ce`/`cet`/`cette`) + opposite-gender noun
                if let Some(dg) = det_g
                    && det_n == MorphTag::SINGULAR
                    && let Some(ng) = noun_unique_gender(noun)
                    && dg != ng
                    && !matches!(noun.lower.as_str(), "wifi" | "wi-fi" | "covid")
                {
                    let next_word = &tokens[i + 1].text;
                    let fix_det = match (dw, ng) {
                        ("un", MorphTag::FEMININE) => Some("une"),
                        ("une", MorphTag::MASCULINE) => Some("un"),
                        ("le", MorphTag::FEMININE) => {
                            if starts_with_vowel_or_h(next_word) {
                                Some("l'")
                            } else {
                                Some("la")
                            }
                        }
                        ("la", MorphTag::MASCULINE) => {
                            if starts_with_vowel_or_h(next_word) {
                                Some("l'")
                            } else {
                                Some("le")
                            }
                        }
                        ("ce" | "cet", MorphTag::FEMININE) => Some("cette"),
                        ("cette", MorphTag::MASCULINE) => {
                            if starts_with_vowel_or_h(next_word) {
                                Some("cet")
                            } else {
                                Some("ce")
                            }
                        }
                        _ => None,
                    };
                    if let Some(fix) = fix_det {
                        out.push(Finding::new(
                            det.range.clone(),
                            "fr.det-noun-gender",
                            Kind::Grammar,
                            format!("Accordez le déterminant en genre avec « {} ».", noun.text),
                            vec![match_case(&det.text, fix)],
                        ));
                    }
                    continue;
                }

                // C2b. `au`/`du` + unambiguous plural noun ("au Pays-Bas" -> "aux", "du résultats" -> "des")
                if matches!(dw, "au" | "du")
                    && n_idx == i + 1
                    && noun_unique_number(noun) == Some(MorphTag::PLURAL)
                {
                    let fix = if dw == "au" { "aux" } else { "des" };
                    out.push(Finding::new(
                        det.range.clone(),
                        "fr.det-noun-number",
                        Kind::Grammar,
                        format!(
                            "Accordez l’article contracté au pluriel avec « {} ».",
                            noun.text
                        ),
                        vec![match_case(&det.text, fix)],
                    ));
                    continue;
                }

                // C2d. Euphonic French determiners before a vowel:
                //      `ce <vowel-initial masc noun>` -> `cet` ("ce arbre" -> "cet"),
                //      `ma/ta/sa <vowel-initial fem noun>` -> `mon/ton/son` ("sa étude" -> "son").
                //      Exclude `h` (aspirated h: "ce hasard"), `y` (consonant glide: "ce yoga", "ce yaourt"),
                //      and "oui"/"onze"/"ouistiti".
                if n_idx == i + 1
                    && noun.lower.starts_with([
                        'a', 'e', 'i', 'o', 'u', 'à', 'â', 'é', 'è', 'ê', 'î', 'ô', 'ù', 'û', 'œ',
                    ])
                    && !matches!(
                        noun.lower.as_str(),
                        "oui" | "onze" | "ouistiti" | "ouistitis"
                    )
                {
                    let euphonic_fix = match (dw, noun_unique_gender(noun)) {
                        ("ce", Some(MorphTag::MASCULINE)) => Some("cet"),
                        ("ma", Some(MorphTag::FEMININE)) => Some("mon"),
                        ("ta", Some(MorphTag::FEMININE)) => Some("ton"),
                        ("sa", Some(MorphTag::FEMININE)) => Some("son"),
                        _ => None,
                    };
                    if let Some(fix) = euphonic_fix {
                        out.push(Finding::new(
                            det.range.clone(),
                            "fr.elision",
                            Kind::Grammar,
                            format!("Utilisez « {fix} » devant une voyelle."),
                            vec![match_case(&det.text, fix)],
                        ));
                        continue;
                    }
                }
                if dw == "leur"
                    && n_idx == i + 1
                    && noun_unique_number(noun) == Some(MorphTag::PLURAL)
                    && !(i > 0
                        && matches!(
                            tokens[i - 1].lower.as_str(),
                            "je" | "j'"
                                | "tu"
                                | "il"
                                | "elle"
                                | "on"
                                | "nous"
                                | "vous"
                                | "ils"
                                | "elles"
                                | "qui"
                                | "ne"
                                | "n'"
                        ))
                {
                    out.push(Finding::new(
                        det.range.clone(),
                        "fr.det-noun-number",
                        Kind::Grammar,
                        format!("Accordez « leurs » au pluriel avec « {} ».", noun.text),
                        vec![match_case(&det.text, "leurs")],
                    ));
                    continue;
                }

                // C3. Pre-nominal adjective gender & number agreement ("de la meilleur actrice" -> "meilleure",
                //     "une grand maison" -> "grande", "les petit enfants" -> "petits").
                if n_idx == i + 2 {
                    let adj = &tokens[i + 1];
                    let target_g = det_g.or_else(|| noun_unique_gender(noun));
                    if let Some(tg) = target_g
                        && noun.has_entry(MorphTag::NOUN | tg | det_n)
                        && !adj.has_entry(MorphTag::ADJ | tg | det_n)
                        && !matches!(adj.lower.as_str(), "bel" | "nouvel" | "vieil")
                        && let Some(lid) = adj.lemma_matching(MorphTag::ADJ)
                        && let Some(fix) =
                            doc.lexicon
                                .inflect(lid, MorphTag::ADJ | tg | det_n, MorphTag::EMPTY)
                        && !fix.eq_ignore_ascii_case(&adj.text)
                    {
                        let euphonic = if tg == MorphTag::MASCULINE
                            && det_n == MorphTag::SINGULAR
                            && starts_with_vowel_or_h(&noun.text)
                        {
                            match fix {
                                "beau" => "bel",
                                "nouveau" => "nouvel",
                                "vieux" => "vieil",
                                other => other,
                            }
                        } else {
                            fix
                        };
                        if !euphonic.eq_ignore_ascii_case(&adj.text) {
                            out.push(Finding::new(
                                adj.range.clone(),
                                "fr.adj-agreement",
                                Kind::Grammar,
                                format!("Accordez l’adjectif avec « {} ».", noun.text),
                                vec![match_case(&adj.text, euphonic)],
                            ));
                        }
                    }
                }
            }

            // D. Post-nominal adjective agreement ("Une analyse complet" -> "complète",
            //    "du tourisme estivale" -> "estival")
            for i in 0..tokens.len().saturating_sub(2) {
                let Some(np) = parse_fr_np(tokens, i) else {
                    continue;
                };
                if np.head_idx != i + 1 || (i > 0 && tokens[i - 1].lower == "et") {
                    continue;
                }
                let Some(adj) = tokens.get(np.end_idx) else {
                    continue;
                };
                // Guard fixed adverbial PPs ("à la fois formel et matériel", "pour cette raison onéreux",
                // "de cette manière", "en ce sens") where the following adjective modifies the clause subject.
                if (tokens[i].lower == "la"
                    && tokens[np.head_idx].lower == "fois"
                    && i > 0
                    && tokens[i - 1].lower == "à")
                    || (matches!(
                        tokens[np.head_idx].lower.as_str(),
                        "raison" | "manière" | "sens"
                    ) && i > 0
                        && matches!(tokens[i - 1].lower.as_str(), "pour" | "de" | "en"))
                {
                    continue;
                }
                // Guard PP complement ("la théorie des jeux moderne", "interprétation « logique » des
                // probabilités indépendante"): walk back past optional quoted/bare adjectives to find
                // an earlier head noun that `adj` could modify.
                if matches!(tokens[i].lower.as_str(), "des" | "du" | "au" | "aux") && i > 0 {
                    let mut back = i;
                    while back > 0 {
                        let cand = &tokens[back - 1];
                        if matches!(cand.text.as_str(), "»" | "«" | "\"" | "”" | "“" | ")") {
                            back -= 1;
                            continue;
                        }
                        if cand.is_word()
                            && cand.has_entry(MorphTag::ADJ)
                            && !cand.has_entry(MorphTag::NOUN)
                        {
                            back -= 1;
                            continue;
                        }
                        break;
                    }
                    if back > 0
                        && tokens[back - 1].is_word()
                        && tokens[back - 1].has_entry(MorphTag::NOUN)
                    {
                        let prev_noun = &tokens[back - 1];
                        let prev_g = noun_unique_gender(prev_noun);
                        let prev_n = noun_unique_number(prev_noun);
                        let could_modify_prev = match (prev_g, prev_n) {
                            (Some(pg), Some(pn)) => adj.has_entry(MorphTag::ADJ | pg | pn),
                            _ => true,
                        };
                        if could_modify_prev {
                            continue;
                        }
                    }
                }
                // Skip present participles (`portant`, `traitant`, `prenant` are invariable in French!)
                if !adj.is_word()
                    || !adj.has_entry(MorphTag::ADJ)
                    || adj.has_entry(MorphTag::PRES_PART)
                    || adj.has_entry(MorphTag::PAST_PART)
                    || adj.has_entry(MorphTag::VERB | MorphTag::FINITE)
                    || adj.has_entry(MorphTag::PREP)
                    || adj.has_entry(MorphTag::ADV)
                    || adj.has_entry(MorphTag::CONJ)
                    || adj.has_entry(MorphTag::DET)
                {
                    continue;
                }
                // Guard distributive singular list ("les dimensions sociale, politique et symbolique")
                if np.number == MorphTag::PLURAL
                    && tokens.get(np.end_idx + 1).is_some_and(|n| n.is_punct(","))
                {
                    continue;
                }
                // Guard "pair à pair" / "mot à mot" reduplicative expressions
                if tokens.get(np.end_idx + 1).is_some_and(|n| n.lower == "à")
                    && tokens
                        .get(np.end_idx + 2)
                        .is_some_and(|n2| n2.lower == adj.lower)
                {
                    continue;
                }
                // Guard epicene/ambiguous noun heads (`somme`) when determiner wasn't gendered (`des sommes infinies`)
                if det_gender_number(&tokens[i].lower).is_some_and(|(g, _)| g.is_none())
                    && noun_unique_gender(&tokens[np.head_idx]).is_none()
                {
                    continue;
                }
                // Guard when the word is actually a second noun modifier rather than an adjective,
                // unless followed by a verb/punctuation/preposition (like "Une analyse complet figure").
                if adj.has_entry(MorphTag::NOUN)
                    && !tokens.get(np.end_idx + 1).is_some_and(|n| {
                        n.is_word()
                            && (n.has_entry(MorphTag::VERB | MorphTag::FINITE)
                                || n.has_entry(MorphTag::PREP))
                            || matches!(n.text.as_str(), "." | "," | ";" | "!" | "?")
                    })
                {
                    continue;
                }
                // Check if `adj` already agrees with `(np_gender, np.number)`
                let Some(np_gender) = np.gender else {
                    continue;
                };
                if adj.has_entry(MorphTag::ADJ | np_gender | np.number) {
                    continue;
                }
                if let Some(lid) = adj.lemma_matching(MorphTag::ADJ)
                    && let Some(fix) = doc.lexicon.inflect(
                        lid,
                        MorphTag::ADJ | np_gender | np.number,
                        MorphTag::EMPTY,
                    )
                    && !fix.eq_ignore_ascii_case(&adj.text)
                {
                    out.push(Finding::new(
                        adj.range.clone(),
                        "fr.adj-agreement",
                        Kind::Grammar,
                        format!("Accordez l’adjectif avec « {} ».", tokens[np.head_idx].text),
                        vec![match_case(&adj.text, fix)],
                    ));
                }
            }

            // E. Predicative adjective agreement after copula ("Cette méthode est très précis",
            //    "Les conclusions sont important", "Ces valeurs paraissent fiable", "Nous sommes content")
            for i in 1..tokens.len().saturating_sub(1) {
                let cop = &tokens[i];
                if !cop.is_word()
                    || !matches!(
                        cop.lower.as_str(),
                        "est"
                            | "sont"
                            | "sommes"
                            | "êtes"
                            | "était"
                            | "étaient"
                            | "reste"
                            | "restent"
                            | "paraît"
                            | "paraissent"
                            | "semble"
                            | "semblent"
                            | "devient"
                            | "deviennent"
                    )
                {
                    continue;
                }
                // Guard "C'est ..." impersonal construction (always masculine singular!)
                if tokens[i - 1].lower == "c'" {
                    continue;
                }
                // Skip optional degree adverb ("très", "assez", "plus", "moins", "trop", "bien", "encore", "toujours", "désormais")
                let mut a_idx = i + 1;
                while a_idx < tokens.len()
                    && a_idx <= i + 2
                    && matches!(
                        tokens[a_idx].lower.as_str(),
                        "très"
                            | "assez"
                            | "plus"
                            | "moins"
                            | "trop"
                            | "peu"
                            | "bien"
                            | "encore"
                            | "toujours"
                            | "désormais"
                            | "particulièrement"
                            | "extrêmement"
                            | "relativement"
                            | "nettement"
                            | "sensiblement"
                            | "pas"
                    )
                {
                    a_idx += 1;
                }
                let Some(adj) = tokens.get(a_idx) else {
                    continue;
                };
                if !adj.is_word()
                    || !adj.has_entry(MorphTag::ADJ)
                    || adj.has_entry(MorphTag::PAST_PART)
                    || adj.has_entry(MorphTag::ADV)
                    || adj.has_entry(MorphTag::PREP)
                    || adj.has_entry(MorphTag::DET)
                {
                    continue;
                }
                let Some((subj_g, subj_n)) = extract_clause_subject_gn(tokens, i) else {
                    continue;
                };
                // Guard when the subject head is epicene (e.g., "la somme des gains ... est égale")
                // or speaker-gendered (`je`/`tu`/`nous`/`vous` -> check number only!).
                let agrees = if let Some(g) = subj_g {
                    adj.has_entry(MorphTag::ADJ | g | subj_n)
                } else {
                    adj.has_entry(MorphTag::ADJ | subj_n)
                };
                if agrees {
                    continue;
                }
                // Guard if subject NP had an epicene/ambiguous noun with a PP ("X des Y est <adj>").
                if subj_g == Some(MorphTag::MASCULINE)
                    && tokens[..i]
                        .iter()
                        .any(|t| matches!(t.lower.as_str(), "de" | "des" | "du" | "d'"))
                {
                    continue;
                }
                let target_g = subj_g.unwrap_or(MorphTag::MASCULINE);
                if let Some(lid) = adj.lemma_matching(MorphTag::ADJ)
                    && let Some(fix) =
                        doc.lexicon
                            .inflect(lid, MorphTag::ADJ | target_g | subj_n, MorphTag::EMPTY)
                    && !fix.eq_ignore_ascii_case(&adj.text)
                {
                    out.push(Finding::new(
                        adj.range.clone(),
                        "fr.pred-adj",
                        Kind::Grammar,
                        "Accordez l’adjectif attribut avec le sujet.",
                        vec![match_case(&adj.text, fix)],
                    ));
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// 2. French mood, infinitive vs past participle, and auxiliary agreement
// ---------------------------------------------------------------------------

struct VerbMoodParticipleLinter;

impl Linter for VerbMoodParticipleLinter {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        for_each_sentence(doc, |_, tokens| {
            // A. Subjunctive after `il faut que`, `bien que`, `pour que`, `afin que`, `avant que`, `sans que`
            for i in 0..tokens.len().saturating_sub(2) {
                let trigger = (tokens[i].lower == "faut"
                    && tokens
                        .get(i + 1)
                        .is_some_and(|t| matches!(t.lower.as_str(), "que" | "qu'")))
                    || (matches!(
                        tokens[i].lower.as_str(),
                        "bien" | "pour" | "afin" | "avant" | "sans"
                    ) && tokens
                        .get(i + 1)
                        .is_some_and(|t| matches!(t.lower.as_str(), "que" | "qu'")));
                if !trigger || (i > 0 && tokens[i - 1].lower == "ou" && tokens[i].lower == "bien") {
                    continue;
                }
                let subj_start = i + 2;
                let Some(subj_tok) = tokens.get(subj_start) else {
                    continue;
                };
                let (person, number, v_idx) = match subj_tok.lower.as_str() {
                    "je" | "j'" => (MorphTag::FIRST, MorphTag::SINGULAR, subj_start + 1),
                    "tu" => (MorphTag::SECOND, MorphTag::SINGULAR, subj_start + 1),
                    "il" | "elle" | "on" => (MorphTag::THIRD, MorphTag::SINGULAR, subj_start + 1),
                    "nous" => (MorphTag::FIRST, MorphTag::PLURAL, subj_start + 1),
                    "vous" => (MorphTag::SECOND, MorphTag::PLURAL, subj_start + 1),
                    "ils" | "elles" => (MorphTag::THIRD, MorphTag::PLURAL, subj_start + 1),
                    _ => {
                        let Some(np) = parse_fr_np(tokens, subj_start) else {
                            continue;
                        };
                        (
                            MorphTag::THIRD,
                            np.number,
                            skip_fr_np_modifiers(tokens, np.end_idx),
                        )
                    }
                };
                let Some(verb) = tokens.get(v_idx) else {
                    continue;
                };
                if !verb.is_word() || !verb.has_entry(MorphTag::VERB | MorphTag::FINITE) {
                    continue;
                }
                if verb.has_entry(MorphTag::VERB | MorphTag::SUBJUNCTIVE | person | number) {
                    continue;
                }
                if let Some(fix) = synthesize_fr_verb(
                    doc.lexicon,
                    verb,
                    person,
                    number,
                    Some(MorphTag::SUBJUNCTIVE),
                ) {
                    out.push(Finding::new(
                        verb.range.clone(),
                        "fr.subjunctive",
                        Kind::Grammar,
                        "Cette locution conjonctive demande le subjonctif.",
                        vec![match_case(&verb.text, &fix)],
                    ));
                }
            }

            // B. Infinitive required after modal / aller / `il faut` ("allons étudié", "peut confirmé", "doit vérifié")
            for i in 0..tokens.len().saturating_sub(1) {
                let prev = &tokens[i];
                if !prev.is_word() {
                    continue;
                }
                let takes_inf = matches!(
                    prev.lower.as_str(),
                    "vais"
                        | "vas"
                        | "va"
                        | "allons"
                        | "allez"
                        | "vont"
                        | "allais"
                        | "allait"
                        | "peux"
                        | "peut"
                        | "pouvons"
                        | "pouvez"
                        | "peuvent"
                        | "pouvait"
                        | "pourrait"
                        | "dois"
                        | "doit"
                        | "devons"
                        | "devez"
                        | "doivent"
                        | "devait"
                        | "devrait"
                        | "veux"
                        | "veut"
                        | "voulons"
                        | "voulez"
                        | "veulent"
                        | "faut"
                        | "savons"
                        | "savez"
                        | "savent"
                        | "sait"
                );
                if !takes_inf {
                    continue;
                }
                let next = &tokens[i + 1];
                if !next.is_word() {
                    continue;
                }
                if next.has_entry(MorphTag::VERB | MorphTag::PAST_PART)
                    && !next.has_entry(MorphTag::VERB | MorphTag::INFINITIVE)
                    && !next.has_entry(MorphTag::NOUN)
                    && !next.has_entry(MorphTag::PRON)
                    && !is_fr_clitic(&next.lower)
                    && let Some(lid) = next.lemma_matching(MorphTag::VERB | MorphTag::PAST_PART)
                    && let Some(inf) = doc.lexicon.inflect(
                        lid,
                        MorphTag::VERB | MorphTag::INFINITIVE,
                        MorphTag::EMPTY,
                    )
                    && !inf.eq_ignore_ascii_case(&next.text)
                {
                    out.push(Finding::new(
                        next.range.clone(),
                        "fr.infinitive",
                        Kind::Grammar,
                        "Utilisez l’infinitif après ce verbe.",
                        vec![match_case(&next.text, inf)],
                    ));
                }
            }

            // C. Past participle vs infinitive & agreement after `avoir` / `être`
            for i in 0..tokens.len().saturating_sub(1) {
                let aux = &tokens[i];
                if !aux.is_word() {
                    continue;
                }
                let is_avoir = matches!(
                    aux.lower.as_str(),
                    "ai" | "as"
                        | "a"
                        | "avons"
                        | "avez"
                        | "ont"
                        | "avais"
                        | "avait"
                        | "avions"
                        | "aviez"
                        | "avaient"
                );
                let is_etre = matches!(
                    aux.lower.as_str(),
                    "suis"
                        | "es"
                        | "est"
                        | "sommes"
                        | "êtes"
                        | "sont"
                        | "étais"
                        | "était"
                        | "étions"
                        | "étiez"
                        | "étaient"
                        | "été"
                        | "étant"
                );
                if !is_avoir && !is_etre {
                    continue;
                }
                let next = &tokens[i + 1];
                if !next.is_word() {
                    continue;
                }

                // Sentence-initial A in a prepositional phrase is missing
                // its accent, not an auxiliary introducing a participle.
                if i == 0
                    && aux.text == "A"
                    && (matches!(
                        next.lower.as_str(),
                        "partir" | "travers" | "cause" | "propos" | "moins" | "titre" | "chaque"
                    ) || (next.lower == "la"
                        && tokens.get(2).is_some_and(|t| {
                            matches!(
                                t.lower.as_str(),
                                "suite" | "fin" | "demande" | "fois" | "différence" | "place"
                            )
                        })))
                {
                    out.push(Finding::new(
                        aux.range.clone(),
                        "fr.initial-a",
                        Kind::Spelling,
                        "Accentuez la préposition « À ».",
                        vec!["À".into()],
                    ));
                    continue;
                }
                // The negation intervenes between the auxiliary and its participle.
                let next = if is_avoir
                    && matches!(next.lower.as_str(), "pas" | "jamais")
                    && let Some(verb) = tokens.get(i + 2)
                    && verb.has_entry(MorphTag::VERB | MorphTag::INFINITIVE)
                {
                    verb
                } else {
                    next
                };
                // A finite form with the same pronunciation as the
                // participle ("a crée", "a choisit", "est crée", "étant crée") requires the participle.
                if (is_avoir || is_etre || aux.lower == "étant")
                    && next.lower == "crée"
                    && i > 0
                    && !matches!(tokens[i - 1].lower.as_str(), "l'" | "les" | "la" | "le")
                    && !tokens[..i]
                        .iter()
                        .any(|t| matches!(t.lower.as_str(), "que" | "qu'"))
                {
                    let fix = if is_etre || aux.lower == "étant" {
                        let (og, nn) = extract_clause_subject_gn(tokens, i)
                            .unwrap_or((Some(MorphTag::MASCULINE), MorphTag::SINGULAR));
                        match (og.unwrap_or(MorphTag::MASCULINE), nn) {
                            (MorphTag::FEMININE, MorphTag::SINGULAR) => "créée",
                            (MorphTag::FEMININE, MorphTag::PLURAL) => "créées",
                            (_, MorphTag::PLURAL) => "créés",
                            _ => "créé",
                        }
                    } else {
                        "créé"
                    };
                    out.push(Finding::new(
                        next.range.clone(),
                        "fr.participle",
                        Kind::Grammar,
                        "Utilisez le participe passé après l’auxiliaire.",
                        vec![fix.into()],
                    ));
                    continue;
                }
                // Classic French confusion: 3sg present/passé simple in `-it`/`-ut` after `avoir`
                // instead of the homophonous past participle ("a choisit" -> "choisi",
                // "a finit" -> "fini", "a réussit" -> "réussi", "a permit" -> "permis", "a comprit" -> "compris").
                if is_avoir
                    && !next.is_capitalized
                    && !next.has_entry(MorphTag::PAST_PART)
                    && !next.has_entry(MorphTag::NOUN)
                    && !next.has_entry(MorphTag::ADJ)
                    // Guard relative clauses ending in `avoir` before a main-clause verb
                    // ("Tout ce qu'il a finit par disparaître", "L'expérience qu'il a fournit une base").
                    && !tokens[..i]
                        .iter()
                        .rev()
                        .take(4)
                        .any(|t| matches!(t.lower.as_str(), "que" | "qu'"))
                {
                    let pp_fix = match next.lower.as_str() {
                        "choisit" => Some("choisi"),
                        "finit" => Some("fini"),
                        "réussit" => Some("réussi"),
                        "établit" => Some("établi"),
                        "définit" => Some("défini"),
                        "fournit" => Some("fourni"),
                        "suivit" => Some("suivi"),
                        "agit" => Some("agi"),
                        "réfléchit" => Some("réfléchi"),
                        "subit" => Some("subi"),
                        "remplit" => Some("rempli"),
                        "accomplit" => Some("accompli"),
                        "garantit" => Some("garanti"),
                        "permit" => Some("permis"),
                        "comprit" => Some("compris"),
                        "apprit" => Some("appris"),
                        "prit" => Some("pris"),
                        "mit" => Some("mis"),
                        "transmit" => Some("transmis"),
                        "admit" => Some("admis"),
                        "soumit" => Some("soumis"),
                        "promit" => Some("promis"),
                        "reçut" => Some("reçu"),
                        "conçut" => Some("conçu"),
                        "aperçut" => Some("aperçu"),
                        "vécut" => Some("vécu"),
                        "voulut" => Some("voulu"),
                        "put" => Some("pu"),
                        "sut" => Some("su"),
                        _ => None,
                    };
                    if let Some(fix) = pp_fix {
                        out.push(Finding::new(
                            next.range.clone(),
                            "fr.participle",
                            Kind::Grammar,
                            "Utilisez le participe passé après l’auxiliaire « avoir ».",
                            vec![match_case(&next.text, fix)],
                        ));
                        continue;
                    }
                }
                // C1. Infinitive mistakenly used right after avoir/être ("a préparer", "ont analyser", "suis aller")
                //     Guard impersonal `c'est + infinitive` ("c'est dire", "c'est sous-entendre que...").
                if next.has_entry(MorphTag::VERB | MorphTag::INFINITIVE)
                    && !next.has_entry(MorphTag::VERB | MorphTag::PAST_PART)
                    && !next.has_entry(MorphTag::ADJ)
                    && !next.has_entry(MorphTag::PREP)
                    && !next.has_entry(MorphTag::DET)
                    && !(aux.lower == "est" && i > 0 && tokens[i - 1].lower == "c'")
                {
                    if let Some(lid) = next.lemma_matching(MorphTag::VERB | MorphTag::INFINITIVE) {
                        let (g, n) = if is_etre {
                            let (og, nn) = extract_clause_subject_gn(tokens, i)
                                .unwrap_or((Some(MorphTag::MASCULINE), MorphTag::SINGULAR));
                            (og.unwrap_or(MorphTag::MASCULINE), nn)
                        } else {
                            (MorphTag::MASCULINE, MorphTag::SINGULAR)
                        };
                        if let Some(ppa) = doc.lexicon.inflect(
                            lid,
                            MorphTag::VERB | MorphTag::PAST_PART | g | n,
                            MorphTag::EMPTY,
                        ) && !ppa.eq_ignore_ascii_case(&next.text)
                        {
                            out.push(Finding::new(
                                next.range.clone(),
                                "fr.participle",
                                Kind::Grammar,
                                "Utilisez le participe passé après l’auxiliaire.",
                                vec![match_case(&next.text, ppa)],
                            ));
                        }
                    }
                    continue;
                }

                // C2. `être` (or `a été` / `ont été` / `étant`) + optional adverb(s) + past participle agreement
                let (etre_pp_idx, etre_pp) = if is_etre {
                    let mut p_idx = i + 1;
                    let mut skipped = 0;
                    while skipped < 3 && p_idx < tokens.len() {
                        let t = &tokens[p_idx];
                        if t.is_word()
                            && matches!(
                                t.lower.as_str(),
                                "tout"
                                    | "d'"
                                    | "abord"
                                    | "déjà"
                                    | "enfin"
                                    | "alors"
                                    | "toujours"
                                    | "encore"
                                    | "aussi"
                                    | "également"
                                    | "souvent"
                                    | "très"
                                    | "bien"
                                    | "plus"
                                    | "moins"
                                    | "pas"
                                    | "jamais"
                                    | "ensuite"
                                    | "maintenant"
                                    | "parfois"
                                    | "généralement"
                                    | "particulièrement"
                                    | "fortement"
                                    | "largement"
                                    | "entièrement"
                                    | "complètement"
                                    | "totalement"
                                    | "rapidement"
                                    | "directement"
                                    | "notamment"
                            )
                        {
                            p_idx += 1;
                            skipped += 1;
                        } else {
                            break;
                        }
                    }
                    if let Some(pp) = tokens.get(p_idx)
                        && pp.is_word()
                    {
                        (p_idx, pp)
                    } else {
                        (i + 1, next)
                    }
                } else {
                    (i + 1, next)
                };
                if is_etre && etre_pp.has_entry(MorphTag::VERB | MorphTag::PAST_PART) {
                    // Skip `être` + `été` itself ("a été appliquée" handles `été` + `appliquée`)
                    if etre_pp.lower == "été" {
                        continue;
                    }
                    // Guard `c'est` / `il est` impersonal ("c'est fait", "il est recommandé")
                    // and reflexive + post-verbal COD ("Elle s'est posé la question", "Ils se sont lavé les mains").
                    if i > 0 && tokens[i - 1].lower == "c'" {
                        continue;
                    }
                    if i > 0
                        && matches!(
                            tokens[i - 1].lower.as_str(),
                            "s'" | "se" | "m'" | "me" | "t'" | "te" | "nous" | "vous"
                        )
                        && tokens
                            .get(etre_pp_idx + 1)
                            .is_some_and(|n| det_gender_number(&n.lower).is_some())
                    {
                        continue;
                    }
                    let cop_pos = if aux.lower == "été" && i > 0 {
                        i - 1
                    } else {
                        i
                    };
                    // Prefer the pre-verbal clause subject ("Ce livre est devenu une référence",
                    // "Il est arrivé la semaine dernière"). Only fall back to a post-verbal inverted
                    // subject NP after relative/inversion cues ("par lesquels sont produites les richesses").
                    let has_inversion_cue = cop_pos > 0
                        && tokens[..cop_pos].iter().rev().take(3).any(|t| {
                            matches!(
                                t.lower.as_str(),
                                "où" | "dont"
                                    | "lequel"
                                    | "laquelle"
                                    | "lesquels"
                                    | "lesquelles"
                                    | "auquel"
                                    | "auxquels"
                                    | "auxquelles"
                                    | "duquel"
                                    | "desquels"
                                    | "desquelles"
                            )
                        });
                    let post_np = has_inversion_cue
                        .then(|| {
                            tokens
                                .get(etre_pp_idx + 1)
                                .and_then(|_| parse_fr_np(tokens, etre_pp_idx + 1))
                                .filter(|np| {
                                    !matches!(
                                        tokens[etre_pp_idx + 1].lower.as_str(),
                                        "au" | "aux" | "du"
                                    ) && ((matches!(aux.lower.as_str(), "sont" | "étaient")
                                        && np.number == MorphTag::PLURAL)
                                        || (matches!(aux.lower.as_str(), "est" | "était")
                                            && np.number == MorphTag::SINGULAR))
                                })
                        })
                        .flatten();
                    let Some((subj_g, subj_n)) = extract_clause_subject_gn(tokens, cop_pos)
                        .or_else(|| post_np.map(|np| (np.gender, np.number)))
                    else {
                        continue;
                    };
                    let agrees = if let Some(g) = subj_g {
                        etre_pp.has_entry(MorphTag::VERB | MorphTag::PAST_PART | g | subj_n)
                    } else {
                        etre_pp.has_entry(MorphTag::VERB | MorphTag::PAST_PART | subj_n)
                    };
                    if agrees {
                        continue;
                    }
                    let target_g = subj_g.unwrap_or(MorphTag::MASCULINE);
                    if let Some(lid) = etre_pp.lemma_matching(MorphTag::VERB | MorphTag::PAST_PART)
                        && let Some(fix) = doc.lexicon.inflect(
                            lid,
                            MorphTag::VERB | MorphTag::PAST_PART | target_g | subj_n,
                            MorphTag::EMPTY,
                        )
                        && !fix.eq_ignore_ascii_case(&etre_pp.text)
                    {
                        out.push(Finding::new(
                            etre_pp.range.clone(),
                            "fr.participle-etre",
                            Kind::Grammar,
                            "Accordez le participe passé employé avec « être » avec le sujet.",
                            vec![match_case(&etre_pp.text, fix)],
                        ));
                    }
                    continue;
                }

                // C3. `avoir` + past participle agreement
                //     Note: in Grammalecte, wrong feminine/plural forms of intransitive verbs
                //     ("ont évoluées") are indexed as ADJ (`J f p`) with lemma `évolué` (`V ppa`).
                let intrans_adj_pp_fix = if is_avoir
                    && !next.has_entry(MorphTag::VERB | MorphTag::PAST_PART)
                    && next.has_entry(MorphTag::ADJ)
                    && !next.has_entry(MorphTag::NOUN)
                    && !next.is_capitalized
                    && !next.has_entry(MorphTag::ADJ | MorphTag::MASCULINE | MorphTag::SINGULAR)
                    && let Some(lid) = next.lemma_matching(MorphTag::ADJ)
                {
                    let lemma = doc.lexicon.lemma_str(lid);
                    (lemma != next.lower
                        && doc
                            .lexicon
                            .lookup(lemma)
                            .iter()
                            .any(|e| e.morph.contains(MorphTag::VERB | MorphTag::PAST_PART)))
                    .then_some(lemma)
                } else {
                    None
                };
                if is_avoir
                    && (next.has_entry(MorphTag::VERB | MorphTag::PAST_PART)
                        || intrans_adj_pp_fix.is_some())
                    && next.lower != "été"
                {
                    // Check if preceded by relative `que`/`qu'` COD:
                    // "<NP (g, n)> que/qu' <subj> <avoir> <ppa>"
                    let mut que_idx = None;
                    for back in (1..=i).rev() {
                        let bt = &tokens[back - 1];
                        if matches!(bt.lower.as_str(), "que" | "qu'") {
                            que_idx = Some(back - 1);
                            break;
                        }
                        if matches!(bt.text.as_str(), "," | ";" | "." | "!" | "?") {
                            break;
                        }
                    }

                    if let Some(qi) = que_idx {
                        // Find antecedent NP ending right at `qi`. Skip cleft/prepositional
                        // phrases ("c'est dans cette optique que j'ai entrepris..."), and also
                        // skip `NP1 de/des/du/d' NP2 que ...` ("l'outil des organisations que nous
                        // avons développé") where the antecedent of `que` can be `NP1`, not `NP2`.
                        let mut ant_gn = None;
                        for start in qi.saturating_sub(4)..qi {
                            if let Some(np) = parse_fr_np(tokens, start)
                                && np.end_idx == qi
                            {
                                let preceded_by_prep = start > 0
                                    && (tokens[start - 1].has_entry(MorphTag::PREP)
                                        || matches!(
                                            tokens[start - 1].lower.as_str(),
                                            "dans"
                                                | "pour"
                                                | "par"
                                                | "avec"
                                                | "sans"
                                                | "sur"
                                                | "sous"
                                                | "de"
                                                | "d'"
                                                | "à"
                                                | "en"
                                                | "vers"
                                                | "chez"
                                                | "contre"
                                                | "malgré"
                                                | "pendant"
                                                | "selon"
                                        ))
                                    || matches!(tokens[start].lower.as_str(), "au" | "aux" | "du")
                                    || (tokens[start].lower == "des"
                                        && start > 0
                                        && tokens[start - 1].is_word()
                                        && (tokens[start - 1].has_entry(MorphTag::NOUN)
                                            || tokens[start - 1].has_entry(MorphTag::ADJ)));
                                // Guard temporal/adverbial conjunctions ("une fois qu'il a commencé",
                                // "au moment qu'il a...", "la façon qu'il a...").
                                let is_adverbial_head = matches!(
                                    tokens[np.head_idx].lower.as_str(),
                                    "fois"
                                        | "moment"
                                        | "instant"
                                        | "jour"
                                        | "temps"
                                        | "heure"
                                        | "année"
                                        | "semaine"
                                        | "mois"
                                        | "façon"
                                        | "manière"
                                        | "sorte"
                                        | "mesure"
                                        | "point"
                                        | "cas"
                                        | "raison"
                                );
                                if !preceded_by_prep
                                    && !is_adverbial_head
                                    && let Some(np_gender) = np.gender
                                {
                                    ant_gn = Some((np_gender, np.number));
                                }
                                break;
                            }
                        }
                        // Guard complementizer/temporal `que` when a post-verbal COD follows
                        // ("L'hypothèse que les auteurs ont utilisé cette approche",
                        //  "La dernière fois que j'ai vu ce film").
                        let has_post_cod = tokens
                            .get(i + 2)
                            .is_some_and(|n2| det_gender_number(&n2.lower).is_some());
                        if !has_post_cod
                            && let Some((cod_g, cod_n)) = ant_gn
                            && !next.has_entry(MorphTag::VERB | MorphTag::PAST_PART | cod_g | cod_n)
                            && let Some(lid) =
                                next.lemma_matching(MorphTag::VERB | MorphTag::PAST_PART)
                            && let Some(fix) = doc.lexicon.inflect(
                                lid,
                                MorphTag::VERB | MorphTag::PAST_PART | cod_g | cod_n,
                                MorphTag::EMPTY,
                            )
                            && !fix.eq_ignore_ascii_case(&next.text)
                        {
                            out.push(Finding::new(
                                next.range.clone(),
                                "fr.participle-avoir-cod",
                                Kind::Grammar,
                                "Accordez le participe passé avec le COD placé avant « avoir ».",
                                vec![match_case(&next.text, fix)],
                            ));
                        }
                    } else {
                        // Clitic COD (`l'`, `la`, `les`, `le`, `m'`, `t'`, `nous`, `vous`, `en`)
                        // sits immediately before `avoir` (or separated by `n'`/`ne`), NEVER at the
                        // start of the subject NP ("Les méthodes ont évoluées").
                        let has_clitic_right_before = (i > 0
                            && matches!(
                                tokens[i - 1].lower.as_str(),
                                "l'" | "la"
                                    | "les"
                                    | "le"
                                    | "me"
                                    | "m'"
                                    | "te"
                                    | "t'"
                                    | "nous"
                                    | "vous"
                                    | "se"
                                    | "s'"
                                    | "en"
                            ))
                            || (i >= 2
                                && matches!(tokens[i - 1].lower.as_str(), "n'" | "ne" | "y")
                                && matches!(
                                    tokens[i - 2].lower.as_str(),
                                    "l'" | "la"
                                        | "les"
                                        | "le"
                                        | "me"
                                        | "m'"
                                        | "te"
                                        | "t'"
                                        | "nous"
                                        | "vous"
                                        | "se"
                                        | "s'"
                                        | "en"
                                ));
                        let has_relative_or_wh_cod = tokens[..i]
                            .iter()
                            .rev()
                            .take_while(|t| !matches!(t.text.as_str(), "." | "!" | "?" | ";"))
                            .any(|t| {
                                matches!(
                                    t.lower.as_str(),
                                    "que"
                                        | "qu'"
                                        | "combien"
                                        | "quel"
                                        | "quelle"
                                        | "quels"
                                        | "quelles"
                                        | "lequel"
                                        | "laquelle"
                                        | "lesquels"
                                        | "lesquelles"
                                )
                            });
                        let has_preceding_cod = has_clitic_right_before || has_relative_or_wh_cod;
                        let followed_by_cod = tokens
                            .get(i + 2)
                            .is_some_and(|n2| det_gender_number(&n2.lower).is_some());
                        let followed_by_prep_or_end = tokens.get(i + 2).is_none_or(|n2| {
                            !n2.is_word()
                                || matches!(
                                    n2.lower.as_str(),
                                    "dans"
                                        | "en"
                                        | "à"
                                        | "de"
                                        | "pour"
                                        | "par"
                                        | "sur"
                                        | "avec"
                                        | "sans"
                                        | "depuis"
                                        | "pendant"
                                        | "entre"
                                        | "vers"
                                        | "chez"
                                        | "contre"
                                )
                        });
                        if ((!has_clitic_right_before && followed_by_cod)
                            || (!has_preceding_cod
                                && followed_by_prep_or_end
                                && !next.has_entry(MorphTag::NOUN)))
                            && !next.has_entry(
                                MorphTag::VERB
                                    | MorphTag::PAST_PART
                                    | MorphTag::MASCULINE
                                    | MorphTag::SINGULAR,
                            )
                            && let Some(fix) = intrans_adj_pp_fix.or_else(|| {
                                let lid =
                                    next.lemma_matching(MorphTag::VERB | MorphTag::PAST_PART)?;
                                doc.lexicon.inflect(
                                    lid,
                                    MorphTag::VERB
                                        | MorphTag::PAST_PART
                                        | MorphTag::MASCULINE
                                        | MorphTag::SINGULAR,
                                    MorphTag::EMPTY,
                                )
                            })
                            && !fix.eq_ignore_ascii_case(&next.text)
                        {
                            out.push(Finding::new(
                                next.range.clone(),
                                "fr.participle-avoir-invariable",
                                Kind::Grammar,
                                "Le participe passé avec « avoir » ne s’accorde pas avec le sujet.",
                                vec![match_case(&next.text, fix)],
                            ));
                        }
                    }
                }
            }
            // D. Sentence-initial participial apposition agreement
            //    ("Condamné à une peine de prison, ils vont..." -> "Condamnés").
            if let Some(first) = tokens.first()
                && first.is_word()
                && first.has_entry(MorphTag::VERB | MorphTag::PAST_PART)
                && !(first.has_entry(MorphTag::NOUN)
                    && tokens
                        .get(1)
                        .is_some_and(|t| matches!(t.lower.as_str(), "de" | "d'")))
                && !first.has_entry(MorphTag::PREP)
                && !first.has_entry(MorphTag::ADV)
                && tokens.get(1).is_some_and(|t| {
                    t.is_punct(",")
                        || t.has_entry(MorphTag::PREP)
                        || matches!(
                            t.lower.as_str(),
                            "à" | "de"
                                | "d'"
                                | "par"
                                | "en"
                                | "pour"
                                | "dans"
                                | "sur"
                                | "avec"
                                | "sans"
                                | "comme"
                        )
                })
                && !matches!(
                    first.lower.as_str(),
                    "vu" | "attendu"
                        | "passé"
                        | "compris"
                        | "excepté"
                        | "hormis"
                        | "supposé"
                        | "étant"
                        | "ci-joint"
                        | "ci-inclus"
                )
                && let Some(comma_idx) = tokens.iter().position(|t| t.is_punct(","))
                && (1..=14).contains(&comma_idx)
                && !tokens[1..comma_idx].iter().any(|t| {
                    t.has_entry(MorphTag::VERB | MorphTag::FINITE)
                        && !t.has_entry(MorphTag::NOUN)
                        && !t.has_entry(MorphTag::ADJ)
                })
                && let Some(subj_tok) = tokens.get(comma_idx + 1)
                && subj_tok.is_word()
            {
                let post_gn = match subj_tok.lower.as_str() {
                    "il" => Some((Some(MorphTag::MASCULINE), MorphTag::SINGULAR)),
                    "elle" => Some((Some(MorphTag::FEMININE), MorphTag::SINGULAR)),
                    "ils" => Some((Some(MorphTag::MASCULINE), MorphTag::PLURAL)),
                    "elles" => Some((Some(MorphTag::FEMININE), MorphTag::PLURAL)),
                    _ => parse_fr_np(tokens, comma_idx + 1)
                        .filter(|np| {
                            !matches!(subj_tok.lower.as_str(), "au" | "aux" | "du")
                                // Guard coordinated subjects ("la France et le Japon") and list commas
                                // ("Utilisée dans les écoles, les universités et les laboratoires, cette méthode").
                                && !tokens.get(np.end_idx).is_some_and(|n| {
                                    matches!(n.lower.as_str(), "et" | "ou") || n.is_punct(",")
                                })
                        })
                        .map(|np| (np.gender, np.number)),
                };
                if let Some((Some(g), n)) = post_gn
                    && !first.has_entry(MorphTag::VERB | MorphTag::PAST_PART | g | n)
                    && let Some(lid) = first.lemma_matching(MorphTag::VERB | MorphTag::PAST_PART)
                    && let Some(fix) = doc.lexicon.inflect(
                        lid,
                        MorphTag::VERB | MorphTag::PAST_PART | g | n,
                        MorphTag::EMPTY,
                    )
                    && !fix.eq_ignore_ascii_case(&first.text)
                {
                    out.push(Finding::new(
                        first.range.clone(),
                        "fr.participle-apposition",
                        Kind::Grammar,
                        "Accordez le participe passé apposé avec le sujet de la proposition.",
                        vec![match_case(&first.text, fix)],
                    ));
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// 3. French grammatical homophones & prepositional government
// ---------------------------------------------------------------------------

struct HomophonePrepositionLinter;

impl Linter for HomophonePrepositionLinter {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        for_each_sentence(doc, |_, tokens| {
            for i in 0..tokens.len() {
                let tok = &tokens[i];
                if !tok.is_word() {
                    continue;
                }
                let w = tok.lower.as_str();

                // 1. `a` vs `à`
                if w == "a" && i > 0 && i + 1 < tokens.len() {
                    let prev = &tokens[i - 1];
                    let next = &tokens[i + 1];
                    // Guard nominalized adjectives or post-nominal adjectives ending a subject NP
                    // ("Le végétal a une place", "Le texte constitutionnel français a plusieurs...",
                    // "provoqué par les activités humaines a des conséquences").
                    let prev_ends_subject_np = (i >= 2
                        && prev.has_entry(MorphTag::NOUN)
                        && det_gender_number(&tokens[i - 2].lower).is_some())
                        || (prev.has_entry(MorphTag::ADJ)
                            && i >= 2
                            && !matches!(
                                tokens[i - 2].lower.as_str(),
                                "est"
                                    | "sont"
                                    | "était"
                                    | "étaient"
                                    | "reste"
                                    | "restent"
                                    | "semble"
                                    | "semblent"
                                    | "paraît"
                                    | "paraissent"
                                    | "devient"
                                    | "deviennent"
                                    | "demeure"
                                    | "demeurent"
                                    | "être"
                            )
                            && (tokens[i - 2].has_entry(MorphTag::NOUN)
                                || tokens[i - 2].has_entry(MorphTag::ADJ)));
                    let prev_is_verb_or_adj = prev.is_word()
                        && !prev_ends_subject_np
                        && !matches!(
                            prev.lower.as_str(),
                            "il" | "elle" | "on" | "qui" | "y" | "l'" | "n'" | "qu'" | "en"
                        )
                        && (prev.has_entry(MorphTag::VERB | MorphTag::FINITE)
                            || prev.has_entry(MorphTag::ADJ)
                            || prev.has_entry(MorphTag::PAST_PART));
                    let next_is_prep_target = next.is_word()
                        && (det_gender_number(&next.lower).is_some()
                            || next.is_capitalized
                            || next.has_entry(MorphTag::VERB | MorphTag::INFINITIVE))
                        && !next.has_entry(MorphTag::VERB | MorphTag::PAST_PART);
                    if prev_is_verb_or_adj && next_is_prep_target {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "fr.homophone-a",
                            Kind::Grammar,
                            "Utilisez la préposition « à » avec un accent grave.",
                            vec![match_case(&tok.text, "à")],
                        ));
                    }
                }

                // 2. `ou` vs `où`
                if w == "ou" && i > 0 {
                    let prev = tokens[i - 1].lower.as_str();
                    if matches!(
                        prev,
                        "ignorons"
                            | "ignore"
                            | "ignorent"
                            | "savons"
                            | "sait"
                            | "sais"
                            | "savez"
                            | "savent"
                            | "savoir"
                            | "demande"
                            | "demandons"
                            | "lieu"
                            | "endroit"
                            | "moment"
                            | "jour"
                            | "cas"
                            | "là"
                            | "d'"
                    ) {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "fr.homophone-ou",
                            Kind::Grammar,
                            "Utilisez « où » (avec accent grave) pour indiquer un lieu ou un moment.",
                            vec![match_case(&tok.text, "où")],
                        ));
                    }
                }

                // 3. `on` vs `ont` after a plural NP ("Les élèves on rendu", "Les auteurs on publié")
                if w == "on" && i >= 2 && i + 1 < tokens.len() {
                    let has_plural_np = (i.saturating_sub(4)..i).any(|start| {
                        parse_fr_np(tokens, start)
                            .is_some_and(|np| np.end_idx == i && np.number == MorphTag::PLURAL)
                    });
                    let next = &tokens[i + 1];
                    let next_fits_avoir = next.is_word()
                        && (next.has_entry(MorphTag::VERB | MorphTag::PAST_PART)
                            || det_gender_number(&next.lower).is_some()
                            || next.lower == "besoin"
                            || next.lower == "été");
                    if has_plural_np && next_fits_avoir {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "fr.homophone-on",
                            Kind::Grammar,
                            "Utilisez le verbe « ont » (avoir) après un sujet au pluriel.",
                            vec![match_case(&tok.text, "ont")],
                        ));
                    }
                }

                // 4. `son` vs `sont` after a plural NP ("Les résultats son encourageants", "Ces résultats son conformes")
                if w == "son" && i >= 2 && i + 1 < tokens.len() {
                    let has_plural_np = (i.saturating_sub(4)..i).any(|start| {
                        parse_fr_np(tokens, start)
                            .is_some_and(|np| np.end_idx == i && np.number == MorphTag::PLURAL)
                    });
                    let next = &tokens[i + 1];
                    let next_fits_etre = next.is_word()
                        && (next.has_entry(MorphTag::ADJ)
                            || next.has_entry(MorphTag::PAST_PART)
                            || next.has_entry(MorphTag::ADV)
                            || next.has_entry(MorphTag::PREP))
                        && !next.has_entry(MorphTag::NOUN | MorphTag::SINGULAR);
                    if has_plural_np && next_fits_etre {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "fr.homophone-son",
                            Kind::Grammar,
                            "Utilisez le verbe « sont » (être) après un sujet au pluriel.",
                            vec![match_case(&tok.text, "sont")],
                        ));
                    }
                }

                // 5. `et` vs `est` after a singular NP when no other finite verb is in the clause
                //    ("La question et encore ouverte.", "Le protocole et désormais validé.")
                if w == "et" && i >= 2 && i + 1 < tokens.len() {
                    let has_sing_np = (i.saturating_sub(3)..i).any(|start| {
                        is_fr_clause_start(tokens, start)
                            && parse_fr_np(tokens, start).is_some_and(|np| {
                                np.end_idx == i && np.number == MorphTag::SINGULAR
                            })
                    });
                    if has_sing_np {
                        let next = &tokens[i + 1];
                        let next_is_pred = next.is_word()
                            && (next.has_entry(MorphTag::ADV)
                                || next.has_entry(MorphTag::ADJ)
                                || next.has_entry(MorphTag::PAST_PART))
                            && det_gender_number(&next.lower).is_none();
                        let has_other_verb = tokens[i + 1..]
                            .iter()
                            .any(|t| t.is_word() && t.has_entry(MorphTag::VERB | MorphTag::FINITE));
                        if next_is_pred && !has_other_verb {
                            out.push(Finding::new(
                                tok.range.clone(),
                                "fr.homophone-et",
                                Kind::Grammar,
                                "Utilisez le verbe « est » (être) au lieu de la conjonction « et ».",
                                vec![match_case(&tok.text, "est")],
                            ));
                        }
                    }
                }

                // 6. `c'est` vs `s'est` after a subject pronoun ("Il c'est trompé", "Elle c'est appuyée")
                if w == "c'"
                    && i > 0
                    && matches!(tokens[i - 1].lower.as_str(), "il" | "elle" | "on")
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "est")
                {
                    let est_tok = &tokens[i + 1];
                    let apo = if tok.text.contains('’') { "’" } else { "'" };
                    out.push(Finding::new(
                        tok.range.start..est_tok.range.end,
                        "fr.homophone-cest",
                        Kind::Grammar,
                        "Utilisez le pronom réfléchi « s’est ».",
                        vec![format!("s{apo}est")],
                    ));
                }

                // 7. Prepositional government (`besoin à` -> `de`, `permet à <inf>` -> `de`)
                if w == "à" && i > 0 {
                    let prev = tokens[i - 1].lower.as_str();
                    if prev == "besoin" {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "fr.preposition",
                            Kind::Grammar,
                            "On dit « avoir besoin de ».",
                            vec![match_case(&tok.text, "de")],
                        ));
                    } else if matches!(
                        prev,
                        "permet"
                            | "permettent"
                            | "permettait"
                            | "permettra"
                            | "permis"
                            | "permettre"
                    ) && tokens.get(i + 1).is_some_and(|n| {
                        n.is_word() && n.has_entry(MorphTag::VERB | MorphTag::INFINITIVE)
                    }) {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "fr.preposition",
                            Kind::Grammar,
                            "On dit « permettre de » suivi d’un infinitif.",
                            vec![match_case(&tok.text, "de")],
                        ));
                    }
                }

                // 8. Mandatory French elision (`de y` -> `d'y`, `quoique il` -> `quoiqu'il`,
                //    `que il/elle/on/un/une` -> `qu'...`, `lorsque il/elle/on` -> `lorsqu'...`,
                //    `si il/ils` -> `s'il/s'ils`, `je ai` -> `j'ai`, `ne est/a/ont` -> `n'...`)
                if let Some(next) = tokens.get(i + 1)
                    && next.is_word()
                    && !tok.is_elision
                {
                    let elided = match (w, next.lower.as_str()) {
                        // Only elide `de y` when `y` is the lowercase pronoun before an infinitive verb
                        // ("de y aller"), not a math variable ("valeurs de Y", "distribution de y connaissant x").
                        ("de", "y")
                            if next.text == "y"
                                && tokens.get(i + 2).is_some_and(|n2| {
                                    n2.is_word()
                                        && n2.has_entry(MorphTag::VERB | MorphTag::INFINITIVE)
                                }) =>
                        {
                            Some("d'y")
                        }
                        ("que", "il" | "ils" | "elle" | "elles" | "on" | "un" | "une" | "en") => {
                            Some("qu'")
                        }
                        ("quoique", "il" | "ils" | "elle" | "elles" | "on") => Some("quoiqu'"),
                        ("lorsque", "il" | "ils" | "elle" | "elles" | "on") => Some("lorsqu'"),
                        ("puisque", "il" | "ils" | "elle" | "elles" | "on") => Some("puisqu'"),
                        ("si", "il" | "ils") => Some("s'"),
                        (
                            "je",
                            "ai" | "avais" | "aurai" | "aurais" | "en" | "y" | "aime" | "espère"
                            | "étudie",
                        ) => Some("j'"),
                        (
                            "ne",
                            "est" | "a" | "ont" | "avait" | "avaient" | "était" | "étaient" | "y"
                            | "en",
                        ) => Some("n'"),
                        _ => None,
                    };
                    if let Some(prefix) = elided {
                        let replacement = if prefix == "d'y" {
                            match_case(&tok.text, "d'y")
                        } else {
                            format!("{}{}", match_case(&tok.text, prefix), next.text)
                        };
                        out.push(Finding::new(
                            tok.range.start..next.range.end,
                            "fr.elision",
                            Kind::Grammar,
                            "Élision obligatoire devant une voyelle.",
                            vec![replacement],
                        ));
                    }
                }

                // 8b. `tout`/`tous`/`toute`/`toutes` agreement before plural definite/possessive/demonstrative
                //     determiner + noun ("tout les jours" -> "tous", "toutes les résultats" -> "tous",
                //     "tous les femmes" -> "toutes").
                if matches!(w, "tout" | "tous" | "toutes")
                    // Guard adverbial "avant tout", "après tout", "malgré tout", "par-dessus tout".
                    && !(i > 0
                        && matches!(
                            tokens[i - 1].lower.as_str(),
                            "avant" | "après" | "malgré" | "par-dessus" | "surtout"
                        ))
                    && let Some(det) = tokens.get(i + 1)
                    && matches!(
                        det.lower.as_str(),
                        "les" | "ces" | "mes" | "tes" | "ses" | "nos" | "vos" | "leurs"
                    )
                    && let Some(noun) = tokens.get(i + 2)
                    && noun.is_word()
                    && !noun.is_capitalized
                    && noun.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                    && let Some(ng) = noun_unique_gender(noun)
                {
                    let wanted = if ng == MorphTag::FEMININE {
                        "toutes"
                    } else {
                        "tous"
                    };
                    if w != wanted {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "fr.tout-agreement",
                            Kind::Grammar,
                            format!("Accordez « {wanted} » avec « {} ».", noun.text),
                            vec![match_case(&tok.text, wanted)],
                        ));
                    }
                }

                // 9. `Qu'est-ce que s'est / est` -> `Qu'est-ce qui`
                if w == "que"
                    && i >= 2
                    && tokens[i - 1].lower == "est-ce"
                    && tokens.get(i + 1).is_some_and(|n| {
                        matches!(
                            n.lower.as_str(),
                            "s'" | "est" | "se" | "va" | "peut" | "fait"
                        )
                    })
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "fr.qu-est-ce-qui",
                        Kind::Grammar,
                        "Utilisez « qui » quand le pronom est sujet du verbe.",
                        vec![match_case(&tok.text, "qui")],
                    ));
                }

                // 10. Common French hyphenation typos (`quart-d'heure` -> `quart d'heure`, `corona-virus` -> `coronavirus`)
                if w == "quart-d'heure" {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "fr.typography",
                        Kind::Punctuation,
                        "« Quart d’heure » s’écrit sans trait d’union.",
                        vec![match_case(&tok.text, "quart d'heure")],
                    ));
                } else if w == "corona-virus" {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "fr.orthography",
                        Kind::Spelling,
                        "« Coronavirus » s’écrit sans trait d’union.",
                        vec![match_case(&tok.text, "coronavirus")],
                    ));
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// 4. Opt-in French style linter (`options.style = true`)
// ---------------------------------------------------------------------------

struct StyleLinter;

impl Linter for StyleLinter {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        const PHRASES: &[(&[&str], &str, &str)] = &[(
            &["dans", "le", "but", "de"],
            "pour",
            "Formulation plus concise : « pour ».",
        )];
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
                            "fr.style.wordy",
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
