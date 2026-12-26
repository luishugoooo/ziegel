//! Context shared by the spelling checks in academic prose. Restrict each
//! exception to the affected word. Neighbouring prose still gets checked.
use super::spelling::SpellingMode;
use crate::{expr::capitalize, lexicon::Lexicon, morph::MorphTag as M};
use regex::Regex;
use spellbook::Dictionary;
use std::sync::LazyLock;

static LATIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\p{Latin}").unwrap());
static GREEK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\p{Greek}[\p{M}\s,()\[\]/'’‘„“«»-]*$").unwrap());
static CITATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?ix)^\s*(?:et\s+al\.|u\.\s*a\.)?\s*(?:,\s*|\(\s*|\[\s*)(?:1[5-9]|20)[0-9]{2}[a-z]?\b",
    )
    .unwrap()
});

pub(super) fn foreign_script(word: &str) -> bool {
    !word.is_ascii()
        && (!LATIN.is_match(word)
            || word
                .chars()
                .any(|c| matches!(c, '\u{0250}'..='\u{02af}' | 'ˈ' | 'ˌ' | 'ː')))
}

fn unit(word: &str) -> bool {
    if matches!(
        word,
        "min"
            | "mol"
            | "rad"
            | "rpm"
            | "bpm"
            | "fps"
            | "ppm"
            | "ppb"
            | "kcal"
            | "mmHg"
            | "bar"
            | "dB"
            | "Da"
            | "bp"
            | "dpi"
            | "px"
            | "bps"
            | "Mbps"
            | "Gbps"
            | "KiB"
            | "MiB"
            | "GiB"
            | "Hz"
            | "Pa"
            | "eV"
            | "pH"
    ) {
        return true;
    }
    let Some(initial) = word.chars().next() else {
        return false;
    };
    matches!(
        initial,
        'f' | 'p' | 'n' | 'µ' | 'μ' | 'm' | 'c' | 'd' | 'h' | 'k' | 'M' | 'G' | 'T'
    ) && matches!(
        &word[initial.len_utf8()..],
        "m" | "g"
            | "s"
            | "l"
            | "L"
            | "A"
            | "K"
            | "J"
            | "V"
            | "W"
            | "F"
            | "N"
            | "Pa"
            | "Hz"
            | "mol"
            | "M"
            | "Da"
            | "eV"
            | "B"
            | "b"
            | "bp"
    )
}

pub(super) fn context(before: &str, word: &str, after: &str) -> bool {
    let prev = before.trim_end();
    if prev.ends_with(|c: char| c.is_ascii_digit()) && unit(word) {
        return true;
    }
    if word.starts_with(char::is_uppercase)
        && CITATION.is_match(after)
        && !prev
            .trim_end_matches('.')
            .ends_with(|c: char| c.is_ascii_digit())
    {
        let prior_ci = prev
            .rsplit(|c: char| !c.is_alphabetic())
            .next()
            .unwrap_or_default()
            .to_lowercase();
        if !matches!(
            prior_ci.as_str(),
            "der"
                | "die"
                | "das"
                | "dem"
                | "den"
                | "des"
                | "ein"
                | "eine"
                | "einer"
                | "einem"
                | "einen"
                | "eines"
                | "the"
                | "a"
                | "an"
        ) {
            return true;
        }
    }
    // Number-hyphenated German measure adjectives ("10-wöchige", "3-jährige", "20-prozentige").
    if let Some(stem_before) = before.strip_suffix('-')
        && stem_before.ends_with(|c: char| c.is_ascii_digit())
        && word.starts_with(char::is_lowercase)
    {
        let lower = word.to_lowercase();
        if [
            "wöchig",
            "jährig",
            "tägig",
            "monatig",
            "stündig",
            "minütig",
            "sekündig",
            "prozentig",
            "teilig",
            "köpfig",
            "fach",
            "seitig",
            "spurig",
            "stufig",
            "malig",
            "geschossig",
            "bändig",
            "zeilig",
            "silbig",
            "stimmig",
            "farbig",
            "armig",
            "beinig",
            "eckig",
            "dimensional",
            "gradig",
            "wertig",
            "zügig",
        ]
        .iter()
        .any(|stem| {
            lower
                .strip_prefix(stem)
                .is_some_and(|end| matches!(end, "" | "e" | "en" | "er" | "es" | "em"))
        }) {
            return true;
        }
    }
    // Suspended etymological / scientific suffixes ("-logie", "-graphie", "-metrie").
    if before.ends_with('-')
        && matches!(
            word.to_lowercase().as_str(),
            "logie"
                | "graphie"
                | "grafie"
                | "metrie"
                | "skopie"
                | "gramm"
                | "nomie"
                | "pathie"
                | "phobie"
                | "philie"
                | "thek"
                | "genese"
                | "lyse"
                | "ase"
                | "omics"
                | "omik"
                | "trophie"
        )
    {
        return true;
    }
    let prior = prev
        .rsplit(|c: char| !c.is_alphabetic())
        .next()
        .unwrap_or_default();
    if matches!(
        (prior, word),
        ("a" | "A", "priori" | "posteriori")
            | ("in" | "In", "vivo" | "vitro" | "situ" | "silico")
            | ("et" | "Et", "al")
    ) || (word == "vs"
        && after
            .trim_start_matches(['.', ' '])
            .starts_with(|c: char| c.is_ascii_digit()))
    {
        return true;
    }
    // Proper-name particles ("al-Khwarizmi", "Bernstein-von Mises", "Mondino de Luzzi",
    // "Muhammad ibn Musa", "Jean le Rond", "Benoît de Maillet").
    let after_trimmed = after.trim_start_matches([' ', '-']);
    if after_trimmed.starts_with(char::is_uppercase) {
        if matches!(word, "al" | "el") && after.starts_with('-') {
            return true;
        }
        if matches!(word, "von" | "van")
            && (before.ends_with('-')
                || prev.is_empty()
                || prev.ends_with([',', '(', ')', '–', '—'])
                || prior.starts_with(char::is_uppercase))
        {
            return true;
        }
        if matches!(
            word,
            "ibn" | "bin" | "de" | "del" | "della" | "di" | "da" | "du" | "des" | "le" | "la"
        ) && (before.ends_with('-')
            || (prior.len() >= 2 && prior.starts_with(char::is_uppercase)))
        {
            return true;
        }
    }
    // A Latin species name needs a plausible genus, not just a Latin
    // ending in isolation. Keep ordinary prose after a name checkable.
    if word.starts_with(char::is_lowercase)
        && prior.starts_with(char::is_uppercase)
        && prior.len() >= 3
        && (matches!(
            prior,
            "Homo"
                | "Mus"
                | "Rattus"
                | "Arabidopsis"
                | "Escherichia"
                | "Drosophila"
                | "Saccharomyces"
                | "Caenorhabditis"
                | "Bacillus"
                | "Staphylococcus"
                | "Solanum"
                | "Phaseolus"
                | "Quercus"
                | "Leucaena"
                | "Miscanthus"
                | "Danio"
                | "Xenopus"
                | "Plasmodium"
                | "Mycobacterium"
                | "Pseudomonas"
                | "Streptococcus"
                | "Candida"
                | "Aspergillus"
                | "Zea"
                | "Oryza"
                | "Triticum"
                | "Pinus"
                | "Fagus"
                | "Picea"
                | "Canis"
                | "Felis"
                | "Panthera"
                | "Macaca"
                | "Rana"
                | "Apis"
                | "Anopheles"
                | "Aedes"
        ) || [
            "ium", "ella", "opsis", "coccus", "bacter", "phylla", "omonas", "myces", "phila",
            "aena", "anthus", "saurus", "pteryx", "spora", "phyta",
        ]
        .iter()
        .any(|e| prior.ends_with(e)))
        && ([
            "ensis", "icum", "icus", "ata", "iana", "alis", "oides", "eae", "atus", "aris", "osum",
            "cephala", "folia", "flora", "phylla", "carpa", "sperma", "viridis",
        ]
        .iter()
        .any(|e| word.ends_with(e))
            || matches!(
                word,
                "sapiens"
                    | "coli"
                    | "musculus"
                    | "melanogaster"
                    | "cerevisiae"
                    | "elegans"
                    | "subtilis"
                    | "aureus"
                    | "thaliana"
                    | "vulgaris"
                    | "officinalis"
                    | "sativa"
                    | "tuberosum"
                    | "mays"
                    | "niger"
                    | "alba"
            ))
    {
        return true;
    }
    // Romanizations often follow a Greek form ("λόγος logos", "οἶκος oikos", "τέχνη téchnē").
    // Keep the window tightly bounded so neighbouring prose stays checked.
    if word.starts_with(char::is_lowercase) {
        let window = if word.is_ascii() { 18 } else { 64 };
        let start = prev.ceil_char_boundary(prev.len().saturating_sub(window));
        let nearby = &prev[start..];
        if GREEK.is_match(nearby)
            || (!word.is_ascii()
                && !prior.is_ascii()
                && nearby
                    .strip_suffix(prior)
                    .is_some_and(|p| GREEK.is_match(p)))
        {
            return true;
        }
    }
    false
}

