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
    if word.starts_with(char::is_uppercase) && CITATION.is_match(after) {
        return true;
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

/// English scientific & productive derivational morphology validated against the
/// active dialect dictionary (`en-US` or `en-GB`), preventing dialect leakage.
pub(super) fn technical_english(word: &str, dictionary: &Dictionary, lexicon: &Lexicon) -> bool {
    if word.len() < 6 || !word.is_ascii() {
        return false;
    }
    let lower = word.to_ascii_lowercase();
    let stem = lower.strip_suffix('s').unwrap_or(&lower);
    let dialect_sensitive = [
        "isation", "ization", "our", "yse", "yze", "logue", "centre", "meter", "metre", "eled",
        "elled", "eling", "elling",
    ]
    .iter()
    .any(|s| stem.ends_with(s))
        || stem.contains("palaeo")
        || stem.contains("haemo");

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
        "multi", "poly", "mono", "semi", "hemi", "quasi", "pseudo", "anti", "auto", "bio", "cyto",
        "eco", "electro", "geo", "hydro", "hyper", "hypo", "immuno", "iso", "macro", "meso",
        "meta", "micro", "nano", "neo", "neuro", "paleo", "para", "patho", "photo", "phyto",
        "proto", "psycho", "radio", "retro", "socio", "spectro", "stereo", "thermo", "chemo",
        "cryo", "ferro", "magneto", "opto", "piezo", "seismo", "topo", "xeno", "intra", "extra",
        "ultra", "infra", "supra", "sub", "inter", "pre", "post", "trans", "counter",
    ];
    if SCI_PREFIXES.iter().any(|prefix| {
        lower
            .strip_prefix(prefix)
            .is_some_and(|tail| tail.len() >= 4 && dictionary.check(tail))
    }) {
        return true;
    }

    // 2. Productive derivational prefixes with dialect-validated stem
    //    ("unobservable", "desynchronization", "upwelling"), excluding common non-words.
    const DERIV_PREFIXES: &[&str] = &["un", "non", "de", "re", "up", "down"];
    if !matches!(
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
    ) && DERIV_PREFIXES.iter().any(|prefix| {
        lower.strip_prefix(prefix).is_some_and(|tail| {
            tail.len() >= 5
                && dictionary.check(tail)
                && (lexicon.find_word_id(&lower).is_some()
                    || [
                        "able", "ible", "ization", "isation", "ized", "ised", "izing", "ising",
                        "ity", "ness", "ing", "ed", "al",
                    ]
                    .iter()
                    .any(|s| tail.ends_with(s)))
        })
    }) {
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

    if dialect_sensitive {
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
fn german_modifier(lex: &Lexicon, left: &str) -> bool {
    // An obsolete dative singular in -e is not a productive combining form.
    let nominal = |s: &str| {
        s.chars().count() >= 4
            && lex
                .lookup(&capitalize(s))
                .iter()
                .any(|e| e.morph.contains(M::NOUN | M::NOMINATIVE))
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
    DE_SCI_PREFIXES.iter().any(|prefix| {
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
    }) || matches!(lower.as_str(), "archäen" | "archaeen")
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

pub(super) fn german_compound(lex: &Lexicon, word: &str) -> bool {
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
            && german_modifier(lex, left)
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

/// Correct only the head of a putative compound. Bound the number of
/// splits and demand a complete noun in the lexicon after a single edit.
pub(super) fn compound_candidates(lex: &Lexicon, word: &str, candidates: &mut Vec<String>) {
    if !word.starts_with(char::is_uppercase) || word.len() < 9 {
        return;
    }
    let lower = word.to_lowercase();
    for (i, _) in lower
        .char_indices()
        .rev()
        .filter(|(i, _)| *i >= 3 && lower.len() - i >= 5 && german_modifier(lex, &lower[..*i]))
        .take(3)
    {
        let (left, right) = lower.split_at(i);
        super::spelling::spelling_variants(right, |head| {
            if noun(lex, head) {
                let value = capitalize(&format!("{left}{head}"));
                if !candidates.contains(&value) {
                    candidates.push(value);
                }
            }
        });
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
        )
    {
        return true;
    }
    match mode {
        SpellingMode::English => technical_english(word, dictionary, lex),
        SpellingMode::German => {
            (hyphen_prefix && lower.strip_suffix('s').is_some_and(|stem| noun(lex, stem)))
                || german_neoclassical(word)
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