fn is_dialect_sensitive_english(stem: &str) -> bool {
    [
        "isation", "ization", "ised", "ized", "ising", "izing", "iser", "izer", "our", "yse",
        "yze", "ysed", "yzed", "ysing", "yzing", "logue", "centre", "meter", "metre", "eled",
        "elled", "eling", "elling", "eler", "eller",
    ]
    .iter()
    .any(|s| stem.ends_with(s))
        || [
            "palaeo",
            "paleontolog",
            "paleolith",
            "haemo",
            "haemat",
            "hemat",
            "anaesth",
            "anesth",
            "paediatr",
            "pediatr",
            "orthopaed",
            "orthoped",
            "gynaec",
            "gynec",
            "ischaem",
            "ischemic",
            "anaem",
            "anemic",
            "sceptic",
            "skeptic",
            "behaviour",
            "behavior",
            "judgement",
            "judgment",
            "organis",
            "organiz",
            "sulphur",
            "sulfur",
            "faecal",
            "fecal",
            "encyclopaed",
            "encycloped",
            "mediaev",
            "callisthen",
            "calisthen",
        ]
        .iter()
        .any(|s| stem.contains(s))
}

fn is_english_al_adj(word: &str, lexicon: &Lexicon) -> bool {
    if matches!(
        word,
        "animal" | "metal" | "coral" | "mural" | "crystal" | "rascal"
    ) {
        return false;
    }
    let entries = lexicon.lookup(word);
    entries.iter().any(|e| e.morph.contains(M::ADJ))
        && !entries.iter().any(|e| e.morph.contains(M::VERB))
}

fn is_english_ic_adj(word: &str, lexicon: &Lexicon) -> bool {
    if matches!(word, "public" | "chic" | "mimic" | "antic" | "arsenic") {
        return false;
    }
    let entries = lexicon.lookup(word);
    (entries.iter().any(|e| e.morph.contains(M::ADJ))
        && !entries.iter().any(|e| e.morph.contains(M::VERB)))
        || [
            "metric", "graphic", "scopic", "logic", "genic", "trophic", "phobic", "philic",
            "morphic", "static", "dynamic", "thermic", "centric", "lithic", "economic", "chronic",
            "tropic", "nomic", "pathic", "lytic", "biotic", "istic",
        ]
        .iter()
        .any(|suf| word.len() > suf.len() + 2 && word.ends_with(suf))
}

/// Productive English nominalization / derivation validated against the active
/// dialect dictionary (used directly and after stripping a productive prefix
/// such as `non-`, `multi-`, `over-`, `under-`, `un-`).
fn english_derived_stem(lower: &str, dictionary: &Dictionary, lexicon: &Lexicon) -> bool {
    let stem = lower.strip_suffix('s').unwrap_or(lower);
    let dialect_sensitive = is_dialect_sensitive_english(stem);

    // Productive -ally adverbs from active-dialect -al / -ic adjectives and
    // academic discipline/noun bases ("spectrally", "observationally",
    // "algorithmically", "differentially", "palaeontologically" in en-GB).
    if lower.ends_with("ally") && lower.len() >= 6 && !matches!(lower, "publically" | "chically") {
        let al_base = &lower[..lower.len() - 2];
        // 1. Active-dialect dictionary -al adjective + -ly ("spectral" -> "spectrally",
        //    "behavioural" -> "behaviourally" in en-GB only).
        if al_base.len() >= 5
            && dictionary.check(al_base)
            && (is_english_al_adj(al_base, lexicon) || al_base.ends_with("ical"))
        {
            return true;
        }
        // 2. Active-dialect dictionary -ic adjective + -ally ("algorithmic" -> "algorithmically",
        //    "anaesthetic" -> "anaesthetically" in en-GB only).
        let ic_base = lower.strip_suffix("ally").filter(|b| b.ends_with("ic"));
        if let Some(ic) = ic_base
            && ic.len() >= 4
            && dictionary.check(ic)
            && is_english_ic_adj(ic, lexicon)
        {
            return true;
        }
        // 3. Active-dialect noun/discipline -> -ally ("paleontology" -> "paleontologically",
        //    "palaeontology" -> "palaeontologically", "calorimetry" -> "calorimetrically",
        //    "observation" -> "observationally", "tensor" -> "tensorially").
        if [
            ("ologically", "ology"),
            ("graphically", "graphy"),
            ("metrically", "metry"),
            ("scopically", "scopy"),
            ("nomically", "nomy"),
            ("pathically", "pathy"),
        ]
        .iter()
        .any(|(suf, noun_suf)| {
            lower
                .strip_suffix(suf)
                .is_some_and(|pre| pre.len() >= 3 && dictionary.check(&format!("{pre}{noun_suf}")))
        }) {
            return true;
        }
        if let Some(ion_base) = lower.strip_suffix("ally")
            && ion_base.len() >= 6
            && ion_base.ends_with("ion")
            && dictionary.check(ion_base)
        {
            return true;
        }
        if let Some(or_base) = lower.strip_suffix("ially")
            && or_base.len() >= 5
            && or_base.ends_with("or")
            && dictionary.check(or_base)
        {
            return true;
        }
        // 4. Non-dialect-sensitive ZLEX-attested -al / -ic adjective stems absent from SCOWL
        //    ("combinatorial" -> "combinatorially", "ergodic" -> "ergodically",
        //    "anisotropic" -> "anisotropically", "diachronic" -> "diachronically").
        if !dialect_sensitive
            && ((al_base.len() >= 6 && is_english_al_adj(al_base, lexicon))
                || ic_base.is_some_and(|ic| {
                    ic.len() >= 6
                        && is_english_ic_adj(ic, lexicon)
                        && lexicon.lookup(ic).iter().any(|e| e.morph.contains(M::ADJ))
                }))
        {
            return true;
        }
    }

    // -eity / -eities from -ous / -eous adjectives ("exogeneity" <- "exogenous",
    // "endogeneity" <- "endogenous", "autogeneity" <- "autogenous").
    if let Some(base) = lower
        .strip_suffix("eity")
        .or_else(|| lower.strip_suffix("eities"))
        && base.len() >= 4
        && (dictionary.check(&format!("{base}ous")) || dictionary.check(&format!("{base}eous")))
    {
        return true;
    }

    // -ity / -ities from Latinate adjectives in the active dialect dictionary
    // ("stationarity" <- "stationary", "identifiability" <- "identifiable",
    // "monotonicity" <- "monotonic", "stochasticity" <- "stochastic").
    if !dialect_sensitive
        && let Some(base) = lower
            .strip_suffix("ity")
            .or_else(|| lower.strip_suffix("ities"))
        && base.len() >= 5
    {
        let valid_adj = (base.ends_with("ic") && dictionary.check(base))
            || (base.ends_with("al") && dictionary.check(base))
            || (base.ends_with("ar")
                && (dictionary.check(base) || dictionary.check(&format!("{base}y"))))
            || (base.ends_with("iv") && dictionary.check(&format!("{base}e")))
            || base
                .strip_suffix("bil")
                .is_some_and(|b| b.len() >= 3 && dictionary.check(&format!("{b}ble")));
        if valid_adj {
            return true;
        }
    }

    // -and / -ands operand nouns from Latinate -ate verbs ("estimand" <- "estimate",
    // "integrand" <- "integrate").
    if let Some(base) = lower
        .strip_suffix("and")
        .or_else(|| lower.strip_suffix("ands"))
        && base.len() >= 5
        && dictionary.check(&format!("{base}ate"))
    {
        return true;
    }

    // -ness abstract nouns from active-dialect dictionary adjectives/participles
    // ("representativeness" <- "representative", "unbiasedness" <- "unbiased").
    if !dialect_sensitive
        && let Some(base) = lower.strip_suffix("ness")
        && base.len() >= 6
        && (dictionary.check(base)
            || base
                .strip_prefix("un")
                .is_some_and(|t| t.len() >= 5 && dictionary.check(t)))
    {
        return true;
    }

    // -able / -ible adjectives from active-dialect dictionary verbs
    // ("computable" <- "compute", "inducible" <- "induce", "customizable" <- "customize").
    if !dialect_sensitive
        && let Some(base) = lower
            .strip_suffix("able")
            .or_else(|| lower.strip_suffix("ible"))
        && base.len() >= 5
        && (dictionary.check(base) || dictionary.check(&format!("{base}e")))
    {
        return true;
    }

    // Productive -ist / -ists / -ism / -isms academic terms from Latinate/dictionary bases
    // ("frequentist" <- "frequent", "personalist" <- "personal", "internalism" <- "internal",
    // "methodologists" <- "methodology", "deontologists" <- "deontology", "atomism" <- "atom").
    if !dialect_sensitive
        && let Some(base) = lower
            .strip_suffix("ists")
            .or_else(|| lower.strip_suffix("ist"))
            .or_else(|| lower.strip_suffix("isms"))
            .or_else(|| lower.strip_suffix("ism"))
        && base.len() >= 4
    {
        let valid = (base.ends_with("olog") && dictionary.check(&format!("{base}y")))
            || (base.len() >= 5
                && (base.ends_with("al")
                    || base.ends_with("ic")
                    || base.ends_with("ent")
                    || base.ends_with("ant")
                    || lexicon.find_word_id(lower).is_some())
                && dictionary.check(base))
            || (base.len() == 4 && dictionary.check(base) && lexicon.find_word_id(lower).is_some());
        if valid {
            return true;
        }
    }

    // Productive -oid / -oids scientific terms ("organoids" <- "organ").
    if !dialect_sensitive
        && let Some(base) = lower
            .strip_suffix("oids")
            .or_else(|| lower.strip_suffix("oid"))
        && base.len() >= 5
        && dictionary.check(base)
    {
        return true;
    }

    // Productive neoclassical biomedical/scientific compounds (-virus, -biome, -cyte, -phage, -ase).
    if !dialect_sensitive
        && lower.len() >= 8
        && [
            "virus", "viruses", "biome", "biomes", "cyte", "cytes", "phage", "phages",
        ]
        .iter()
        .any(|head| {
            lower
                .strip_suffix(head)
                .is_some_and(|pre| pre.len() >= 4 && pre.chars().all(|c| c.is_ascii_lowercase()))
        })
        && (lexicon.find_word_id(lower).is_some()
            || [
                "micro", "adeno", "lenti", "retro", "podo", "bacterio", "macro", "lympho",
                "erythro", "myco",
            ]
            .iter()
            .any(|p| lower.starts_with(p)))
    {
        return true;
    }

    // Productive agentive/instrumental -er/-ers/-or/-ors nouns attested in the lexicon
    // whose verb stem is accepted by the active dialect dictionary ("confounder" <- "confound",
    // "regressor" <- "regress").
    if !dialect_sensitive
        && let Some((base, is_or)) = lower
            .strip_suffix("ers")
            .or_else(|| lower.strip_suffix("er"))
            .map(|b| (b, false))
            .or_else(|| {
                lower
                    .strip_suffix("ors")
                    .or_else(|| lower.strip_suffix("or"))
                    .map(|b| (b, true))
            })
        && base.len() >= 5
        && lexicon
            .lookup(lower)
            .iter()
            .any(|e| e.morph.contains(M::NOUN))
    {
        let verb_in_dict = |v: &str| {
            dictionary.check(v) && lexicon.lookup(v).iter().any(|e| e.morph.contains(M::VERB))
        };
        let valid_stem = if is_or {
            verb_in_dict(base) || verb_in_dict(&format!("{base}e"))
        } else {
            verb_in_dict(base)
                || verb_in_dict(&format!("{base}e"))
                || base
                    .strip_suffix('i')
                    .is_some_and(|b| verb_in_dict(&format!("{b}y")))
        };
        if valid_stem {
            return true;
        }
    }

    // Regular non-doubling -ed / -ing inflections attested in the lexicon whose verb
    // lemma (or its -s form, e.g. SCOWL has "jitters" but omitted "jitter") is in the
    // active dialect dictionary ("jittered", "jittering"). Rejects final-consonant doubling
    // ("focussed", "travelled", "modelled") to preserve US/GB dialect boundaries.
    if !dialect_sensitive
        && let Some(inflect_base) = lower
            .strip_suffix("ed")
            .or_else(|| lower.strip_suffix("ing"))
        && inflect_base.len() >= 5
    {
        let entries = lexicon.lookup(lower);
        let is_inflected = entries.iter().any(|e| {
            e.morph
                .intersects(M::PAST | M::PAST_PART | M::PRES_PART | M::ADJ)
        });
        if is_inflected {
            let bytes = inflect_base.as_bytes();
            let doubled_final =
                bytes.len() >= 2 && bytes[bytes.len() - 1] == bytes[bytes.len() - 2];
            for entry in entries {
                let lemma = lexicon.lemma_str(entry.lemma_id);
                if lemma.len() < 5 || is_dialect_sensitive_english(lemma) {
                    continue;
                }
                // Reject consonant-doubling variants where lemma ends in a single consonant
                // but inflected base doubled it ("focus" -> "focussed", "bias" -> "biassed").
                if doubled_final && !lemma.ends_with(&inflect_base[inflect_base.len() - 2..]) {
                    continue;
                }
                if dictionary.check(lemma) || dictionary.check(&format!("{lemma}s")) {
                    return true;
                }
            }
        }
    }

    false
}

/// English scientific & productive derivational morphology validated against the
/// active dialect dictionary (`en-US` or `en-GB`), preventing dialect leakage.
pub(super) fn technical_english(word: &str, dictionary: &Dictionary, lexicon: &Lexicon) -> bool {
    if word.len() < 6 || !word.is_ascii() {
        return false;
    }
    let lower = word.to_ascii_lowercase();
    let stem = lower.strip_suffix('s').unwrap_or(&lower);
    let dialect_sensitive = is_dialect_sensitive_english(stem);

    // A plural attestation alone is weak evidence when the singular
    // is normally a mass noun ("informations").
    if lower != stem
        && lexicon
            .lookup(stem)
            .iter()
            .any(|e| e.morph.contains(M::NOUN | M::UNCOUNTABLE))
    {
        return false;
    }

    // 1. Productive scientific prefixes + active-dialect dictionary stem
    //    ("mesoscale", "multiscale", "metapopulation", "cytochemistry", "geospatial").
    const SCI_PREFIXES: &[&str] = &[
        "multi", "poly", "mono", "uni", "bi", "tri", "semi", "hemi", "quasi", "pseudo", "anti",
        "auto", "bio", "cyto", "eco", "electro", "endo", "exo", "geo", "hetero", "homo", "hydro",
        "hyper", "hypo", "immuno", "iso", "aniso", "macro", "meso", "meta", "micro", "nano", "neo",
        "neuro", "omni", "paleo", "para", "patho", "peri", "photo", "phyto", "proto", "psycho",
        "radio", "retro", "socio", "spatio", "spectro", "stereo", "tele", "thermo", "aero", "agro",
        "astro", "cardio", "chemo", "chrono", "cryo", "dermato", "ferro", "gastro", "hemo",
        "histo", "litho", "magneto", "morpho", "myco", "onco", "opto", "ortho", "osteo", "phono",
        "piezo", "pneumo", "pyro", "seismo", "sero", "somato", "strato", "tecto", "topo", "toxo",
        "tribo", "viro", "xeno", "zoo", "intra", "extra", "ultra", "infra", "supra", "sub",
        "inter", "pre", "post", "trans", "counter",
    ];
    if SCI_PREFIXES.iter().any(|prefix| {
        lower.strip_prefix(prefix).is_some_and(|tail| {
            tail.len() >= 4
                && tail != "ally"
                && (dictionary.check(tail)
                    || (tail.len() >= 6 && english_derived_stem(tail, dictionary, lexicon)))
        })
    }) {
        return true;
    }

    // 2. Productive derivational prefixes with dialect-validated stem
    //    ("unobservable", "desynchronization", "upwelling", "underreporting", "overfitting",
    //    "misspecification", "nonstationarity"), excluding common non-words.
    const DERIV_PREFIXES: &[&str] = &[
        "un", "non", "de", "re", "up", "down", "over", "under", "mis",
    ];
    if matches!(
        lower.as_str(),
        "uncorrect"
            | "unpossible"
            | "unlegal"
            | "unformal"
            | "unaccurate"
            | "unadequate"
            | "unactive"
            | "uncomplete"
            | "unvisible"
            | "unpatient"
            | "unpolite"
            | "unregular"
            | "unmature"
            | "unmortal"
            | "unlogically"
            | "unlegally"
            | "unmorally"
            | "unrationally"
            | "unformally"
            | "unpartially"
    ) {
        return false;
    }
    if DERIV_PREFIXES.iter().any(|prefix| {
        lower.strip_prefix(prefix).is_some_and(|tail| {
            tail.len() >= 5
                && ((dictionary.check(tail)
                    && (lexicon.find_word_id(&lower).is_some()
                        || [
                            "able", "ible", "ization", "isation", "ized", "ised", "izing", "ising",
                            "ity", "ness", "ing", "ed", "al", "ally",
                        ]
                        .iter()
                        .any(|s| tail.ends_with(s))
                        || (*prefix != "un"
                            && ["ion", "ions", "ment", "ments", "ive"]
                                .iter()
                                .any(|s| tail.ends_with(s)))))
                    || (tail.len() >= 6 && english_derived_stem(tail, dictionary, lexicon)))
        })
    }) {
        return true;
    }

    // Privative Greek/Latin a- prefix on attested -ally adverbs ("ahistorically",
    // "apolitically", "atypically", "asymptomatically", "asexually").
    if !dialect_sensitive
        && lower.len() >= 8
        && lower.ends_with("ally")
        && let Some(tail) = lower.strip_prefix('a')
        && (dictionary.check(tail) || english_derived_stem(tail, dictionary, lexicon))
        && (lexicon.find_word_id(&lower).is_some()
            || lexicon.find_word_id(&lower[..lower.len() - 2]).is_some()
            || (lower.ends_with("ically")
                && lexicon.find_word_id(&lower[..lower.len() - 4]).is_some()))
    {
        return true;
    }

    // 2b. Productive English nominalizations, agentive nouns, and regular verb inflections.
    if english_derived_stem(&lower, dictionary, lexicon) {
        return true;
    }

    // 3. Regular -s plural of a scientific/Latinate noun attested in the active dictionary
    //    (e.g. "nucleotides") when singular is countable, and -al derivations ("successional").
    if lower != stem
        && stem.len() >= 7
        && !dialect_sensitive
        && dictionary.check(stem)
        && lexicon
            .lookup(&lower)
            .iter()
            .any(|e| e.morph.contains(M::NOUN | M::PLURAL))
    {
        return true;
    }
    if let Some(base) = lower.strip_suffix("al")
        && base.len() >= 6
        && base.ends_with("ion")
        && dictionary.check(base)
    {
        return true;
    }

    // 4. Irregular Latin/Greek scientific plurals ("vortices", "matrices", "cortices", "helices",
    //    "simplices", "apices", "stomata", "genera", "phyla", "taxa") attested in lexicon.
    if !dialect_sensitive
        && (lower.ends_with("ices")
            || lower.ends_with("ata")
            || lower.ends_with("ae")
            || matches!(
                lower.as_str(),
                "genera" | "phyla" | "taxa" | "nuclei" | "loci" | "moduli" | "stimuli" | "radii"
            ))
        && lexicon
            .lookup(&lower)
            .iter()
            .any(|e| e.morph.contains(M::NOUN | M::PLURAL))
    {
        return true;
    }

    // 5. Academic -ics disciplines ("combinatorics", "bioinformatics", "photonics").
    if lower.ends_with("ics")
        && (lexicon
            .lookup(&lower[..lower.len() - 1])
            .iter()
            .any(|e| e.morph.contains(M::ADJ))
            || lexicon
                .lookup(&lower)
                .iter()
                .any(|e| e.morph.contains(M::NOUN))
            || matches!(
                lower.as_str(),
                "combinatorics"
                    | "bioinformatics"
                    | "chemoinformatics"
                    | "genomics"
                    | "proteomics"
                    | "metabolomics"
                    | "transcriptomics"
                    | "metagenomics"
                    | "epigenetics"
                    | "optogenetics"
                    | "phylogenetics"
                    | "cytogenetics"
                    | "photonics"
                    | "spintronics"
                    | "plasmonics"
                    | "mechatronics"
                    | "econometrics"
                    | "psychometrics"
                    | "biometrics"
                    | "morphometrics"
                    | "bibliometrics"
                    | "scientometrics"
                    | "chemometrics"
            ))
    {
        return true;
    }

    // 6. Dialect-validated -ization/-isation technical nouns ("discretization" in en-US,
    //    "discretisation" in en-GB): check whether the active dialect prefers -ize vs -ise.
    if let Some(stem_iz) = lower
        .strip_suffix("ization")
        .or_else(|| lower.strip_suffix("izations"))
        && stem_iz.len() >= 5
        && dictionary.check("organization")
        && !dictionary.check("organisation")
        && (dictionary.check(stem_iz)
            || dictionary.check(&format!("{stem_iz}e"))
            || lexicon.find_word_id(&lower).is_some())
    {
        return true;
    }
    if let Some(stem_is) = lower
        .strip_suffix("isation")
        .or_else(|| lower.strip_suffix("isations"))
        && stem_is.len() >= 5
        && dictionary.check("organisation")
        && !dictionary.check("organization")
        && (dictionary.check(stem_is)
            || dictionary.check(&format!("{stem_is}e"))
            || lexicon.find_word_id(&lower).is_some())
    {
        return true;
    }

    if dialect_sensitive || matches!(lower.as_str(), "publically" | "chically") {
        return false;
    }

    let academic = [
        "ology",
        "ography",
        "ometry",
        "onym",
        "graphy",
        "genic",
        "genetic",
        "genomic",
        "trophic",
        "phobic",
        "philic",
        "scopic",
        "logical",
        "tional",
        "ivity",
        "ability",
        "metric",
        "tide",
        "phyte",
        "ically",
        "ively",
        "scientist",
        "text",
        "shift",
        "static",
        "informatics",
        "matics",
        "protozoal",
    ]
    .iter()
    .any(|suffix| stem.ends_with(suffix))
        || SCI_PREFIXES.iter().any(|prefix| {
            stem.strip_prefix(prefix)
                .is_some_and(|tail| tail.len() >= 4)
        })
        || matches!(
            stem,
            "toolkit"
                | "predation"
                | "virial"
                | "undirected"
                | "herbalism"
                | "lensing"
                | "turbulence"
                | "lifeway"
                | "upwelling"
        );
    academic
        && (lexicon
            .lookup(&lower)
            .iter()
            .any(|e| e.morph.intersects(M::NOUN | M::ADJ | M::ADV))
            || matches!(stem, "lensing" | "upwelling" | "antiprotozoal"))
}

fn noun(lex: &Lexicon, word: &str) -> bool {
    lex.lookup(&capitalize(word))
        .iter()
        .any(|e| e.morph.contains(M::NOUN))
}

const DE_SCI_PREFIXES: &[&str] = &[
    "aero", "agro", "anti", "archäo", "astro", "atmo", "auto", "biblio", "bio", "chemo", "chrono",
    "cryo", "cyto", "demo", "dermato", "elektro", "endo", "entomo", "epi", "epistemo", "ethno",
    "etymo", "exo", "ferro", "foto", "gastro", "geno", "geo", "glazio", "hämato", "hämo", "helio",
    "hemo", "hetero", "histo", "homo", "hydro", "hyper", "hypo", "immuno", "iso", "kardio",
    "karto", "kine", "klima", "kosmo", "kryo", "krypto", "leuko", "limno", "lipo", "litho",
    "magneto", "makro", "meta", "meteo", "metro", "mikro", "mono", "morpho", "multi", "myko",
    "nano", "neo", "nephro", "neuro", "nitro", "öko", "okulo", "oligo", "onko", "onto", "opto",
    "ortho", "osteo", "paläo", "para", "patho", "peri", "petro", "phäno", "pharmako", "philo",
    "phono", "photo", "phyto", "piezo", "pneumo", "poly", "proto", "pseudo", "psycho", "pyro",
    "quanten", "radio", "rheo", "seismo", "semi", "semio", "sero", "siliko", "somato", "sozio",
    "spektro", "spiro", "stereo", "strato", "taxo", "tekto", "tele", "theo", "thermo", "topo",
    "toxo", "trans", "tribo", "typo", "ultra", "uro", "vaso", "viro", "vulkano", "xeno", "zoo",
    "zyto",
];

// Require two independent constituents. Short linking elements (Fugen-s,
// -es, -en) are only permitted after an attested first constituent.
fn german_modifier(lex: &Lexicon, dictionary: Option<&Dictionary>, left: &str) -> bool {
    // An obsolete dative singular in -e is not a productive combining form.
    let nominal = |s: &str| {
        if s.chars().count() < 4 {
            return false;
        }
        let cap = capitalize(s);
        lex.lookup(&cap)
            .iter()
            .any(|e| e.morph.contains(M::NOUN | M::NOMINATIVE))
            || (s.chars().count() >= 5
                && !s.ends_with('s')
                && dictionary.is_some_and(|d| d.check(&cap)))
    };
    let sci_adj = |s: &str| {
        s.chars().count() >= 5
            && ["ar", "är", "al", "iv", "ell", "isch", "oid", "form"]
                .iter()
                .any(|suf| s.ends_with(suf))
            && lex.lookup(s).iter().any(|e| e.morph.contains(M::ADJ))
    };
    // Derived nouns such as "Forschung" usually take a linking s.
    if ["ung", "keit", "heit", "tion", "schaft", "ität"]
        .iter()
        .any(|e| left.ends_with(e))
    {
        return false;
    }
    DE_SCI_PREFIXES.contains(&left)
        || matches!(
            left,
            "mittel"
                | "jung"
                | "klein"
                | "nieder"
                | "hoch"
                | "wenig"
                | "teil"
                | "selbst"
                | "wieder"
                | "einfach"
                | "mehrfach"
                | "gegen"
                | "frei"
                | "gesamt"
                | "einzel"
                | "doppel"
                | "sonder"
                | "haupt"
                | "neben"
                | "eigen"
                | "fremd"
                | "metropol"
        )
        || sci_adj(left)
        || nominal(left)
        || ["s", "es", "en"]
            .iter()
            .any(|link| left.strip_suffix(link).is_some_and(nominal))
}

/// Recognizes neoclassical Greek/Latin scientific compounds in German
/// ("Phonologie", "Spektrogramm", "Mikroskopie", "Astrometrie", "Phytologie", "Protozoen").
pub(super) fn german_neoclassical(word: &str) -> bool {
    if word.len() < 8 || word.len() > 48 {
        return false;
    }
    let lower = word.to_lowercase();
    let is_cap = word.starts_with(char::is_uppercase);
    const NOUN_HEADS: &[&str] = &[
        "logie",
        "logen",
        "login",
        "logien",
        "gramm",
        "gramme",
        "grammen",
        "gramms",
        "graphie",
        "graphien",
        "grafie",
        "grafien",
        "graph",
        "graphen",
        "graf",
        "grafen",
        "skopie",
        "skopien",
        "skop",
        "skope",
        "skopen",
        "skops",
        "metrie",
        "metrien",
        "meter",
        "metern",
        "meters",
        "nomie",
        "nomien",
        "gnosie",
        "pathie",
        "pathien",
        "philie",
        "phobie",
        "phobien",
        "genese",
        "genetik",
        "genomik",
        "lyse",
        "lysen",
        "synthese",
        "synthesen",
        "statik",
        "dynamik",
        "mechanik",
        "therapie",
        "therapien",
        "diagnostik",
        "sensorik",
        "trophie",
        "sphäre",
        "sphären",
        "morphie",
        "stase",
        "stasen",
        "taxis",
        "tropie",
        "tropien",
        "thek",
        "theken",
        "typie",
        "typien",
        "zoen",
        "phyten",
        "cyten",
        "zyten",
        "plast",
        "plasten",
        "some",
        "somen",
        "lith",
        "lithe",
        "lithen",
        "sporen",
        "ase",
        "asen",
    ];
    const ADJ_HEADS: &[&str] = &[
        "logisch",
        "graphisch",
        "grafisch",
        "skopisch",
        "metrisch",
        "nomisch",
        "pathisch",
        "lytisch",
        "lithisch",
        "fluidisch",
        "statisch",
        "dynamisch",
        "thermisch",
        "trophisch",
        "morphisch",
        "zentrisch",
        "zellig",
        "zellulär",
        "mikrobiell",
    ];
    let zellig_compound = !is_cap
        && ["wenig", "viel", "ein", "mehr", "klein", "groß"]
            .iter()
            .any(|p| {
                lower.strip_prefix(p).is_some_and(|rest| {
                    rest.strip_prefix("zellig")
                        .is_some_and(|end| matches!(end, "" | "e" | "en" | "er" | "es" | "em"))
                })
            });
    zellig_compound
        || DE_SCI_PREFIXES.iter().any(|prefix| {
            lower.strip_prefix(prefix).is_some_and(|rest| {
                if is_cap {
                    NOUN_HEADS.contains(&rest)
                } else {
                    ADJ_HEADS.iter().any(|stem| {
                        rest.strip_prefix(stem)
                            .is_some_and(|end| matches!(end, "" | "e" | "en" | "er" | "es" | "em"))
                    })
                }
            })
        })
        || (is_cap && matches!(lower.as_str(), "archäen" | "archaeen"))
}

/// True when a German word is a productive scientific prefix/adjective + valid noun
/// ("Geodaten", "Molekulargenetik", "Formalwissenschaft") where a 1-char prefix swap
/// like "Geodaten" -> "Gendaten" must NOT override the valid compound.
pub(super) fn german_scientific_compound(lex: &Lexicon, word: &str) -> bool {
    if word.len() < 8 || word.len() > 68 {
        return false;
    }
    let lower = word.to_lowercase();
    lower.char_indices().skip(3).any(|(i, _)| {
        let (left, right) = lower.split_at(i);
        let sci_left = DE_SCI_PREFIXES.contains(&left)
            || (left.chars().count() >= 5
                && ["ar", "är", "al", "iv", "ell", "isch"]
                    .iter()
                    .any(|suf| left.ends_with(suf))
                && lex.lookup(left).iter().any(|e| e.morph.contains(M::ADJ)));
        sci_left
            && right.len() >= 4
            && if word.starts_with(char::is_uppercase) {
                noun(lex, right)
            } else {
                lex.lookup(right).iter().any(|e| e.morph.contains(M::ADJ))
            }
    })
}

pub(super) fn german_compound(lex: &Lexicon, dictionary: Option<&Dictionary>, word: &str) -> bool {
    if word.len() < 8 || word.len() > 68 {
        return false;
    }
    let lower = word.to_lowercase();
    lower.char_indices().skip(3).any(|(i, _)| {
        let (left, right) = lower.split_at(i);
        let min_right = if DE_SCI_PREFIXES.contains(&left) {
            4
        } else {
            5
        };
        right.len() >= min_right
            && (if word.starts_with(char::is_uppercase) {
                noun(lex, right)
            } else {
                lex.lookup(right).iter().any(|e| e.morph.contains(M::ADJ))
            })
            && german_modifier(lex, dictionary, left)
    })
}

/// A compound can have two valid parts but the wrong linking element.
/// Keep a dictionary repair when it changes only the join, leaving both
/// a substantial stem and at least four characters of the head untouched.
pub(super) fn linking_variant(original: &str, suggestion: &str) -> bool {
    let (short, long) = if original.len() < suggestion.len() {
        (original, suggestion)
    } else {
        (suggestion, original)
    };
    let extra = long.len() - short.len();
    if !(1..=2).contains(&extra) {
        return false;
    }
    short.char_indices().skip(3).any(|(i, _)| {
        let (stem, head) = short.split_at(i);
        long.starts_with(stem)
            && head.chars().nth(3).is_some()
            && matches!(long.get(i..i + extra), Some("s" | "n" | "r" | "es" | "en"))
            && long.ends_with(head)
    })
}

/// Correct compound heads and recover 1-edit typos in long German compounds and
/// neoclassical terms absent from ZLEX ("Divversität" -> "Diversität",
/// "paälolithische" -> "paläolithische", "atimikrobiell" -> "antimikrobiell").
pub(super) fn compound_candidates(
    lex: &Lexicon,
    dictionary: &Dictionary,
    word: &str,
    candidates: &mut Vec<String>,
) {
    let chars: Vec<char> = word.chars().collect();
    if chars.len() < 8 {
        return;
    }
    let is_strict_de = |cand: &str| {
        dictionary.check(cand)
            || german_neoclassical(cand)
            || terminology(SpellingMode::German, dictionary, lex, cand, false)
    };
    let is_valid_de =
        |cand: &str| is_strict_de(cand) || german_compound(lex, Some(dictionary), cand);

    // 1. Doubled-letter deletions ("Divversität" -> "Diversität", "wennigzellige" -> "wenigzellige",
    //    "Fortbeewegungsparameter" -> "Fortbewegungsparameter", "Oberbegrifffs" -> "Oberbegriffs").
    let mut buf = String::with_capacity(word.len());
    for i in 1..chars.len() {
        if chars[i] == chars[i - 1] {
            buf.clear();
            for (j, &c) in chars.iter().enumerate() {
                if j != i {
                    buf.push(c);
                }
            }
            if !candidates.contains(&buf) && is_valid_de(&buf) {
                candidates.push(buf.clone());
            }
        }
    }

    // 2. Adjacent transpositions ("paälolithische" -> "paläolithische",
    //    "grabugnsbedingt" -> "grabungsbedingt", "Dadaisetn" -> "Dadaisten").
    //    Use `is_strict_de` so synthetic compound splits ("Gabsttäten") cannot block real repairs.
    if chars.len() >= 9 {
        let mut swapped = chars.clone();
        for i in 1..swapped.len() {
            if swapped[i - 1] == swapped[i] {
                continue;
            }
            swapped.swap(i - 1, i);
            let s: String = swapped.iter().collect();
            swapped.swap(i - 1, i);
            if !candidates.contains(&s) && is_strict_de(&s) {
                candidates.push(s);
            }
        }
    }

    // 3. Compound head edits when the modifier is valid.
    if word.starts_with(char::is_uppercase) && chars.len() >= 9 {
        let lower = word.to_lowercase();
        for (i, _) in lower
            .char_indices()
            .rev()
            .filter(|(i, _)| {
                *i >= 3
                    && lower.len() - i >= 5
                    && german_modifier(lex, Some(dictionary), &lower[..*i])
            })
            .take(3)
        {
            let (left, right) = lower.split_at(i);
            super::spelling::spelling_variants(right, |head| {
                if noun(lex, head) {
                    let value = capitalize(&format!("{left}{head}"));
                    let has_triple = value
                        .chars()
                        .collect::<Vec<_>>()
                        .windows(3)
                        .any(|w| w[0] == w[1] && w[1] == w[2]);
                    if !has_triple && !candidates.contains(&value) {
                        candidates.push(value);
                    }
                }
            });
        }
    }

    // 4. Fallback for long German words (10..=24 chars) with NO candidates yet:
    //    check 1-char insertions/substitutions directly against `dictionary.check` or
    //    `german_neoclassical` (fast & avoids synthetic compounds masking Hunspell hits).
    if candidates.is_empty() && (10..=24).contains(&chars.len()) {
        const INS_DE: &[char] = &['e', 'n', 'i', 's', 'r', 'a', 't', 'k', 'd', 'h', 'l', 'u'];
        const SUB_DE: &[char] = &[
            'e', 'n', 'i', 's', 'r', 'a', 't', 'd', 'h', 'u', 'l', 'c', 'g', 'm', 'o', 'k', 'b',
            'f', 'p', 'w', 'z', 'v', 'ä', 'ö', 'ü',
        ];
        let mut trial = String::with_capacity(word.len() + 4);
        for (byte_idx, _) in word.char_indices().skip(1) {
            for &c in INS_DE {
                trial.clear();
                trial.push_str(&word[..byte_idx]);
                trial.push(c);
                trial.push_str(&word[byte_idx..]);
                if dictionary.check(&trial) || german_neoclassical(&trial) {
                    candidates.push(trial.clone());
                    return;
                }
            }
        }
        for (byte_idx, ch) in word.char_indices().skip(1) {
            let next_idx = byte_idx + ch.len_utf8();
            if next_idx >= word.len() {
                continue;
            }
            for &c in SUB_DE {
                if c == ch {
                    continue;
                }
                trial.clear();
                trial.push_str(&word[..byte_idx]);
                trial.push(c);
                trial.push_str(&word[next_idx..]);
                if dictionary.check(&trial) || german_neoclassical(&trial) {
                    candidates.push(trial.clone());
                    return;
                }
            }
        }
    }
}

pub(super) fn terminology(
    mode: SpellingMode,
    dictionary: &Dictionary,
    lex: &Lexicon,
    word: &str,
    hyphen_prefix: bool,
) -> bool {
    let lower = word.to_lowercase();
    if hyphen_prefix
        && matches!(
            lower.as_str(),
            "pre"
                | "post"
                | "non"
                | "multi"
                | "semi"
                | "quasi"
                | "anti"
                | "micro"
                | "macro"
                | "co"
                | "visco"
                | "socio"
                | "inter"
                | "intra"
                | "neuro"
                | "bio"
                | "meta"
                | "fluoro"
                | "hydro"
                | "auto"
                | "ex"
                | "pseudo"
                | "proto"
                | "thermo"
                | "adeno"
                | "electro"
                | "crypto"
                | "geo"
                | "eco"
                | "nano"
                | "meso"
                | "neo"
                | "paleo"
                | "para"
                | "photo"
                | "psycho"
                | "radio"
                | "retro"
                | "spectro"
                | "stereo"
                | "chemo"
                | "cryo"
                | "endo"
                | "exo"
                | "hetero"
                | "homo"
                | "hyper"
                | "hypo"
                | "immuno"
                | "infra"
                | "iso"
                | "mono"
                | "poly"
                | "sub"
                | "supra"
                | "trans"
                | "ultra"
        )
    {
        return true;
    }
    match mode {
        SpellingMode::English => technical_english(word, dictionary, lex),
        SpellingMode::German => {
            let is_cap = word.starts_with(char::is_uppercase);
            let productive_deriv = word.chars().count() >= 8
                && ((is_cap
                    && (["ierung", "ierungen"].iter().any(|suf| {
                        lower.strip_suffix(suf).is_some_and(|stem| {
                            stem.chars().count() >= 3 && dictionary.check(&format!("{stem}ieren"))
                        })
                    }) || [
                        ("barkeit", "bar"),
                        ("barkeiten", "bar"),
                        ("losigkeit", "los"),
                        ("losigkeiten", "los"),
                        ("fähigkeit", "fähig"),
                        ("fähigkeiten", "fähig"),
                    ]
                    .iter()
                    .any(|(suf, adj)| {
                        lower.strip_suffix(suf).is_some_and(|stem| {
                            stem.chars().count() >= 3 && dictionary.check(&format!("{stem}{adj}"))
                        })
                    }) || lower.strip_suffix("ismus").is_some_and(|stem| {
                        stem.chars().count() >= 4
                            && (dictionary.check(&capitalize(stem)) || dictionary.check(stem))
                    }) || ["ität", "itäten"].iter().any(|suf| {
                        lower.strip_suffix(suf).is_some_and(|stem| {
                            stem.chars().count() >= 5
                                && (dictionary.check(stem)
                                    || stem
                                        .strip_suffix("iz")
                                        .is_some_and(|b| dictionary.check(&format!("{b}isch"))))
                        })
                    })))
                    // Productive -isier- nouns (capitalized) and verbs/participles (lowercase).
                    // Reject -isieren typos of -izieren verbs ("praktisieren" -> "praktizieren").
                    || (is_cap
                        && ["isierung", "isierungen"].iter().any(|suf| {
                            lower.strip_suffix(suf).is_some_and(|stem| {
                                stem.chars().count() >= 4
                                    && !dictionary.check(&format!("{stem}izieren"))
                                    && (dictionary.check(&format!("{stem}isch"))
                                        || dictionary.check(&format!("{stem}ie"))
                                        || dictionary.check(&capitalize(stem))
                                        || matches!(stem, "latin" | "ethn"))
                            })
                        }))
                    || (!is_cap
                        && [
                            "isieren",
                            "isiert",
                            "isierte",
                            "isierten",
                            "isierter",
                            "isiertes",
                        ]
                        .iter()
                        .any(|suf| {
                            lower.strip_suffix(suf).is_some_and(|stem| {
                                stem.chars().count() >= 4
                                    && !dictionary.check(&format!("{stem}izieren"))
                                    && (dictionary.check(&format!("{stem}isch"))
                                        || dictionary.check(&format!("{stem}ie"))
                                        || dictionary.check(&capitalize(stem))
                                        || matches!(stem, "latin" | "ethn"))
                            })
                        }))
                    // Productive lowercase -bar / -isch adjectives ("wegwerfbare").
                    // Skip stems that are already lowercase adjectives ("sozial" -> reject "sozialischen").
                    || (!is_cap
                        && ["bare", "baren", "barer", "bares", "barem", "bar"]
                            .iter()
                            .any(|suf| {
                                lower.strip_suffix(suf).is_some_and(|stem| {
                                    stem.chars().count() >= 4
                                        && dictionary.check(&format!("{stem}en"))
                                })
                            }))
                    || (!is_cap
                        && ["ische", "ischen", "ischer", "isches", "ischem", "isch"]
                            .iter()
                            .any(|suf| {
                                lower.strip_suffix(suf).is_some_and(|stem| {
                                    let cap = capitalize(stem);
                                    stem.chars().count() >= 5
                                        && !dictionary.check(stem)
                                        && (dictionary.check(&cap)
                                            || dictionary.check(&format!("{cap}en")))
                                })
                            }))
                    // Separable zu-infinitives ("gleichzukommen", "entgegenzuwirken", "zurechtzukommen").
                    || (!is_cap
                        && word.chars().count() >= 9
                        && lower.rsplit_once("zu").is_some_and(|(pre, verb)| {
                            pre.chars().count() >= 3
                                && verb.chars().count() >= 5
                                && lex
                                    .lookup(verb)
                                    .iter()
                                    .any(|e| e.morph.contains(M::VERB | M::INFINITIVE))
                                && (lex
                                    .lookup(pre)
                                    .iter()
                                    .any(|e| e.morph.intersects(M::ADV | M::ADJ | M::PREP))
                                    || matches!(
                                        pre,
                                        "zusammen"
                                            | "zurück"
                                            | "weiter"
                                            | "wieder"
                                            | "entgegen"
                                            | "zurecht"
                                            | "gleich"
                                            | "heraus"
                                            | "herein"
                                            | "hinauf"
                                            | "hinaus"
                                            | "hinein"
                                            | "hervor"
                                            | "vorbei"
                                            | "voraus"
                                            | "vorher"
                                            | "gegenüber"
                                    ))
                        }))
                    // Productive compound adjectives ("grabungsbedingt", "gesellschaftsbezogenen", "oscarprämierte").
                    || (!is_cap
                        && word.chars().count() >= 10
                        && [
                            "bedingt",
                            "bezogen",
                            "prämiert",
                            "orientiert",
                            "basiert",
                            "gestützt",
                            "gesteuert",
                            "spezifisch",
                        ]
                        .iter()
                        .any(|head| {
                            ["e", "en", "er", "es", "em", ""].iter().any(|end| {
                                lower
                                    .strip_suffix(end)
                                    .and_then(|s| s.strip_suffix(head))
                                    .is_some_and(|left| {
                                        left.chars().count() >= 4
                                            && (left == "oscar"
                                                || german_modifier(lex, Some(dictionary), left))
                                    })
                            })
                        })));
            (hyphen_prefix
                && lower
                    .strip_suffix('s')
                    .is_some_and(|stem| noun(lex, stem) || dictionary.check(&capitalize(stem))))
                || german_neoclassical(word)
                || productive_deriv
        }
        SpellingMode::French => {
            // Productive scientific combining forms, with regular inflection or valid French stem.
            let singular = lower.strip_suffix('s').unwrap_or(&lower);
            const FR_SCI_PREFIXES: &[&str] = &[
                "hydro", "lipo", "oléo", "photo", "thermo", "électro", "chromato", "hétéro",
                "homo", "bio", "géo", "micro", "macro", "méso", "nano", "radio", "neuro", "actino",
                "osmo", "auto", "co", "multi", "poly", "mono", "semi", "quasi", "pseudo", "anti",
                "cyto", "immuno", "paléo", "méta", "proto", "psycho", "socio", "spectro", "stéréo",
                "chrono", "cryo", "ferro", "magnéto", "opto", "piézo", "sismo", "topo", "xéno",
                "inter", "intra", "extra", "ultra", "infra", "supra", "trans", "hyper", "hypo",
                "aéro", "agro", "astro", "atmo", "cardio", "chimio", "démo", "dermato", "éco",
                "ethno", "gastro", "géno", "glacio", "hémo", "hémato", "hélio", "histo", "leuco",
                "litho", "météo", "morpho", "myco", "néo", "néphro", "nitro", "oculo", "oligo",
                "onco", "ortho", "ostéo", "para", "patho", "péri", "pétro", "pharmaco", "phono",
                "phyto", "pneumo", "pyro", "rhéo", "séro", "silico", "somato", "spiro", "strato",
                "télé", "toxo", "tribo", "uro", "vaso", "viro", "zoo", "endo", "exo", "iso",
            ];
            if FR_SCI_PREFIXES.iter().any(|prefix| {
                lower
                    .strip_prefix(prefix)
                    .is_some_and(|tail| tail.chars().count() >= 5 && dictionary.check(tail))
                    || singular.strip_prefix(prefix).is_some_and(|stem| {
                        matches!(
                            stem,
                            "phile"
                                | "philie"
                                | "phobe"
                                | "phobie"
                                | "phobicité"
                                | "statique"
                                | "thermique"
                                | "greffage"
                                | "métrie"
                                | "métrique"
                                | "spectroscopie"
                                | "scopie"
                                | "scopique"
                                | "graphie"
                                | "graphique"
                                | "gramme"
                                | "mécanique"
                                | "dynamique"
                                | "logie"
                                | "logique"
                                | "chimie"
                                | "chimique"
                                | "lyse"
                                | "lytique"
                                | "synthèse"
                                | "électrique"
                                | "genèse"
                                | "génétique"
                                | "génomique"
                                | "génase"
                                | "gène"
                                | "trophie"
                                | "trophe"
                                | "sphère"
                                | "morphe"
                                | "morphie"
                                | "pathie"
                                | "pathique"
                                | "thérapie"
                                | "stase"
                                | "ase"
                                | "ome"
                                | "omique"
                        )
                    })
            }) {
                return true;
            }
            // Biochemical enzyme names ending in -ase/-ases ("uricase", "polymérase")
            // unless an unaccented variant of an existing French word ("synthetase" -> "synthétase").
            if let Some(stem) = singular.strip_suffix("ase")
                && stem.chars().count() >= 4
                && lex.find_accented(&lower).is_none()
                && !lower.starts_with("dehydro")
                && !lower.starts_with("synthet")
                && matches!(
                    singular,
                    "uricase"
                        | "hydrogénase"
                        | "polymérase"
                        | "transférase"
                        | "hydrolase"
                        | "oxydase"
                        | "réductase"
                        | "phosphatase"
                        | "protéase"
                        | "nucléase"
                        | "lipase"
                        | "amylase"
                        | "catalase"
                        | "peroxydase"
                        | "kinase"
                        | "isomérase"
                        | "ligase"
                        | "lyase"
                        | "estérase"
                        | "carboxylase"
                        | "décarboxylase"
                        | "transaminase"
                        | "désaminase"
                        | "méthylase"
                        | "acétylase"
                        | "glycosylase"
                        | "hélicase"
                        | "primase"
                        | "topoisomérase"
                        | "télomérase"
                        | "recombinase"
                        | "intégrase"
                        | "transposase"
                        | "cellulase"
                        | "chitinase"
                        | "pectinase"
                        | "collagénase"
                        | "élastase"
                        | "lactase"
                        | "maltase"
                        | "sucrase"
                        | "invertase"
                )
            {
                return true;
            }
            false
        }
    }
}
