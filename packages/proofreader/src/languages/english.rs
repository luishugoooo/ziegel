//! In-house English grammar, usage, and style linters built on `Document`,
//! `Lexicon`, and `MorphTag`.

use crate::doc::{Document, Token, TokenKind};
use crate::expr::{Linter, for_each_sentence, match_case};
use crate::lexicon::Lexicon;
use crate::morph::MorphTag;
use crate::{Finding, Kind};
use unicode_normalization::UnicodeNormalization;

pub(super) fn linters() -> Vec<Box<dyn Linter>> {
    vec![
        Box::new(ArticleLinter),
        Box::new(SubjectVerbLinter),
        Box::new(VerbFormLinter),
        Box::new(ConfusableLinter),
        Box::new(StyleLinter),
    ]
}

// ---------------------------------------------------------------------------
// 1. Phonetic a / an article linter
// ---------------------------------------------------------------------------

struct ArticleLinter;

fn is_vowel_letter_name(c: char) -> bool {
    matches!(
        c.to_ascii_uppercase(),
        'A' | 'E' | 'F' | 'H' | 'I' | 'L' | 'M' | 'N' | 'O' | 'R' | 'S' | 'X'
    )
}

fn vowel_sound(word: &str) -> Option<bool> {
    // Pronunciation of a hyphenated compound ("US-based", "X-ray", "U-turn",
    // "F-test", "t-test", "y-axis") is determined by its leading component.
    let head = word.split('-').next().unwrap_or(word);
    let first = head.chars().next()?;

    // Standalone single ASCII letters ("a U.S. survey", "an F grade") and
    // single-letter hyphen prefixes ("a U-turn", "an X-ray", "an x-axis",
    // "a y-axis", "an R-squared") are spoken by their letter name.
    if head.len() == 1 && first.is_ascii_alphabetic() {
        return Some(is_vowel_letter_name(first));
    }

    // Alphanumeric technical tokens / chemical formulas ("an F1 score", "an H2O
    // molecule", "a CO2 sensor", "an x86 CPU", "an MP3 file") are spoken by
    // their initial letter name when single-letter+digit or all-uppercase letters.
    if head.chars().any(|c| c.is_ascii_digit()) {
        let mut chars = head.chars();
        let first_char = chars.next()?;
        let second_is_digit = chars.next().is_some_and(|c| c.is_ascii_digit());
        if first_char.is_ascii_alphabetic()
            && (second_is_digit
                || head
                    .chars()
                    .filter(|c| c.is_ascii_alphabetic())
                    .all(|c| c.is_ascii_uppercase()))
        {
            return Some(is_vowel_letter_name(first_char));
        }
        return None;
    }

    let stem = head
        .strip_suffix("'s")
        .or_else(|| head.strip_suffix("’s"))
        .unwrap_or(head);
    let acro = stem
        .strip_suffix('s')
        .filter(|s| s.len() >= 2 && s.chars().all(|c| c.is_ascii_uppercase()))
        .unwrap_or(stem);

    // Mixed-case initialisms / technical symbols (internal uppercase after index 0).
    let has_internal_upper = acro.chars().skip(1).any(|c| c.is_ascii_uppercase());
    if has_internal_upper && !acro.chars().all(|c| c.is_ascii_uppercase()) {
        return match acro {
            "MSc" | "fMRI" | "mRNA" | "sRNA" | "rRNA" | "miRNA" | "siRNA" | "iOS" | "iPhone"
            | "iPad" | "eBay" | "ePub" => Some(is_vowel_letter_name(first)),
            "PhD" | "BSc" | "tRNA" | "dNTP" | "cDNA" | "gDNA" | "pH" | "macOS" | "LaTeX"
            | "BibTeX" | "JavaScript" | "TypeScript" | "GitHub" | "PostgreSQL" | "MySQL" => {
                Some(false)
            }
            _ => None,
        };
    }

    if acro.len() >= 2 && acro.chars().all(|c| c.is_ascii_uppercase()) {
        return match acro {
            "NASA" | "NATO" | "UNESCO" | "UNICEF" | "JSON" | "GUI" | "WIFI" | "RAM" | "ROM"
            | "SIM" | "PIN" | "CAD" | "CAM" | "DAG" | "MAC" | "LASER" | "RADAR" | "SCOWL"
            | "COBOL" | "FORTRAN" | "POSIX" | "YAML" | "TOML" | "WASM" | "SARS" | "MERS"
            | "MANOVA" | "LASSO" | "GARCH" | "BERT" | "CUDA" | "FIFO" | "LIFO" | "DOM" | "REST"
            | "SOAP" | "MIME" | "SAAS" | "PAAS" | "IAAS" | "FEMA" | "FIFA" | "FOIA" | "GAAP"
            | "HIPAA" | "MODEM" | "MOOC" | "PISA" | "SCUBA" | "SHAP" | "SONAR" | "STEM"
            | "SWOT" | "VAR" => Some(false),
            "AIDS" | "ANSI" | "ASCII" | "ANOVA" | "ARIMA" | "ARMA" | "EFTA" | "ELISA" | "EMBO"
            | "ERIC" | "OPEC" | "OSHA" | "OWL" => Some(true),
            "US" | "USA" | "UK" | "EU" | "UN" | "OLS" | "GLS" | "GMM" | "MLE" | "IV" | "ATE"
            | "ATT" | "ITT" | "LATE" | "RDD" | "DID" | "PCA" | "SVD" | "SVM" | "CNN" | "RNN"
            | "GAN" | "VAE" | "GPT" | "AI" | "ML" | "DL" | "RL" | "IT" | "HR" | "PR" | "IR"
            | "MRI" | "FBI" | "CIA" | "NSA" | "FDA" | "EPA" | "SEC" | "NIH" | "NSF" | "ERC"
            | "DFG" | "OECD" | "WHO" | "WTO" | "IMF" | "NGO" | "GDP" | "GNP" | "CPI" | "CEO"
            | "CFO" | "CTO" | "MD" | "MS" | "MA" | "BA" | "BS" | "JD" | "MBA" | "HTML" | "XML"
            | "CSS" | "URL" | "URI" | "USB" | "PDF" | "PNG" | "SVG" | "CSV" | "TSV" | "HTTP"
            | "HTTPS" | "SSH" | "SQL" | "SSL" | "TLS" | "TCP" | "UDP" | "DNS" | "FTP" | "SFTP"
            | "RPC" | "IPC" | "RFC" | "ISO" | "IEEE" | "ACM" | "CPU" | "GPU" | "TPU" | "API"
            | "CLI" | "SDK" | "LLM" | "NLP" | "UI" | "UX" | "OS" | "ID" | "IP" | "IO" | "DNA"
            | "RNA" | "HIV" | "EEG" | "ECG" | "EKG" | "CT" | "PET" | "FPGA" | "FST" | "NFC"
            | "NFD" | "SD" | "SE" | "CI" | "OR" | "RR" | "AUC" | "ROC" | "RMSE" | "MAE" | "MSE"
            | "AIC" | "BIC" | "VIF" | "ICC" | "CFA" | "EFA" | "SEM" | "IRT" | "RCT" | "HRV"
            | "BMI" | "ICU" | "ER" | "VR" | "AR" | "XR" | "EV" | "LED" | "LCD" | "OLED" | "HDD"
            | "SSD" | "RAID" | "UTF" | "UUID" | "GUID" | "JWT" | "AES" | "RSA" | "SHA" => {
                Some(is_vowel_letter_name(first))
            }
            _ if !acro
                .chars()
                .any(|c| matches!(c, 'A' | 'E' | 'I' | 'O' | 'U' | 'Y')) =>
            {
                Some(is_vowel_letter_name(first))
            }
            _ => None,
        };
    }

    let lower = head.to_lowercase();
    if lower.starts_with("herb") || lower.starts_with("historic") || lower.starts_with("homage") {
        return None;
    }
    if ["hour", "honest", "honor", "honour", "heir"]
        .iter()
        .any(|p| lower.starts_with(p))
    {
        return Some(true);
    }
    if [
        "unidir", "unimod", "unanim", "uni", "use", "user", "usual", "utility", "utili", "euro",
        "ewe", "eul", "euph", "ubiq", "uran", "urin", "urol", "usurp", "utens", "uter", "utop",
        "uvul", "one", "once", "ukulele",
    ]
    .iter()
    .any(|p| lower.starts_with(p))
        && (lower.starts_with("unidir")
            || lower.starts_with("unimod")
            || ![
                "unin", "unim", "unid", "unint", "uninv", "unir", "uniss", "unill", "unusual",
                "onero",
            ]
            .iter()
            .any(|p| lower.starts_with(p)))
    {
        return Some(false);
    }
    let base_first = lower.nfd().next()?;
    Some(matches!(
        base_first,
        'a' | 'e' | 'i' | 'o' | 'u' | 'æ' | 'œ'
    ))
}

impl Linter for ArticleLinter {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        for_each_sentence(doc, |_, tokens| {
            for (i, pair) in tokens.windows(2).enumerate() {
                let (a, b) = (&pair[0], &pair[1]);
                if !a.is_word() || !b.is_word() {
                    continue;
                }
                if !matches!(a.text.as_str(), "a" | "an" | "A" | "An") {
                    continue;
                }
                // Capital "A" used as a variable, label, grade, or DNA base
                // ("where A is regressed on B", "both A and not-B", "system A or system B")
                // is not an indefinite article.
                if a.text == "A"
                    && (matches!(
                        b.lower.as_str(),
                        "and" | "or" | "is" | "was" | "has" | "to" | "vs" | "versus"
                    ) || (i > 0
                        && !matches!(
                            tokens[i - 1].text.as_str(),
                            "\"" | "“" | "'" | "‘" | "(" | "[" | ":" | "—" | "–"
                        )))
                {
                    continue;
                }
                if !doc.gap_between(a, b).chars().all(char::is_whitespace) {
                    continue;
                }
                if let Some(vowel) = vowel_sound(&b.text) {
                    let wanted = if vowel { "an" } else { "a" };
                    if !a.text.eq_ignore_ascii_case(wanted) {
                        out.push(Finding::new(
                            a.range.clone(),
                            "en.article",
                            Kind::Grammar,
                            "Choose the article by the sound that follows it.",
                            vec![match_case(&a.text, wanted)],
                        ));
                    }
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// 2. Subject–verb agreement (pronouns, NPs + PP skipping, existential there)
// ---------------------------------------------------------------------------

struct SubjectVerbLinter;

#[derive(Clone, Copy, PartialEq, Eq)]
enum SubjectNum {
    FirstSing, // I
    ThirdSing, // he/she/it / singular NP
    Plural,    // you/we/they / plural NP
}

fn is_clause_start(tokens: &[Token], idx: usize) -> bool {
    if idx == 0 {
        return true;
    }
    let prev = &tokens[idx - 1];
    if matches!(prev.text.as_str(), ";" | ":" | "—" | "–") {
        return true;
    }
    if prev.is_word()
        && matches!(
            prev.lower.as_str(),
            "but"
                | "yet"
                | "so"
                | "because"
                | "although"
                | "though"
                | "while"
                | "since"
                | "when"
                | "where"
                | "whereas"
                | "if"
                | "unless"
                | "that"
                | "whether"
        )
    {
        return true;
    }
    // Only treat `and` as starting a new clause when preceded by a comma (", and the editors...")
    // AND not closing an Oxford-comma list ("stars, planets, and the moon are...",
    // "al-Khwarizmi, Mondino de Luzzi, and the theorem are...")!
    if prev.is_word() && prev.lower == "and" && idx >= 2 && tokens[idx - 2].is_punct(",") {
        let in_list = idx >= 3
            && tokens[idx - 3].is_word()
            && (tokens[idx - 3].is_capitalized
                || tokens[idx - 3].has_entry(MorphTag::NOUN)
                || tokens[idx - 3].has_entry(MorphTag::PROPER_NOUN))
            && tokens[..idx - 2].iter().rev().take(8).any(|t| {
                t.is_punct(",")
                    || matches!(
                        t.lower.as_str(),
                        "of" | "in" | "between" | "among" | "with" | "for" | "from"
                    )
            });
        if !in_list {
            return true;
        }
    }
    if prev.is_punct(",") && idx >= 2 {
        // After an introductory clause or adverbial phrase: "Although X, the team ..."
        return true;
    }
    false
}

fn is_mandative_or_modal_context(tokens: &[Token], subj_idx: usize) -> bool {
    if subj_idx == 0 {
        return false;
    }
    let prev = &tokens[subj_idx - 1];
    if prev.has(MorphTag::MODAL) {
        return true;
    }
    if matches!(
        prev.lower.as_str(),
        "that" | "if" | "lest" | "whether" | "does" | "did" | "do"
    ) {
        // Check if preceded by a mandative verb ("require that he go/submit").
        if prev.lower == "that" && subj_idx >= 2 {
            let before = tokens[subj_idx - 2].lower.as_str();
            if matches!(
                before,
                "require"
                    | "requires"
                    | "required"
                    | "insist"
                    | "insists"
                    | "insisted"
                    | "suggest"
                    | "suggests"
                    | "suggested"
                    | "recommend"
                    | "recommends"
                    | "recommended"
                    | "demand"
                    | "demands"
                    | "demanded"
                    | "request"
                    | "requests"
                    | "requested"
                    | "propose"
                    | "proposes"
                    | "proposed"
                    | "ask"
                    | "asks"
                    | "asked"
                    | "essential"
                    | "important"
                    | "vital"
                    | "necessary"
            ) {
                return true;
            }
        }
        if matches!(prev.lower.as_str(), "does" | "did" | "do" | "lest") {
            return true;
        }
    }
    false
}

fn is_perception_or_causative_object(tokens: &[Token], subj_idx: usize) -> bool {
    // Guard "I saw it work", "We made it run", "let it fail", "helped them build".
    if subj_idx == 0 {
        return false;
    }
    matches!(
        tokens[subj_idx - 1].lower.as_str(),
        "saw"
            | "see"
            | "seen"
            | "watch"
            | "watched"
            | "heard"
            | "hear"
            | "made"
            | "make"
            | "let"
            | "help"
            | "helped"
            | "helps"
            | "had"
            | "have"
    )
}

fn is_preposition(tok: &Token) -> bool {
    tok.is_word()
        && matches!(
            tok.lower.as_str(),
            "of" | "in"
                | "on"
                | "at"
                | "for"
                | "from"
                | "with"
                | "by"
                | "to"
                | "about"
                | "between"
                | "among"
                | "under"
                | "over"
                | "during"
                | "through"
                | "across"
                | "near"
                | "within"
                | "without"
                | "after"
                | "before"
                | "behind"
                | "around"
                | "against"
                | "into"
        )
}

/// Skip a prepositional phrase starting at `idx`, returning the token index right after it.
fn skip_pp(tokens: &[Token], mut idx: usize) -> usize {
    if idx >= tokens.len() || !is_preposition(&tokens[idx]) {
        return idx;
    }
    // Do not treat an infinitive marker ("to communicate", "to synchronize", "to mature")
    // as a prepositional phrase.
    if tokens[idx].lower == "to"
        && tokens.get(idx + 1).is_some_and(|n| {
            n.is_word()
                && !n.has(MorphTag::DET)
                && n.has_entry(MorphTag::VERB | MorphTag::BASE_FORM)
        })
    {
        return idx;
    }
    idx += 1;
    // Optional determiner / quantifier / possessive
    if idx < tokens.len()
        && tokens[idx].is_word()
        && (tokens[idx].has(MorphTag::DET)
            || matches!(
                tokens[idx].lower.as_str(),
                "the"
                    | "a"
                    | "an"
                    | "this"
                    | "that"
                    | "these"
                    | "those"
                    | "my"
                    | "our"
                    | "their"
                    | "his"
                    | "her"
                    | "its"
                    | "all"
                    | "both"
                    | "each"
                    | "every"
                    | "several"
                    | "many"
                    | "some"
                    | "any"
                    | "no"
            ))
    {
        idx += 1;
    }
    // Consume numbers, adjectives, and noun modifiers up to the head noun (max 5 tokens)
    let mut consumed = 0;
    let mut saw_noun = false;
    while idx < tokens.len() && consumed < 5 {
        let t = &tokens[idx];
        // A lowercase modal ("may", "can", "will", "would", "could", "should", "must", "might")
        // never belongs inside a prepositional phrase ("an infected individual in group may pass").
        if t.is_word()
            && (t.has(MorphTag::MODAL) || (!t.is_capitalized && t.has_entry(MorphTag::MODAL)))
        {
            break;
        }
        // Possessive modifier inside a PP ("of today's man"): advance without ending the NP.
        if t.is_word() && (t.lower.ends_with("'s") || t.lower.ends_with("s'")) {
            idx += 1;
            consumed += 1;
            continue;
        }
        // Once we have seen the PP's head noun (e.g., "appendix", "section"), stop if the next
        // token is a finite verb followed by a determiner/object ("in the appendix lists all..."),
        // but keep scanning through pre-nominal noun/adjective modifiers ("first model organisms",
        // "first direct images").
        if saw_noun
            && t.is_word()
            && (t.has_entry(MorphTag::VERB | MorphTag::FINITE | MorphTag::PRESENT)
                || t.has_entry(MorphTag::VERB | MorphTag::PAST)
                || t.has_entry(MorphTag::VERB | MorphTag::BASE_FORM))
            && !((t.has_entry(MorphTag::NOUN) || t.has_entry(MorphTag::ADJ))
                && !is_definite_finite_verb(t)
                && !t.has_entry(MorphTag::VERB | MorphTag::THIRD | MorphTag::SINGULAR)
                && tokens.get(idx + 1).is_some_and(|n| {
                    n.is_word()
                        && !n.has(MorphTag::DET)
                        && (n.has_entry(MorphTag::NOUN) || n.has_entry(MorphTag::ADJ))
                }))
        {
            break;
        }
        if t.kind == TokenKind::Number
            || (t.is_word()
                && (t.has_entry(MorphTag::ADJ)
                    || t.has_entry(MorphTag::NOUN)
                    || t.has_entry(MorphTag::PROPER_NOUN)
                    || t.has_entry(MorphTag::PAST_PART)
                    || t.has_entry(MorphTag::PRES_PART))
                && !is_definite_finite_verb(t))
        {
            let is_ordinal_or_quant = matches!(
                t.lower.as_str(),
                "first"
                    | "second"
                    | "third"
                    | "fourth"
                    | "fifth"
                    | "last"
                    | "next"
                    | "only"
                    | "main"
                    | "major"
                    | "key"
                    | "most"
                    | "best"
                    | "worst"
                    | "other"
                    | "few"
                    | "many"
                    | "several"
            );
            if t.is_word()
                && !is_ordinal_or_quant
                && (t.has_entry(MorphTag::NOUN) || t.has_entry(MorphTag::PROPER_NOUN))
            {
                saw_noun = true;
            }
            idx += 1;
            consumed += 1;
        } else {
            break;
        }
    }
    idx
}

fn is_clausal_complement_verb(lower: &str) -> bool {
    matches!(
        lower,
        "say"
            | "says"
            | "state"
            | "states"
            | "show"
            | "shows"
            | "suggest"
            | "suggests"
            | "indicate"
            | "indicates"
            | "reveal"
            | "reveals"
            | "demonstrate"
            | "demonstrates"
            | "prove"
            | "proves"
            | "confirm"
            | "confirms"
            | "imply"
            | "implies"
            | "mean"
            | "means"
            | "argue"
            | "argues"
            | "claim"
            | "claims"
            | "find"
            | "finds"
            | "believe"
            | "believes"
            | "think"
            | "thinks"
            | "know"
            | "knows"
            | "assume"
            | "assumes"
            | "ensure"
            | "ensures"
            | "note"
            | "notes"
            | "report"
            | "reports"
            | "explain"
            | "explains"
            | "hold"
            | "holds"
            | "require"
            | "requires"
            | "insist"
            | "insists"
            | "demand"
            | "demands"
            | "recommend"
            | "recommends"
            | "propose"
            | "proposes"
            | "expect"
            | "expects"
            | "predict"
            | "predicts"
            | "observe"
            | "observes"
            | "conclude"
            | "concludes"
            | "verify"
            | "verifies"
            | "establish"
            | "establishes"
            | "maintain"
            | "maintains"
            | "assert"
            | "asserts"
            | "contend"
            | "contends"
            | "doubt"
            | "doubts"
            | "hope"
            | "hopes"
            | "feel"
            | "feels"
            | "see"
            | "sees"
            | "hear"
            | "hears"
            | "learn"
            | "learns"
            | "notice"
            | "notices"
            | "realize"
            | "realizes"
            | "realise"
            | "realises"
            | "understand"
            | "understands"
            | "remember"
            | "remembers"
            | "discover"
            | "discovers"
            | "suspect"
            | "suspects"
            | "suppose"
            | "supposes"
            | "imagine"
            | "imagines"
            | "admit"
            | "admits"
            | "agree"
            | "agrees"
            | "deny"
            | "denies"
            | "warn"
            | "warns"
            | "promise"
            | "promises"
            | "write"
            | "writes"
    )
}

/// True when a noun-capable token is followed by a relative clause ("a group difference
/// that is confirmed", "a regression model that predicts", "a survey question which asks",
/// "a group difference that we observed") rather than acting as a transitive verb.
fn starts_relative_clause_after_noun(tokens: &[Token], noun_tok: &Token, rel_idx: usize) -> bool {
    if !noun_tok.has_entry(MorphTag::NOUN) {
        return false;
    }
    let Some(rel) = tokens.get(rel_idx) else {
        return false;
    };
    if !rel.is_word() {
        return false;
    }
    if matches!(
        rel.lower.as_str(),
        "which" | "who" | "whom" | "whose" | "where" | "when"
    ) {
        return true;
    }
    if rel.lower == "that" {
        let Some(after) = tokens.get(rel_idx + 1) else {
            return false;
        };
        if !after.is_word() {
            return false;
        }
        let after_is_verb = is_definite_finite_verb(after)
            || after.has(MorphTag::MODAL)
            || after.has_entry(MorphTag::VERB | MorphTag::FINITE | MorphTag::PRESENT)
            || after.has_entry(MorphTag::VERB | MorphTag::PAST)
            || (after.has_entry(MorphTag::ADV)
                && tokens
                    .get(rel_idx + 2)
                    .is_some_and(|v| v.has_entry(MorphTag::VERB) || v.has(MorphTag::MODAL)));
        if after_is_verb {
            return true;
        }
        if !is_clausal_complement_verb(&noun_tok.lower)
            && (after.has(MorphTag::DET)
                || after.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                || after.has_entry(MorphTag::PROPER_NOUN)
                || matches!(
                    after.lower.as_str(),
                    "i" | "we" | "you" | "he" | "she" | "it" | "they" | "one" | "there"
                ))
        {
            return true;
        }
    }
    false
}

fn is_definite_finite_verb(tok: &Token) -> bool {
    if !tok.is_word() {
        return false;
    }
    if matches!(
        tok.lower.as_str(),
        "is" | "are"
            | "am"
            | "was"
            | "were"
            | "has"
            | "have"
            | "don't"
            | "doesn't"
            | "isn't"
            | "aren't"
            | "wasn't"
            | "weren't"
            | "hasn't"
            | "haven't"
    ) {
        return true;
    }
    let has_verb = tok.has_entry(MorphTag::VERB | MorphTag::FINITE | MorphTag::PRESENT)
        || tok.has_entry(MorphTag::VERB | MorphTag::BASE_FORM);
    let has_noun_or_adj = tok.has_entry(MorphTag::NOUN) || tok.has_entry(MorphTag::ADJ);
    has_verb && !has_noun_or_adj
}

fn synthesize_en_verb(lex: &Lexicon, verb: &Token, target_singular: bool) -> Option<String> {
    let w = verb.lower.as_str();
    match w {
        "is" | "are" | "am" => {
            return Some(if target_singular { "is" } else { "are" }.to_owned());
        }
        "was" | "were" => {
            return Some(if target_singular { "was" } else { "were" }.to_owned());
        }
        "has" | "have" => {
            return Some(if target_singular { "has" } else { "have" }.to_owned());
        }
        "don't" | "doesn't" => {
            let apo = if verb.text.contains('’') {
                "’"
            } else {
                "'"
            };
            return Some(format!(
                "{}{}t",
                if target_singular { "doesn" } else { "don" },
                apo
            ));
        }
        "isn't" | "aren't" => {
            let apo = if verb.text.contains('’') {
                "’"
            } else {
                "'"
            };
            return Some(format!(
                "{}{}t",
                if target_singular { "isn" } else { "aren" },
                apo
            ));
        }
        "wasn't" | "weren't" => {
            let apo = if verb.text.contains('’') {
                "’"
            } else {
                "'"
            };
            return Some(format!(
                "{}{}t",
                if target_singular { "wasn" } else { "weren" },
                apo
            ));
        }
        "hasn't" | "haven't" => {
            let apo = if verb.text.contains('’') {
                "’"
            } else {
                "'"
            };
            return Some(format!(
                "{}{}t",
                if target_singular { "hasn" } else { "haven" },
                apo
            ));
        }
        _ => {}
    }

    if target_singular {
        // Expect VBZ (3rd singular present) when token is VBP/VB and NOT past tense VBD.
        if (verb.has_entry(MorphTag::VERB | MorphTag::FINITE | MorphTag::PRESENT)
            || verb.has_entry(MorphTag::VERB | MorphTag::BASE_FORM))
            && !verb.has_entry(MorphTag::THIRD | MorphTag::SINGULAR)
            && !verb.has_entry(MorphTag::PAST)
            && w != "be"
            && let Some(lid) = verb.lemma_matching(MorphTag::VERB)
            && let Some(vbz) = lex.inflect(
                lid,
                MorphTag::VERB
                    | MorphTag::FINITE
                    | MorphTag::PRESENT
                    | MorphTag::THIRD
                    | MorphTag::SINGULAR,
                MorphTag::EMPTY,
            )
            && vbz != w
        {
            return Some(vbz.to_owned());
        }
    } else {
        // Expect VBP / base form when token is VBZ.
        if verb.has_entry(MorphTag::VERB | MorphTag::THIRD | MorphTag::SINGULAR)
            && !verb.has_entry(MorphTag::PAST)
            && let Some(lid) =
                verb.lemma_matching(MorphTag::VERB | MorphTag::THIRD | MorphTag::SINGULAR)
        {
            let lemma = lex.lemma_str(lid);
            if lemma != w && !lemma.is_empty() {
                return Some(lemma.to_owned());
            }
        }
    }
    None
}

fn check_verb_agreement(
    doc: &Document<'_>,
    subject_label: &str,
    subj_num: SubjectNum,
    verb: &Token,
    out: &mut Vec<Finding>,
) {
    if !verb.is_word() {
        return;
    }
    let w = verb.lower.as_str();
    let wanted = match subj_num {
        SubjectNum::FirstSing => match w {
            "am" | "was" | "were" => None,
            "is" | "are" => Some("am".to_owned()),
            "has" => Some("have".to_owned()),
            "doesn't" => Some(format!(
                "don{}t",
                if verb.text.contains('’') {
                    "’"
                } else {
                    "'"
                }
            )),
            _ => synthesize_en_verb(doc.lexicon, verb, false),
        },
        SubjectNum::ThirdSing => {
            if w == "were" {
                Some("was".to_owned())
            } else {
                synthesize_en_verb(doc.lexicon, verb, true)
            }
        }
        SubjectNum::Plural => {
            if w == "was" {
                Some("were".to_owned())
            } else {
                synthesize_en_verb(doc.lexicon, verb, false)
            }
        }
    };
    if let Some(fix) = wanted
        && !fix.eq_ignore_ascii_case(&verb.text)
    {
        out.push(Finding::new(
            verb.range.clone(),
            "en.subject-verb",
            Kind::Grammar,
            format!("Check verb agreement with “{subject_label}”."),
            vec![match_case(&verb.text, &fix)],
        ));
    }
}

impl Linter for SubjectVerbLinter {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        for_each_sentence(doc, |_, tokens| {
            // A. Pronoun subjects (optionally with 1 intervening adverb like "she also need", "he always go")
            for i in 0..tokens.len().saturating_sub(1) {
                let subj = &tokens[i];
                if !subj.is_word() {
                    continue;
                }
                if is_mandative_or_modal_context(tokens, i)
                    || is_perception_or_causative_object(tokens, i)
                {
                    continue;
                }
                let subj_num = match subj.lower.as_str() {
                    "i" => SubjectNum::FirstSing,
                    "he" | "she" => SubjectNum::ThirdSing,
                    "it" if is_clause_start(tokens, i) => SubjectNum::ThirdSing,
                    "we" | "you" | "they" => SubjectNum::Plural,
                    _ => continue,
                };
                let mut v_idx = i + 1;
                if tokens.get(v_idx).is_some_and(|t| {
                    matches!(
                        t.lower.as_str(),
                        "also"
                            | "always"
                            | "often"
                            | "never"
                            | "usually"
                            | "still"
                            | "rarely"
                            | "seldom"
                            | "frequently"
                            | "already"
                    )
                }) {
                    v_idx += 1;
                }
                let Some(verb) = tokens.get(v_idx) else {
                    continue;
                };
                if !verb.is_word() {
                    continue;
                }
                // Guard "you/we/they + modal" or "she + adverb" (allow VBZ forms like "needs"
                // that also carry an archaic ADV tag in WordNet unless followed by "must").
                if verb.has(MorphTag::MODAL)
                    || (verb.has(MorphTag::ADV)
                        && (!verb.has_entry(MorphTag::VERB | MorphTag::THIRD | MorphTag::SINGULAR)
                            || tokens.get(v_idx + 1).is_some_and(|n| n.lower == "must")))
                {
                    continue;
                }
                // Guard inverted/relative objects: "the book she read" (VBD/VBN)
                if verb.has_entry(MorphTag::PAST) && !matches!(verb.lower.as_str(), "was" | "were")
                {
                    continue;
                }
                // Guard bare "be" subjunctive or infinitive
                if verb.lower == "be" {
                    continue;
                }
                // Guard "I/we/they + was" -> allowed for I ("I was"), flagged for we/they/you.
                if subj_num == SubjectNum::FirstSing && verb.lower == "was" {
                    continue;
                }
                // Guard "if he were" subjunctive
                if subj_num == SubjectNum::ThirdSing
                    && verb.lower == "were"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "if" | "wish" | "as" | "though"
                    )
                {
                    continue;
                }
                // Guard "he/she/it + verb" where the token is primarily a noun/adj after object pronoun
                if i > 0 && tokens[i - 1].has(MorphTag::PREP) {
                    continue;
                }
                check_verb_agreement(doc, &subj.text, subj_num, verb, out);
            }

            // B. Quantifier / Noun-phrase subjects (with optional prepositional phrase skipping)
            for i in 0..tokens.len().saturating_sub(1) {
                if !is_clause_start(tokens, i) {
                    continue;
                }
                let first = &tokens[i];
                if !first.is_word() {
                    continue;
                }
                let fl = first.lower.as_str();

                // Case B1: "Each of the <NNS> <verb>" / "One of the <NNS> <verb>"
                if matches!(fl, "each" | "one" | "either" | "neither")
                    && tokens.get(i + 1).is_some_and(|t| t.lower == "of")
                {
                    let mut v_idx = skip_pp(tokens, i + 1);
                    // Allow one nested PP: "One of the sensors in the lab were..."
                    if v_idx < tokens.len() && is_preposition(&tokens[v_idx]) {
                        v_idx = skip_pp(tokens, v_idx);
                    }
                    if let Some(verb) = tokens.get(v_idx)
                        && verb.is_word()
                        && !verb.has(MorphTag::MODAL)
                        && !((verb.has_entry(MorphTag::NOUN) || verb.has_entry(MorphTag::ADJ))
                            && !is_definite_finite_verb(verb)
                            && tokens.get(v_idx + 1).is_some_and(|n| {
                                n.is_word()
                                    && (n.has_entry(MorphTag::NOUN) || n.has_entry(MorphTag::ADJ))
                            }))
                    {
                        check_verb_agreement(doc, &first.text, SubjectNum::ThirdSing, verb, out);
                    }
                    continue;
                }

                // Guard mandative subjunctive with NP subjects ("requires that the jury ignore...").
                if is_mandative_or_modal_context(tokens, i) {
                    continue;
                }

                // Case B2: "Neither <NN> <verb>" / "Each <NN> <verb>" / "Every <NN> <verb>"
                // Case B3: "(The|This|That|These|Those|A|An|My|Our|Their|His|Her|Its|Several|Many|Both) [modifiers] <head_noun> [PP] <verb>"
                // Guard subordinating conjunction "that" ("so that the changes are...", "meant that
                // the discussions were...", "and that trials are..."): never treat complementizer
                // "that" as a singular demonstrative determiner!
                if fl == "that" {
                    let prev_subord = i > 0
                        && (matches!(
                            tokens[i - 1].lower.as_str(),
                            "so" | "and"
                                | "or"
                                | "given"
                                | "assuming"
                                | "provided"
                                | "except"
                                | "in"
                                | "now"
                        ) || tokens[i - 1].has_entry(MorphTag::VERB));
                    let next_starts_clause = tokens.get(i + 1).is_some_and(|n| {
                        n.is_word()
                            && (n.has(MorphTag::DET)
                                || matches!(
                                    n.lower.as_str(),
                                    "the"
                                        | "a"
                                        | "an"
                                        | "these"
                                        | "those"
                                        | "my"
                                        | "our"
                                        | "their"
                                        | "his"
                                        | "her"
                                        | "its"
                                        | "all"
                                        | "both"
                                        | "some"
                                        | "many"
                                        | "several"
                                        | "no"
                                        | "i"
                                        | "we"
                                        | "you"
                                        | "they"
                                        | "he"
                                        | "she"
                                        | "it"
                                        | "there"
                                )
                                || (n.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                                    && !n.has_entry(MorphTag::NOUN | MorphTag::SINGULAR)))
                    });
                    if prev_subord || next_starts_clause {
                        continue;
                    }
                }
                let det_forced_num = match fl {
                    "each" | "every" | "neither" | "either" | "this" | "a" | "an" => {
                        Some(SubjectNum::ThirdSing)
                    }
                    "these" | "those" | "several" | "many" | "both" | "most" | "all" | "some"
                    | "two" | "three" | "four" | "five" | "six" | "seven" | "eight" | "nine"
                    | "ten" => {
                        // Only force plural when head noun is unambiguously plural (not "most water is", "all work is").
                        if matches!(fl, "these" | "those" | "several" | "many" | "both") {
                            Some(SubjectNum::Plural)
                        } else {
                            None
                        }
                    }
                    // Leave "that" unforced so subordinating conjunction "that [adj...] <plural noun>"
                    // ("that unobservable mental processes were...") takes the head noun's number.
                    "the" | "that" | "my" | "our" | "their" | "his" | "her" | "its" => None,
                    _ => continue,
                };

                // Guard "Neither X nor Y ..." / "Either X or Y ..."
                if matches!(fl, "neither" | "either")
                    && tokens[i + 1..tokens.len().min(i + 8)]
                        .iter()
                        .any(|t| matches!(t.lower.as_str(), "nor" | "or"))
                {
                    continue;
                }

                // Scan subject NP head noun (1..=3 words after determiner)
                let mut head_idx = None;
                let mut saw_possessive = false;
                let mut j = i + 1;
                while j < tokens.len() && j <= i + 4 {
                    let t = &tokens[j];
                    if !t.is_word() {
                        break;
                    }
                    // Possessive modifier ("an organism's cells"): skip it so the possessed noun
                    // becomes the head noun instead of the singular possessor.
                    if t.lower.ends_with("'s") {
                        saw_possessive = true;
                        head_idx = None;
                        j += 1;
                        continue;
                    }
                    // Demonstrative pronoun "This/That" directly followed by a 3rd-sg present verb
                    // ("This helps separate...", "This shows...") is a pronoun subject + verb,
                    // not a determiner modifying a noun.
                    if j == i + 1
                        && matches!(fl, "this" | "that")
                        && t.has_entry(
                            MorphTag::VERB
                                | MorphTag::FINITE
                                | MorphTag::PRESENT
                                | MorphTag::THIRD
                                | MorphTag::SINGULAR,
                        )
                    {
                        break;
                    }
                    // Stop if we hit a preposition, auxiliary, modal, unambiguous verb, or post-NP adverb
                    if is_preposition(t)
                        || is_definite_finite_verb(t)
                        || t.has(MorphTag::MODAL)
                        || (head_idx.is_some()
                            && (t.has(MorphTag::ADV)
                                || matches!(
                                    t.lower.as_str(),
                                    "then"
                                        | "also"
                                        | "still"
                                        | "often"
                                        | "never"
                                        | "always"
                                        | "usually"
                                        | "only"
                                        | "simply"
                                        | "already"
                                        | "soon"
                                        | "later"
                                        | "now"
                                )))
                    {
                        break;
                    }
                    // Stop if we hit a coordinating conjunction ("the sensors and cables")
                    if matches!(t.lower.as_str(), "and" | "or" | "nor") {
                        head_idx = None;
                        break;
                    }
                    // Stop if we hit a relative pronoun after a head noun ("a group difference that...")
                    // so the subject NP never bleeds into the relative clause.
                    if head_idx.is_some()
                        && matches!(
                            t.lower.as_str(),
                            "that" | "which" | "who" | "whom" | "whose" | "where" | "when"
                        )
                    {
                        break;
                    }
                    // If `head_idx` already exists and current token is a verb (like `describe`, `contain`, `lists`, `shows`)
                    // that is followed by a determiner/adj/prep/pronoun/adv (object of the verb), stop!
                    // Guard noun compounds ("the methodology section outlines", "the sensor array consists",
                    // "a group difference that is confirmed"): if `t` can be a noun and `j+1` is a finite verb
                    // or introduces a relative clause modifying `t`, keep scanning!
                    let next_is_verb_for_compound = (t.has_entry(MorphTag::NOUN)
                        && tokens.get(j + 1).is_some_and(|next| {
                            is_definite_finite_verb(next)
                                || next.has(MorphTag::MODAL)
                                || next.has_entry(
                                    MorphTag::VERB | MorphTag::FINITE | MorphTag::PRESENT,
                                )
                                || next.has_entry(MorphTag::VERB | MorphTag::PAST)
                        }))
                        || starts_relative_clause_after_noun(tokens, t, j + 1);
                    if head_idx.is_some()
                        && !next_is_verb_for_compound
                        && (t.has_entry(MorphTag::VERB | MorphTag::FINITE | MorphTag::PRESENT)
                            || t.has_entry(MorphTag::VERB | MorphTag::BASE_FORM))
                        && !t.has_entry(MorphTag::PAST)
                        && tokens.get(j + 1).is_some_and(|next| {
                            next.is_word()
                                && (matches!(
                                    next.lower.as_str(),
                                    "the"
                                        | "a"
                                        | "an"
                                        | "this"
                                        | "that"
                                        | "these"
                                        | "those"
                                        | "all"
                                        | "several"
                                        | "many"
                                        | "some"
                                        | "any"
                                        | "its"
                                        | "their"
                                        | "our"
                                        | "his"
                                        | "her"
                                        | "to"
                                        | "for"
                                        | "with"
                                        | "on"
                                        | "in"
                                        | "at"
                                        | "from"
                                        | "out"
                                        | "up"
                                ) || next.has_entry(MorphTag::ADJ)
                                    || next.has_entry(MorphTag::ADV)
                                    || next.has_entry(MorphTag::NOUN | MorphTag::PLURAL))
                        })
                    {
                        break;
                    }
                    if t.has_entry(MorphTag::NOUN) || t.has_entry(MorphTag::PROPER_NOUN) {
                        head_idx = Some(j);
                    }
                    j += 1;
                }

                let Some(h_idx) = head_idx else { continue };
                let head = &tokens[h_idx];

                // Skip "data" (valid with both singular and plural verbs in academic English),
                // collective nouns where UK/US differs, and plural measure/time quantities after
                // numerals ("Three times is a charm", "Five years is a long time").
                if matches!(head.lower.as_str(), "data" | "staff" | "series" | "species")
                    || (fl == "the" && head.is_capitalized && head.lower.ends_with("ese"))
                    || (matches!(
                        fl,
                        "two"
                            | "three"
                            | "four"
                            | "five"
                            | "six"
                            | "seven"
                            | "eight"
                            | "nine"
                            | "ten"
                    ) && matches!(
                        head.lower.as_str(),
                        "times"
                            | "years"
                            | "months"
                            | "weeks"
                            | "days"
                            | "hours"
                            | "minutes"
                            | "seconds"
                            | "dollars"
                            | "euros"
                            | "pounds"
                            | "cents"
                            | "miles"
                            | "kilometers"
                            | "kilometres"
                            | "meters"
                            | "metres"
                            | "feet"
                            | "inches"
                            | "percent"
                            | "degrees"
                    ))
                {
                    continue;
                }

                // Guard partitive heads ("a/the majority of students are...", "the rest of the
                // samples are..."); "the number of" remains singular while "a number of" is plural.
                if tokens.get(h_idx + 1).is_some_and(|t| t.lower == "of")
                    && (matches!(
                        head.lower.as_str(),
                        "lot"
                            | "majority"
                            | "minority"
                            | "variety"
                            | "range"
                            | "spectrum"
                            | "group"
                            | "set"
                            | "rest"
                    ) || (head.lower == "number" && matches!(fl, "a" | "an")))
                {
                    continue;
                }

                let subj_num = if let Some(forced) = det_forced_num.filter(|_| !saw_possessive) {
                    forced
                } else if head.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                    && !head.has_entry(MorphTag::NOUN | MorphTag::SINGULAR)
                {
                    SubjectNum::Plural
                } else if head.has_entry(MorphTag::NOUN | MorphTag::SINGULAR)
                    && !head.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                {
                    SubjectNum::ThirdSing
                } else {
                    continue;
                };

                // Skip up to 2 prepositional phrases after the head noun:
                // e.g. "The tables [in the appendix] lists ..."
                // Abort if a PP introduces an embedded wh-clause ("The study of why things occur is...").
                let mut v_idx = h_idx + 1;
                let mut hit_wh_pp = false;
                for _ in 0..2 {
                    if v_idx < tokens.len() && is_preposition(&tokens[v_idx]) {
                        if tokens.get(v_idx + 1).is_some_and(|n| {
                            matches!(
                                n.lower.as_str(),
                                "why" | "how" | "what" | "whether" | "when" | "where" | "who"
                            )
                        }) {
                            hit_wh_pp = true;
                            break;
                        }
                        let next_v = skip_pp(tokens, v_idx);
                        if next_v == v_idx {
                            break;
                        }
                        v_idx = next_v;
                    } else {
                        break;
                    }
                }
                if hit_wh_pp {
                    continue;
                }

                // Do not cross coordinating conjunctions ("The cat and dog are...")
                if tokens
                    .get(v_idx)
                    .is_some_and(|t| matches!(t.lower.as_str(), "and" | "or" | "nor"))
                {
                    continue;
                }

                let Some(verb) = tokens.get(v_idx) else {
                    continue;
                };
                if !verb.is_word()
                    || verb.has(MorphTag::MODAL)
                    || verb.has(MorphTag::ADV)
                    || (v_idx > 0
                        && tokens[v_idx - 1].is_word()
                        && (tokens[v_idx - 1].lower == "to"
                            || tokens[v_idx - 1].has(MorphTag::MODAL)
                            || (!tokens[v_idx - 1].is_capitalized
                                && tokens[v_idx - 1].has_entry(MorphTag::MODAL))))
                {
                    continue;
                }
                // Allow a determiner introducing the direct object ("lists all
                // items", "shows a difference") even if it has noun readings.
                let object_det = tokens.get(v_idx + 1).is_some_and(|t| {
                    matches!(
                        t.lower.as_str(),
                        "the"
                            | "a"
                            | "an"
                            | "all"
                            | "these"
                            | "those"
                            | "our"
                            | "their"
                            | "several"
                    )
                });
                if verb.is_capitalized {
                    continue;
                }
                // Guard preposition "like" ("a quantum particle like an electron...",
                // "ocean currents like the Atlantic...").
                if verb.lower == "like" {
                    continue;
                }
                // Guard noun compounds like "a control group is", "the state of the art machine learning models",
                // "the motion of bodies in free fall", "the development of rotor cipher machines",
                // "a group difference that is confirmed", "the six base cosmological parameters":
                // if `verb` can be a noun/adj and is followed by a noun/adj+noun/participle/verb/prep or relative clause, it's not the main verb!
                if (verb.has_entry(MorphTag::NOUN) || verb.has_entry(MorphTag::ADJ))
                    && !is_definite_finite_verb(verb)
                    && !object_det
                    && (starts_relative_clause_after_noun(tokens, verb, v_idx + 1)
                        || tokens.get(v_idx + 1).is_some_and(|next| {
                            next.is_capitalized
                                || next.has_entry(MorphTag::CONJ)
                                || (next.has_entry(MorphTag::ADJ)
                                    && tokens
                                        .get(v_idx + 2)
                                        .is_some_and(|t| t.has_entry(MorphTag::NOUN)))
                                || (next.has_entry(MorphTag::ADV)
                                    && tokens
                                        .get(v_idx + 2)
                                        .is_some_and(|t| t.has_entry(MorphTag::VERB)))
                                || is_definite_finite_verb(next)
                                || next.has(MorphTag::MODAL)
                                || next.has_entry(MorphTag::PAST)
                                || next.has_entry(MorphTag::PRES_PART)
                                || next.has_entry(MorphTag::NOUN)
                                || is_preposition(next)
                        }))
                {
                    continue;
                }
                // Only flag if `verb` is actually functioning as a finite present/be/have verb
                // (not a past-tense verb like "completed" or past participle like "published").
                if verb.has_entry(MorphTag::PAST) && !matches!(verb.lower.as_str(), "was" | "were")
                {
                    continue;
                }
                if verb.has_entry(MorphTag::PAST_PART) && !verb.has_entry(MorphTag::FINITE) {
                    continue;
                }
                // If `verb` can also be a noun/adj (e.g. "report", "control", "design", "hype")
                // and is followed immediately by punctuation/EOF, do not force it to conjugate
                // (avoids flagging the final noun of a long PP such as "around the blockchain technology hype.").
                if (verb.has_entry(MorphTag::NOUN) || verb.has_entry(MorphTag::ADJ))
                    && !is_definite_finite_verb(verb)
                    && tokens.get(v_idx + 1).is_none_or(|n| !n.is_word())
                {
                    continue;
                }
                // Guard words that are themselves nouns in a compound ("cuts preparation time while...",
                // "underwent independent peer review prior...") when the token follows another noun inside
                // an object NP rather than a subject NP!
                if i > 0 && tokens[i - 1].is_word() && tokens[i - 1].has_entry(MorphTag::VERB) {
                    continue;
                }
                // Guard subjunctive "if/whether/as if/though <singular NP> were"
                // ("If his Democrat opponent were to be elected...").
                if subj_num == SubjectNum::ThirdSing
                    && verb.lower == "were"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "if" | "whether" | "though" | "wish" | "suppose"
                    )
                {
                    continue;
                }
                check_verb_agreement(doc, &head.text, subj_num, verb, out);
            }

            // C. Bare plural subjects without determiners (irregular plurals + unambiguous
            //    plural nouns at clause start followed by unambiguous singular copula/aux).
            for (i, pair) in tokens.windows(2).enumerate() {
                let subject = &pair[0];
                let verb = &pair[1];
                if !is_clause_start(tokens, i) || !subject.is_word() || !verb.is_word() {
                    continue;
                }
                // Guard relative-clause 3rd-sg verbs ("One common error that results is..."):
                // after "that", a token that is also VBZ closes the relative clause!
                if i > 0
                    && tokens[i - 1].lower == "that"
                    && subject.has_entry(MorphTag::VERB | MorphTag::THIRD | MorphTag::SINGULAR)
                {
                    continue;
                }
                let is_bare_plural = matches!(
                    subject.lower.as_str(),
                    "people"
                        | "children"
                        | "men"
                        | "women"
                        | "mice"
                        | "teeth"
                        | "feet"
                        | "criteria"
                        | "phenomena"
                        | "students"
                        | "teachers"
                        | "researchers"
                        | "scientists"
                        | "authors"
                        | "users"
                        | "results"
                        | "studies"
                        | "experiments"
                        | "models"
                        | "systems"
                        | "methods"
                        | "countries"
                        | "companies"
                        | "governments"
                        | "cars"
                        | "computers"
                        | "animals"
                        | "humans"
                        | "parents"
                        | "friends"
                        | "workers"
                        | "doctors"
                        | "problems"
                        | "reasons"
                        | "factors"
                        | "changes"
                        | "differences"
                        | "effects"
                        | "benefits"
                        | "advantages"
                        | "disadvantages"
                        | "experts"
                        | "consumers"
                        | "citizens"
                        | "employees"
                        | "customers"
                        | "patients"
                        | "individuals"
                );
                if is_bare_plural
                    && matches!(
                        verb.lower.as_str(),
                        "is" | "was" | "has" | "doesn't" | "isn't" | "wasn't" | "hasn't"
                    )
                {
                    check_verb_agreement(doc, &subject.text, SubjectNum::Plural, verb, out);
                }
            }

            // D. Existential "There is <plural>"
            for i in 0..tokens.len().saturating_sub(2) {
                let valid_there_pos = is_clause_start(tokens, i)
                    || (i > 0
                        && tokens[i - 1].is_word()
                        && !matches!(
                            tokens[i - 1].lower.as_str(),
                            "in" | "on" | "at" | "over" | "out" | "up" | "down" | "from" | "to"
                        )
                        && !tokens[i - 1].has_entry(MorphTag::VERB));
                if !valid_there_pos || tokens[i].lower != "there" {
                    continue;
                }
                let be = &tokens[i + 1];
                let next = &tokens[i + 2];
                if matches!(be.lower.as_str(), "is" | "was") && next.is_word() {
                    let is_plural_intro = matches!(
                        next.lower.as_str(),
                        "several"
                            | "many"
                            | "few"
                            | "numerous"
                            | "multiple"
                            | "two"
                            | "three"
                            | "four"
                            | "five"
                            | "six"
                            | "seven"
                            | "eight"
                            | "nine"
                            | "ten"
                    ) || (next.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                        && !next.has_entry(MorphTag::NOUN | MorphTag::SINGULAR));
                    // "Lots of" can quantify either mass or count nouns.
                    if next.lower == "lots" && tokens.get(i + 3).is_some_and(|t| t.lower == "of") {
                        continue;
                    }
                    if is_plural_intro
                        && !matches!(
                            next.lower.as_str(),
                            "data" | "news" | "series" | "species" | "grounds"
                        )
                        && !tokens.get(i + 3).is_some_and(|t| {
                            t.is_word()
                                && t.has_entry(MorphTag::NOUN | MorphTag::SINGULAR)
                                && !t.has_entry(MorphTag::VERB)
                        })
                    {
                        let fix = if be.lower == "is" { "are" } else { "were" };
                        out.push(Finding::new(
                            be.range.clone(),
                            "en.existential-agreement",
                            Kind::Grammar,
                            format!("Use “{fix}” with a plural subject after “there”."),
                            vec![match_case(&be.text, fix)],
                        ));
                    }
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// 3. Verb forms (aux + base, have + past participle, bare participle, gerund)
// ---------------------------------------------------------------------------

/// True when `aux_idx` likely closes a preceding relative/free-relative clause before
/// the main-clause verb ("The data we have suggest...", "What they did took hours",
/// "Whoever it was knew the answer").
fn closes_relative_clause(tokens: &[Token], aux_idx: usize) -> bool {
    if aux_idx < 2 {
        return false;
    }
    let subj = &tokens[aux_idx - 1];
    if !subj.is_word() {
        return false;
    }
    let prev2 = &tokens[aux_idx - 2];
    if prev2.is_word()
        && matches!(
            prev2.lower.as_str(),
            "what"
                | "whatever"
                | "whoever"
                | "whichever"
                | "everything"
                | "anything"
                | "nothing"
                | "something"
                | "all"
                | "that"
                | "which"
                | "who"
                | "whom"
        )
    {
        return true;
    }
    // Contact relative clause: `<NOUN> <subject pronoun> <aux> <main verb>`
    // ("The data we have suggest...", "The tools we had broke...").
    matches!(
        subj.lower.as_str(),
        "i" | "we" | "you" | "they" | "he" | "she" | "it"
    ) && prev2.is_word()
        && prev2.has_entry(MorphTag::NOUN)
        && !prev2.has_entry(MorphTag::PREP)
        && !prev2.has_entry(MorphTag::CONJ)
        && !prev2.has_entry(MorphTag::VERB | MorphTag::FINITE)
}

struct VerbFormLinter;

impl Linter for VerbFormLinter {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        for_each_sentence(doc, |_, tokens| {
            // A. do/does/did/modal + [not] + non-base verb ("did not reported", "does not supports",
            //    "can handles", "didn't saw that", "doesn't seen right")
            for i in 0..tokens.len().saturating_sub(1) {
                let aux = &tokens[i];
                if !aux.is_word() {
                    continue;
                }
                let is_do = matches!(
                    aux.lower.as_str(),
                    "do" | "does" | "did" | "don't" | "doesn't" | "didn't"
                );
                if is_do && closes_relative_clause(tokens, i) {
                    continue;
                }
                let is_modal = matches!(
                    aux.lower.as_str(),
                    "can"
                        | "could"
                        | "will"
                        | "would"
                        | "shall"
                        | "should"
                        | "may"
                        | "might"
                        | "must"
                        | "can't"
                        | "cannot"
                        | "couldn't"
                        | "won't"
                        | "wouldn't"
                        | "shouldn't"
                        | "mustn't"
                );
                if !is_do && !is_modal {
                    continue;
                }
                // Guard "can" as a noun ("a tin can")
                if aux.lower == "can"
                    && i > 0
                    && matches!(tokens[i - 1].lower.as_str(), "a" | "the" | "this" | "that")
                {
                    continue;
                }
                let mut v_idx = i + 1;
                if tokens.get(v_idx).is_some_and(|t| t.lower == "not") {
                    v_idx += 1;
                }
                let Some(verb) = tokens.get(v_idx) else {
                    continue;
                };
                if !verb.is_word() {
                    continue;
                }
                // Special cases where `verb` has a valid base/participle homograph:
                // "didn't saw that" -> "see" (not carpentry "saw wood"),
                // "doesn't seen right" -> "seem".
                if is_do && v_idx == i + 1 {
                    if verb.lower == "saw"
                        && tokens.get(v_idx + 1).is_none_or(|n2| {
                            !matches!(
                                n2.lower.as_str(),
                                "wood"
                                    | "timber"
                                    | "lumber"
                                    | "board"
                                    | "boards"
                                    | "plank"
                                    | "planks"
                                    | "branch"
                                    | "branches"
                                    | "log"
                                    | "logs"
                                    | "tree"
                                    | "trees"
                                    | "off"
                                    | "through"
                            )
                        })
                    {
                        out.push(Finding::new(
                            verb.range.clone(),
                            "en.base-verb",
                            Kind::Grammar,
                            "Use the base form of the verb after this auxiliary.",
                            vec![match_case(&verb.text, "see")],
                        ));
                        continue;
                    }
                    if verb.lower == "seen"
                        && matches!(aux.lower.as_str(), "don't" | "doesn't" | "didn't")
                        && tokens.get(v_idx + 1).is_some_and(|n2| {
                            matches!(
                                n2.lower.as_str(),
                                "to" | "like"
                                    | "right"
                                    | "wrong"
                                    | "fair"
                                    | "possible"
                                    | "likely"
                                    | "clear"
                                    | "good"
                                    | "bad"
                                    | "happy"
                                    | "surprised"
                                    | "interested"
                                    | "very"
                                    | "so"
                                    | "quite"
                            ) || n2.has_entry(MorphTag::ADJ)
                        })
                    {
                        out.push(Finding::new(
                            verb.range.clone(),
                            "en.base-verb",
                            Kind::Grammar,
                            "Did you mean “seem”?",
                            vec![match_case(&verb.text, "seem")],
                        ));
                        continue;
                    }
                }
                if !verb.has_entry(MorphTag::BASE_FORM)
                    && (verb.has_entry(MorphTag::VERB | MorphTag::PAST)
                        || verb.has_entry(MorphTag::VERB | MorphTag::THIRD | MorphTag::SINGULAR))
                    && !verb.has_entry(MorphTag::ADV)
                    && !verb.has_entry(MorphTag::DET)
                    && !verb.has_entry(MorphTag::PRON)
                    && !verb.has_entry(MorphTag::PREP)
                    && !matches!(verb.lower.as_str(), "better" | "right" | "well" | "enough")
                {
                    // Guard "do/does/did + plural noun" only when not negated ("did things", "does wonders"),
                    // and interrogative subject-auxiliary inversion ("Can machines think?", "Will models work?").
                    let negated = v_idx > i + 1;
                    if !negated
                        && (verb.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                            || verb.raw_morph.contains(MorphTag::NOUN | MorphTag::PLURAL))
                        && (is_do
                            || (is_modal
                                && tokens
                                    .get(v_idx + 1)
                                    .is_some_and(|n2| n2.has_entry(MorphTag::BASE_FORM))))
                    {
                        continue;
                    }
                    if let Some(lid) = verb.lemma_matching(MorphTag::VERB) {
                        let base = doc.lexicon.lemma_str(lid);
                        if !base.is_empty() && base != verb.lower {
                            out.push(Finding::new(
                                verb.range.clone(),
                                "en.base-verb",
                                Kind::Grammar,
                                "Use the base form of the verb after this auxiliary.",
                                vec![match_case(&verb.text, base)],
                            ));
                        }
                    }
                }
            }

            // B. have/has/had + [not/adv] + past-tense-only verb ("has wrote", "had went", "had broke")
            for i in 0..tokens.len().saturating_sub(1) {
                let aux = &tokens[i];
                if !aux.is_word()
                    || !matches!(
                        aux.lower.as_str(),
                        "have" | "has" | "had" | "haven't" | "hasn't" | "hadn't"
                    )
                    || closes_relative_clause(tokens, i)
                {
                    continue;
                }
                let mut v_idx = i + 1;
                while v_idx < tokens.len()
                    && v_idx <= i + 2
                    && matches!(
                        tokens[v_idx].lower.as_str(),
                        "not"
                            | "already"
                            | "never"
                            | "ever"
                            | "just"
                            | "still"
                            | "also"
                            | "always"
                            | "recently"
                            | "previously"
                            | "often"
                            | "rarely"
                            | "seldom"
                            | "nearly"
                    )
                {
                    v_idx += 1;
                }
                let Some(verb) = tokens.get(v_idx) else {
                    continue;
                };
                if !verb.is_word() {
                    continue;
                }
                // Also catch unambiguous base-only verbs after `have/has/had`
                // ("had listen" -> "listened", "have write" -> "written", "has take" -> "taken").
                let non_bare_noun_verb = !verb.has_entry(MorphTag::NOUN)
                    || (matches!(
                        verb.lower.as_str(),
                        "listen"
                            | "write"
                            | "speak"
                            | "choose"
                            | "forget"
                            | "decide"
                            | "arrive"
                            | "happen"
                            | "agree"
                            | "believe"
                            | "remember"
                            | "explain"
                            | "describe"
                            | "achieve"
                            | "obtain"
                            | "create"
                            | "discover"
                            | "observe"
                            | "compare"
                            | "finish"
                            | "learn"
                    ) && tokens.get(v_idx + 1).is_some_and(|n| {
                        !n.is_word()
                            || matches!(
                                n.lower.as_str(),
                                "to" | "the"
                                    | "a"
                                    | "an"
                                    | "it"
                                    | "them"
                                    | "him"
                                    | "her"
                                    | "us"
                                    | "me"
                                    | "this"
                                    | "that"
                                    | "these"
                                    | "those"
                                    | "about"
                                    | "for"
                                    | "with"
                                    | "in"
                                    | "on"
                                    | "at"
                            )
                    }));
                if !verb.is_capitalized
                    && verb.has_entry(MorphTag::VERB | MorphTag::BASE_FORM)
                    && !verb.has_entry(MorphTag::PAST_PART)
                    && !verb.has_entry(MorphTag::PAST)
                    && non_bare_noun_verb
                    && !verb.has_entry(MorphTag::ADJ)
                    && !verb.has_entry(MorphTag::ADV)
                    && !verb.has_entry(MorphTag::DET)
                    && !verb.has_entry(MorphTag::PREP)
                    && !verb.has_entry(MorphTag::PRON)
                    && !verb.has_entry(MorphTag::CONJ)
                    && !matches!(verb.lower.as_str(), "to" | "been" | "be" | "have" | "had")
                    && let Some(lid) = verb.lemma_matching(MorphTag::VERB | MorphTag::BASE_FORM)
                    && let Some(vbn) = doc.lexicon.inflect(
                        lid,
                        MorphTag::VERB | MorphTag::PAST_PART,
                        MorphTag::EMPTY,
                    )
                    && vbn != verb.lower
                {
                    out.push(Finding::new(
                        verb.range.clone(),
                        "en.past-participle",
                        Kind::Grammar,
                        "Use the past participle after “have/has/had”.",
                        vec![match_case(&verb.text, vbn)],
                    ));
                    continue;
                }
                // Only flag if the verb is VBD (past) and NOT also a valid VBN (past participle)
                // or noun/adj/det/prep (e.g. "had left" is VBN, "has little" is adj, "had came" is VBD-only).
                if verb.has_entry(MorphTag::VERB | MorphTag::PAST)
                    && !verb.has_entry(MorphTag::PAST_PART)
                    && !verb.has_entry(MorphTag::DET)
                    && !verb.has_entry(MorphTag::PREP)
                    && !verb.has_entry(MorphTag::PRON)
                    && !matches!(verb.lower.as_str(), "had" | "was" | "were" | "did")
                {
                    // Guard words that are common nouns ("saw" = tool, "rose" = flower, "fell")
                    // when preceded by "a/the" isn't possible here since preceded directly by have/has/had.
                    if let Some(lid) = verb.lemma_matching(MorphTag::VERB | MorphTag::PAST)
                        && let Some(vbn) = doc.lexicon.inflect(
                            lid,
                            MorphTag::VERB | MorphTag::PAST_PART,
                            MorphTag::EMPTY,
                        )
                        && vbn != verb.lower
                    {
                        out.push(Finding::new(
                            verb.range.clone(),
                            "en.past-participle",
                            Kind::Grammar,
                            "Use the past participle after “have/has/had”.",
                            vec![match_case(&verb.text, vbn)],
                        ));
                    }
                }
            }

            // C. Bare irregular past participle directly after subject pronoun ("I seen", "She gone")
            for i in 0..tokens.len().saturating_sub(1) {
                if !is_clause_start(tokens, i) {
                    continue;
                }
                let subj = &tokens[i];
                let verb = &tokens[i + 1];
                if !matches!(
                    subj.lower.as_str(),
                    "i" | "you" | "he" | "she" | "we" | "they"
                ) {
                    continue;
                }
                if matches!(
                    verb.lower.as_str(),
                    "seen"
                        | "done"
                        | "gone"
                        | "written"
                        | "taken"
                        | "given"
                        | "spoken"
                        | "eaten"
                        | "known"
                        | "broken"
                        | "driven"
                        | "chosen"
                        | "begun"
                        | "grown"
                        | "thrown"
                ) && let Some(lid) = verb.lemma_matching(MorphTag::VERB | MorphTag::PAST_PART)
                    && let Some(vbd) = doc.lexicon.inflect(
                        lid,
                        MorphTag::VERB | MorphTag::PAST,
                        MorphTag::PAST_PART,
                    )
                {
                    out.push(Finding::new(
                        verb.range.clone(),
                        "en.bare-participle",
                        Kind::Grammar,
                        "Use the simple past or supply an auxiliary for the participle.",
                        vec![match_case(&verb.text, vbd)],
                    ));
                }
            }

            // D. Gerund after "look forward to <VB>" ("We look forward to hear from you.")
            for i in 0..tokens.len().saturating_sub(3) {
                if matches!(
                    tokens[i].lower.as_str(),
                    "look" | "looks" | "looked" | "looking"
                ) && tokens[i + 1].lower == "forward"
                    && tokens[i + 2].lower == "to"
                {
                    let v = &tokens[i + 3];
                    if v.is_word()
                        && v.has_entry(MorphTag::VERB | MorphTag::BASE_FORM)
                        && !v.has_entry(MorphTag::PRES_PART)
                        && !v.has_entry(MorphTag::DET)
                        && !v.has_entry(MorphTag::PRON)
                        && !v.has_entry(MorphTag::NOUN)
                        && let Some(lid) = v.lemma_matching(MorphTag::VERB)
                        && let Some(vbg) = doc.lexicon.inflect(
                            lid,
                            MorphTag::VERB | MorphTag::PRES_PART,
                            MorphTag::EMPTY,
                        )
                    {
                        out.push(Finding::new(
                            v.range.clone(),
                            "en.gerund",
                            Kind::Grammar,
                            "Use the -ing form after “look forward to”.",
                            vec![match_case(&v.text, vbg)],
                        ));
                    }
                }
            }

            // E. Unambiguous infinitive marker ("have to", "need to", "want to", "try to",
            //    "able to", "going to", "ought to", "in order to", "supposed to", "likely to",
            //    "decide to", "hope to", "plan to", "fail to", "tend to", "seem to", "appear to")
            //    followed by a past-tense or 3rd-person singular verb instead of the base form
            //    ("have to reduced" -> "reduce", "need to improves" -> "improve", "want to went" -> "go").
            for i in 1..tokens.len().saturating_sub(1) {
                if tokens[i].lower != "to" {
                    continue;
                }
                let prev = tokens[i - 1].lower.as_str();
                let takes_infinitive = matches!(
                    prev,
                    "have"
                        | "has"
                        | "had"
                        | "need"
                        | "needs"
                        | "needed"
                        | "want"
                        | "wants"
                        | "wanted"
                        | "try"
                        | "tries"
                        | "tried"
                        | "trying"
                        | "able"
                        | "unable"
                        | "going"
                        | "ought"
                        | "order"
                        | "supposed"
                        | "likely"
                        | "unlikely"
                        | "willing"
                        | "decide"
                        | "decides"
                        | "decided"
                        | "hope"
                        | "hopes"
                        | "hoped"
                        | "plan"
                        | "plans"
                        | "planned"
                        | "fail"
                        | "fails"
                        | "failed"
                        | "tend"
                        | "tends"
                        | "tended"
                        | "seem"
                        | "seems"
                        | "seemed"
                        | "appear"
                        | "appears"
                        | "appeared"
                        | "prefer"
                        | "prefers"
                        | "preferred"
                        | "agree"
                        | "agrees"
                        | "agreed"
                        | "refuse"
                        | "refuses"
                        | "refused"
                        | "manage"
                        | "manages"
                        | "managed"
                );
                if !takes_infinitive {
                    continue;
                }
                if prev == "going" && tokens[i + 1].has_entry(MorphTag::NOUN) {
                    continue;
                }
                let verb = &tokens[i + 1];
                if !verb.is_word()
                    || verb.is_capitalized
                    || verb.has_entry(MorphTag::BASE_FORM)
                    || verb.has_entry(MorphTag::DET)
                    || verb.has_entry(MorphTag::PRON)
                    || verb.has_entry(MorphTag::PREP)
                    || verb.has_entry(MorphTag::ADV)
                    || verb.has_entry(MorphTag::CONJ)
                    || verb.has_entry(MorphTag::NOUN)
                {
                    continue;
                }
                if (verb.has_entry(MorphTag::VERB | MorphTag::PAST)
                    || verb.has_entry(MorphTag::VERB | MorphTag::THIRD | MorphTag::SINGULAR))
                    && let Some(lid) = verb.lemma_matching(MorphTag::VERB)
                {
                    let base = doc.lexicon.lemma_str(lid);
                    if !base.is_empty() && base != verb.lower {
                        out.push(Finding::new(
                            verb.range.clone(),
                            "en.base-verb",
                            Kind::Grammar,
                            "Use the base form of the verb after “to”.",
                            vec![match_case(&verb.text, base)],
                        ));
                    }
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// 4. Contextual confusables, comparatives, and academic prepositions
// ---------------------------------------------------------------------------

// A noun can have both mass and count senses ("idea", "reason").
// Require a lexical plural at the call site and avoid collective singulars.
fn partitive_head(noun: &Token) -> bool {
    !noun.has_entry(MorphTag::PROPER_NOUN)
        && !matches!(
            noun.lower.as_str(),
            "time"
                | "money"
                | "work"
                | "information"
                | "water"
                | "food"
                | "world"
                | "team"
                | "family"
                | "group"
                | "staff"
                | "population"
                | "government"
                | "company"
                | "public"
                | "class"
                | "committee"
                | "crowd"
                | "jury"
                | "board"
                | "pair"
                | "set"
        )
}

fn ends_quantified_noun(next: &Token, partitive: bool) -> bool {
    if !next.is_word() {
        return !next.is_punct("-");
    }
    if partitive {
        return matches!(
            next.lower.as_str(),
            "who"
                | "which"
                | "that"
                | "why"
                | "is"
                | "was"
                | "has"
                | "are"
                | "were"
                | "in"
                | "on"
                | "for"
        );
    }
    !next.has_entry(MorphTag::NOUN)
        && !next.has_entry(MorphTag::ADJ)
        && (next.has_entry(MorphTag::VERB)
            || next.has_entry(MorphTag::PREP)
            || next.has_entry(MorphTag::CONJ)
            || next.has_entry(MorphTag::MODAL))
}

struct ConfusableLinter;

impl Linter for ConfusableLinter {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        for_each_sentence(doc, |_, tokens| {
            for i in 0..tokens.len() {
                let tok = &tokens[i];
                if !tok.is_word() {
                    continue;
                }
                let w = tok.lower.as_str();

                // 1. "should/could/would/must/might of" -> "... have"
                if matches!(w, "should" | "could" | "would" | "must" | "might")
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "of")
                    && tokens.get(i + 2).is_some_and(|n| {
                        n.has_entry(MorphTag::PAST_PART)
                            || n.has_entry(MorphTag::VERB)
                            || n.lower == "been"
                            || n.lower == "not"
                    })
                {
                    let of_tok = &tokens[i + 1];
                    out.push(Finding::new(
                        tok.range.start..of_tok.range.end,
                        "en.modal-of",
                        Kind::Grammar,
                        "Use “have” rather than “of” after a modal verb.",
                        vec![format!("{} have", tok.text)],
                    ));
                }

                // 2. "affect" used as a noun -> "effect"
                //    Avoid flagging valid noun uses of "affect" in psychology, psychiatry,
                //    neuroscience, and affective science (e.g. "positive affect", "negative affect",
                //    "flat/blunted/depressed affect", "the affect heuristic", "affect regulation").
                if w == "affect" && i > 0 {
                    let prev = tokens[i - 1].lower.as_str();
                    let next = tokens.get(i + 1).map(|n| n.lower.as_str());
                    let next2 = tokens.get(i + 2).map(|n| n.lower.as_str());
                    let affect_science_compound = matches!(
                        next,
                        Some(
                            "regulation"
                                | "heuristic"
                                | "labeling"
                                | "labelling"
                                | "theory"
                                | "state"
                                | "states"
                                | "score"
                                | "scores"
                                | "scale"
                                | "scales"
                                | "processing"
                                | "recognition"
                                | "reactivity"
                                | "variability"
                                | "dynamics"
                                | "intensity"
                                | "valence"
                                | "arousal"
                                | "rating"
                                | "ratings"
                                | "measure"
                                | "measures"
                                | "measurement"
                                | "induction"
                                | "priming"
                                | "contagion"
                                | "display"
                                | "displays"
                                | "dysregulation"
                                | "modulation"
                                | "lability"
                                | "blunting"
                                | "flatness"
                                | "tolerance"
                                | "disorder"
                                | "disorders"
                                | "circuitry"
                                | "network"
                                | "networks"
                        )
                    );
                    let clinical_predicate = matches!(
                        next,
                        Some("was" | "is" | "remained" | "appeared" | "seemed")
                    ) && matches!(
                        next2,
                        Some(
                            "flat"
                                | "blunted"
                                | "constricted"
                                | "restricted"
                                | "labile"
                                | "depressed"
                                | "euthymic"
                                | "dysphoric"
                                | "incongruent"
                                | "congruent"
                                | "inappropriate"
                                | "appropriate"
                                | "elevated"
                                | "expansive"
                        )
                    );
                    let noun_context = matches!(
                        prev,
                        "into"
                            | "in"
                            | "an"
                            | "the"
                            | "no"
                            | "strong"
                            | "clear"
                            | "direct"
                            | "indirect"
                            | "measurable"
                            | "significant"
                            | "modest"
                            | "subtle"
                            | "large"
                            | "small"
                            | "side"
                            | "net"
                            | "overall"
                            | "main"
                            | "lasting"
                            | "immediate"
                    );
                    if noun_context && !affect_science_compound && !clinical_predicate {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "en.affect-effect",
                            Kind::Grammar,
                            "Use the noun “effect” here instead of “affect”.",
                            vec![match_case(&tok.text, "effect")],
                        ));
                    }
                }

                // 3. "there" instead of "their" before a noun after a transitive verb or preposition.
                //    Guard temporal nouns ("years ago"), adverbial adjectives ("long ago", "early",
                //    "alive"), and passive participles modifying a preceding noun ("fossils found there long ago").
                if w == "there" && i > 0 && i + 1 < tokens.len() {
                    let prev = tokens[i - 1].lower.as_str();
                    let next = &tokens[i + 1];
                    let preceded_by_passive_head = i >= 2
                        && tokens[i - 2].is_word()
                        && tokens[i - 2].has_entry(MorphTag::NOUN)
                        && !matches!(
                            tokens[i - 2].lower.as_str(),
                            "i" | "we" | "you" | "they" | "he" | "she" | "it"
                        );
                    let verb_takes_poss_np = matches!(
                        prev,
                        "left"
                            | "lost"
                            | "kept"
                            | "found"
                            | "brought"
                            | "took"
                            | "checked"
                            | "revised"
                            | "shared"
                            | "published"
                            | "reported"
                            | "collected"
                            | "stored"
                            | "reviewed"
                            | "submitted"
                            | "forgot"
                            | "used"
                            | "tested"
                            | "measured"
                            | "recorded"
                            | "compared"
                            | "described"
                            | "presented"
                            | "completed"
                            | "use"
                            | "uses"
                            | "using"
                            | "share"
                            | "shares"
                            | "spend"
                            | "spends"
                            | "spent"
                            | "save"
                            | "saves"
                            | "saved"
                            | "lose"
                            | "loses"
                            | "change"
                            | "changes"
                            | "changed"
                            | "improve"
                            | "improves"
                            | "improved"
                            | "protect"
                            | "protects"
                            | "protected"
                    );
                    let prep_takes_poss_np = matches!(prev, "in" | "with" | "for" | "of" | "about");
                    let temporal_or_adv_adj = matches!(
                        next.lower.as_str(),
                        "is" | "are"
                            | "was"
                            | "were"
                            | "will"
                            | "would"
                            | "can"
                            | "could"
                            | "may"
                            | "might"
                            | "must"
                            | "should"
                            | "has"
                            | "have"
                            | "had"
                            | "to"
                            | "for"
                            | "with"
                            | "in"
                            | "on"
                            | "at"
                            | "by"
                            | "from"
                            | "and"
                            | "or"
                            | "but"
                            | "before"
                            | "after"
                            | "during"
                            | "until"
                            | "overnight"
                            | "yesterday"
                            | "today"
                            | "tomorrow"
                            | "tonight"
                            | "now"
                            | "then"
                            | "too"
                            | "long"
                            | "early"
                            | "earlier"
                            | "late"
                            | "later"
                            | "last"
                            | "next"
                            | "first"
                            | "still"
                            | "only"
                            | "far"
                            | "right"
                            | "well"
                            | "best"
                            | "alive"
                            | "intact"
                            | "years"
                            | "months"
                            | "weeks"
                            | "days"
                            | "hours"
                            | "minutes"
                            | "seconds"
                            | "decades"
                            | "centuries"
                    );
                    let next_is_np = next.is_word()
                        && !next.is_capitalized
                        && !temporal_or_adv_adj
                        && if prep_takes_poss_np {
                            next.has_entry(MorphTag::NOUN)
                                && !next.has_entry(MorphTag::VERB)
                                && !next.has_entry(MorphTag::ADV)
                                && !next.has_entry(MorphTag::PREP)
                                && !next.has_entry(MorphTag::CONJ)
                                && !next.has_entry(MorphTag::DET)
                                && !next.has_entry(MorphTag::PRON)
                        } else {
                            (next.has_entry(MorphTag::NOUN) || next.has_entry(MorphTag::ADJ))
                                && !next.has_entry(MorphTag::ADV)
                        };
                    if ((verb_takes_poss_np && !preceded_by_passive_head) || prep_takes_poss_np)
                        && next_is_np
                    {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "en.there-their",
                            Kind::Grammar,
                            "Did you mean the possessive “their”?",
                            vec![match_case(&tok.text, "their")],
                        ));
                    }
                }

                // 4. "their/there/your going to <VB>" -> "they're/you're"
                if matches!(w, "their" | "there" | "your")
                    && tokens.get(i + 1).is_some_and(|t| t.lower == "going")
                    && tokens.get(i + 2).is_some_and(|t| t.lower == "to")
                    && tokens
                        .get(i + 3)
                        .is_some_and(|t| t.has_entry(MorphTag::BASE_FORM))
                {
                    let fix = if w == "your" { "you're" } else { "they're" };
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.contraction",
                        Kind::Grammar,
                        "Use the contraction with “are” here.",
                        vec![match_case(&tok.text, fix)],
                    ));
                }

                // 5. "it's" vs "its"
                if w == "it's" && i + 1 < tokens.len() {
                    let next = &tokens[i + 1];
                    let prev_takes_poss = i > 0
                        && matches!(
                            tokens[i - 1].lower.as_str(),
                            "lost"
                                | "kept"
                                | "found"
                                | "has"
                                | "have"
                                | "had"
                                | "changed"
                                | "reduced"
                                | "increased"
                                | "reached"
                                | "maintained"
                                | "restored"
                                | "preserved"
                                | "in"
                                | "on"
                                | "at"
                                | "of"
                                | "for"
                                | "with"
                                | "from"
                                | "by"
                                | "to"
                                | "into"
                                | "under"
                                | "over"
                                | "through"
                                | "within"
                                | "without"
                                | "during"
                                | "despite"
                                | "about"
                        );
                    let next_is_noun = next.is_word()
                        && next.has_entry(MorphTag::NOUN)
                        && !next.has_entry(MorphTag::ADJ)
                        && !next.has_entry(MorphTag::ADV)
                        && !next.has_entry(MorphTag::PRES_PART)
                        && !next.has_entry(MorphTag::PAST_PART)
                        && !matches!(next.lower.as_str(), "a" | "an" | "the" | "not" | "no");
                    if prev_takes_poss && next_is_noun {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "en.its",
                            Kind::Grammar,
                            "Use possessive “its” without an apostrophe.",
                            vec![match_case(&tok.text, "its")],
                        ));
                    }
                } else if w == "its" && is_clause_start(tokens, i) && i + 1 < tokens.len() {
                    let next = &tokens[i + 1];
                    let is_predicative = next.is_word()
                        && (next.has_entry(MorphTag::PRES_PART)
                            || matches!(
                                next.lower.as_str(),
                                "unclear"
                                    | "clear"
                                    | "true"
                                    | "false"
                                    | "possible"
                                    | "impossible"
                                    | "likely"
                                    | "unlikely"
                                    | "obvious"
                                    | "evident"
                                    | "important"
                                    | "essential"
                                    | "necessary"
                                    | "hard"
                                    | "easy"
                                    | "difficult"
                                    | "worth"
                                    | "reassuring"
                                    | "surprising"
                                    | "raining"
                                    | "snowing"
                                    | "not"
                                    | "been"
                            ));
                    // Ensure it's not a noun phrase subject like "Its clear presentation impressed..."
                    let followed_by_noun = tokens.get(i + 2).is_some_and(|n| {
                        n.is_word()
                            && n.has_entry(MorphTag::NOUN)
                            && !n.has_entry(MorphTag::PREP)
                            && !matches!(n.lower.as_str(), "that" | "whether" | "if" | "to")
                    });
                    if is_predicative && !followed_by_noun {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "en.its",
                            Kind::Grammar,
                            "Use the contraction “it's” (“it is”).",
                            vec![match_case(&tok.text, "it's")],
                        ));
                    }
                }

                // 6. "if/when/whether your <ADJ> [not noun]" -> "you're"
                if w == "your"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "if" | "when"
                            | "whether"
                            | "because"
                            | "since"
                            | "unless"
                            | "while"
                            | "that"
                    )
                    && let Some(next) = tokens.get(i + 1)
                    && next.is_word()
                    && (next.has_entry(MorphTag::ADJ) || next.has_entry(MorphTag::PRES_PART))
                    && !next.has_entry(MorphTag::NOUN)
                {
                    let followed_by_noun = tokens.get(i + 2).is_some_and(|n| {
                        n.is_word()
                            && n.has_entry(MorphTag::NOUN)
                            && !n.has_entry(MorphTag::ADV)
                            && !matches!(
                                n.lower.as_str(),
                                "tomorrow" | "today" | "tonight" | "now" | "here" | "there"
                            )
                    });
                    if !followed_by_noun {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "en.your-youre",
                            Kind::Grammar,
                            "Use the contraction “you're” (“you are”).",
                            vec![match_case(&tok.text, "you're")],
                        ));
                    }
                }

                // 7. "in to" -> "into" after motion/division/transformation verbs
                if w == "in"
                    && i > 0
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "to")
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "divided"
                            | "divide"
                            | "divides"
                            | "split"
                            | "splits"
                            | "broken"
                            | "broke"
                            | "converted"
                            | "convert"
                            | "transformed"
                            | "transform"
                            | "translated"
                            | "grouped"
                            | "sorted"
                            | "merged"
                            | "integrated"
                            | "incorporated"
                            | "turned"
                            | "went"
                            | "came"
                            | "fell"
                            | "stepped"
                            | "moved"
                            | "looked"
                            | "ran"
                    )
                    && !tokens.get(i + 2).is_some_and(|n| {
                        n.has_entry(MorphTag::BASE_FORM) && !n.has_entry(MorphTag::NOUN)
                    })
                {
                    let to_tok = &tokens[i + 1];
                    out.push(Finding::new(
                        tok.range.start..to_tok.range.end,
                        "en.into",
                        Kind::Grammar,
                        "Use the single word “into” here.",
                        vec![match_case(&tok.text, "into")],
                    ));
                }

                // A reference to the location of material in a document.
                if w == "bellow"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "see"
                            | "shown"
                            | "listed"
                            | "described"
                            | "given"
                            | "example"
                            | "figure"
                            | "table"
                            | "diagram"
                            | "statement"
                            | "code"
                            | "section"
                    )
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.below",
                        Kind::Grammar,
                        "Use “below” to refer to a position.",
                        vec![match_case(&tok.text, "below")],
                    ));
                }
                // 8. Comparative + "then" -> "than"
                if w == "then" && i > 0 {
                    let prev = &tokens[i - 1];
                    let prev_comp = prev.has_entry(MorphTag::COMPARATIVE)
                        || matches!(
                            prev.lower.as_str(),
                            "more"
                                | "less"
                                | "fewer"
                                | "rather"
                                | "other"
                                | "better"
                                | "worse"
                                | "faster"
                                | "slower"
                                | "higher"
                                | "lower"
                                | "larger"
                                | "smaller"
                                | "greater"
                                | "longer"
                                | "shorter"
                                | "earlier"
                                | "later"
                        );
                    let prev2_comp = i >= 2
                        && matches!(tokens[i - 2].lower.as_str(), "more" | "less")
                        && (prev.has_entry(MorphTag::ADJ) || prev.has_entry(MorphTag::ADV));
                    let compared_noun = i >= 2
                        && prev.has_entry(MorphTag::NOUN)
                        && tokens[i - 2].has_entry(MorphTag::COMPARATIVE)
                        && tokens.get(i + 1).is_some_and(|t| {
                            matches!(
                                t.lower.as_str(),
                                "what" | "that" | "those" | "the" | "a" | "an"
                            )
                        });
                    if prev_comp || prev2_comp || compared_noun {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "en.than-then",
                            Kind::Grammar,
                            "Use “than” for comparisons.",
                            vec![match_case(&tok.text, "than")],
                        ));
                    }
                }

                // 9. Double comparative ("more better", "more stronger", "more faster")
                if w == "more"
                    && let Some(next) = tokens.get(i + 1)
                    && next.is_word()
                    && !next.is_capitalized
                    && (next.has_entry(MorphTag::COMPARATIVE)
                        || matches!(
                            next.lower.as_str(),
                            "better"
                                | "worse"
                                | "bigger"
                                | "smaller"
                                | "larger"
                                | "greater"
                                | "higher"
                                | "lower"
                                | "faster"
                                | "slower"
                                | "longer"
                                | "shorter"
                                | "older"
                                | "younger"
                                | "stronger"
                                | "weaker"
                                | "easier"
                                | "harder"
                                | "cheaper"
                                | "richer"
                                | "poorer"
                                | "safer"
                                | "smarter"
                                | "taller"
                                | "warmer"
                                | "colder"
                                | "darker"
                                | "lighter"
                                | "louder"
                                | "quieter"
                                | "simpler"
                                | "cleaner"
                                | "closer"
                                | "wider"
                                | "deeper"
                                | "heavier"
                                | "nicer"
                                | "happier"
                                | "busier"
                                | "earlier"
                                | "later"
                                | "quicker"
                                | "brighter"
                                | "sharper"
                                | "broader"
                                | "narrower"
                                | "healthier"
                                | "wealthier"
                                | "stricter"
                                | "tougher"
                                | "rougher"
                                | "smoother"
                        ))
                    && !matches!(
                        next.lower.as_str(),
                        "likely" | "often" | "recent" | "common"
                    )
                {
                    out.push(Finding::new(
                        tok.range.start..next.range.end,
                        "en.double-comparative",
                        Kind::Grammar,
                        "Avoid combining “more” with a comparative form.",
                        vec![match_case(&tok.text, &next.text)],
                    ));
                }

                // 10. "less" + plural countable noun -> "fewer"
                if w == "less"
                    && let Some(next) = tokens.get(i + 1)
                    && next.is_word()
                    && next.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                    && !next.has_entry(MorphTag::NOUN | MorphTag::SINGULAR)
                    && !matches!(
                        next.lower.as_str(),
                        "dollars"
                            | "euros"
                            | "pounds"
                            | "miles"
                            | "kilometers"
                            | "meters"
                            | "years"
                            | "months"
                            | "weeks"
                            | "days"
                            | "hours"
                            | "minutes"
                            | "seconds"
                            | "percent"
                            | "degrees"
                    )
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.fewer-less",
                        Kind::Grammar,
                        "Use “fewer” with countable plural nouns.",
                        vec![match_case(&tok.text, "fewer")],
                    ));
                }

                // Degree adverb at the end of a clause. Restrict the
                // preceding word to avoid prepositions ("led to much debate").
                if w == "to"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "is" | "are"
                            | "was"
                            | "were"
                            | "talk"
                            | "talks"
                            | "talked"
                            | "eat"
                            | "eats"
                            | "ate"
                            | "drink"
                            | "drinks"
                            | "drank"
                            | "cost"
                            | "costs"
                            | "worry"
                            | "worries"
                            | "worrying"
                            | "them"
                            | "him"
                            | "her"
                            | "me"
                            | "us"
                    )
                    && tokens.get(i + 1).is_some_and(|t| t.lower == "much")
                    && tokens
                        .get(i + 2)
                        .is_none_or(|t| t.kind == TokenKind::Punctuation)
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.to-too",
                        Kind::Grammar,
                        "Use “too much” for an excessive amount.",
                        vec![match_case(&tok.text, "too")],
                    ));
                }

                // 11. "was/is/were/are to <ADJ> to <VB>" -> "too"
                if w == "to"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "was" | "were" | "is" | "are" | "seems" | "seemed" | "became" | "proved"
                    )
                    && let Some(adj) = tokens.get(i + 1)
                    && adj.is_word()
                    && adj.has_entry(MorphTag::ADJ)
                    && !adj.has_entry(MorphTag::VERB)
                    && tokens.get(i + 2).is_some_and(|n| {
                        n.lower == "to" || n.kind == TokenKind::Punctuation || n.lower == "for"
                    })
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.to-too",
                        Kind::Grammar,
                        "Use “too” before an adjective meaning excessively.",
                        vec![match_case(&tok.text, "too")],
                    ));
                }

                // 12. Academic prepositional collocations (exact preposition span)
                if i > 0 {
                    let prev = tokens[i - 1].lower.as_str();
                    let prep_fix: Option<(&str, &str)> = match (prev, w) {
                        ("depend" | "depends" | "depended" | "depending", "of") => {
                            Some(("on", "Use “depend on”."))
                        }
                        ("focus" | "focuses" | "focused" | "focusing", "in")
                            if !tokens.get(i + 1).is_some_and(|n| n.lower == "on")
                                && !(prev == "focus"
                                    && i >= 2
                                    && (tokens[i - 2].has(MorphTag::DET)
                                        || tokens[i - 2].has_entry(MorphTag::ADJ))) =>
                        {
                            Some(("on", "Use “focus on”."))
                        }
                        ("result" | "results" | "resulted" | "resulting", "into") => {
                            Some(("in", "Use “result in”."))
                        }
                        ("similar", "with") => Some(("to", "Use “similar to”.")),
                        ("comply" | "complies" | "complied" | "complying", "to") => {
                            Some(("with", "Use “comply with”."))
                        }
                        ("independent", "from") => Some(("of", "Use “independent of”.")),
                        ("interested", "on") => Some(("in", "Use “interested in”.")),
                        ("consist" | "consists" | "consisted" | "consisting", "in")
                            if tokens.get(i + 1).is_some_and(|n| {
                                n.kind == TokenKind::Number
                                    || n.has_entry(MorphTag::NUM)
                                    || matches!(
                                        n.lower.as_str(),
                                        "two"
                                            | "three"
                                            | "four"
                                            | "five"
                                            | "six"
                                            | "seven"
                                            | "eight"
                                            | "nine"
                                            | "ten"
                                            | "twelve"
                                            | "several"
                                            | "multiple"
                                            | "many"
                                    )
                            }) =>
                        {
                            Some(("of", "Use “consist of” when listing components."))
                        }
                        _ => None,
                    };
                    if let Some((fix, msg)) = prep_fix {
                        out.push(Finding::new(
                            tok.range.clone(),
                            "en.preposition",
                            Kind::Grammar,
                            msg,
                            vec![match_case(&tok.text, fix)],
                        ));
                    }
                }

                // 13. Demonstrative / quantifier number agreement (`this books` -> `these`,
                //     `these problem` -> `this`, `much people` -> `many`, `many information` -> `much`)
                if matches!(w, "this" | "that" | "these" | "those")
                    && let Some(next) = tokens.get(i + 1)
                    && next.is_word()
                    && !next.is_capitalized
                    && !next.lower.ends_with("'s")
                    && !is_definite_finite_verb(next)
                    && (!next.has_entry(MorphTag::VERB | MorphTag::FINITE)
                        || (matches!(w, "this" | "that")
                            && !is_clause_start(tokens, i)
                            && tokens.get(i + 2).is_none_or(|n2| !n2.is_word())))
                    && !next.has_entry(MorphTag::ADJ)
                    && !next.has_entry(MorphTag::ADV)
                    && !next.has_entry(MorphTag::PREP)
                    && !matches!(
                        next.lower.as_str(),
                        "news"
                            | "means"
                            | "series"
                            | "species"
                            | "physics"
                            | "economics"
                            | "mathematics"
                            | "politics"
                            | "statistics"
                            | "ethics"
                            | "linguistics"
                            | "acoustics"
                            | "optics"
                            | "genetics"
                            | "data"
                            | "kind"
                            | "sort"
                            | "type"
                    )
                {
                    // Only fire when `next` is the head noun (followed by non-noun verb/prep/punct,
                    // not a noun adjunct modifying a following noun like "These energy sources").
                    let followed_by_non_noun = tokens.get(i + 2).is_none_or(|n2| {
                        !n2.is_word()
                            || (!n2.has_entry(MorphTag::NOUN)
                                && (n2.has_entry(MorphTag::VERB)
                                    || n2.has_entry(MorphTag::MODAL)
                                    || n2.has_entry(MorphTag::PREP)
                                    || n2.has_entry(MorphTag::CONJ)
                                    || n2.has_entry(MorphTag::ADV)))
                    });
                    if followed_by_non_noun {
                        if matches!(w, "this" | "that")
                            && next.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                            && !next.has_entry(MorphTag::NOUN | MorphTag::SINGULAR)
                            && !(w == "that"
                                && i > 0
                                && tokens[i - 1].is_word()
                                && !is_preposition(&tokens[i - 1]))
                        {
                            let fix = if w == "this" { "these" } else { "those" };
                            out.push(Finding::new(
                                tok.range.clone(),
                                "en.demonstrative-number",
                                Kind::Grammar,
                                format!("Use plural “{fix}” before plural “{}”.", next.text),
                                vec![match_case(&tok.text, fix)],
                            ));
                        } else if matches!(w, "these" | "those")
                            && next.has_entry(MorphTag::NOUN | MorphTag::SINGULAR)
                            && !next.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                            && !next.has(MorphTag::MODAL)
                            && !(!next.is_capitalized && next.has_entry(MorphTag::MODAL))
                        {
                            let fix = if w == "these" { "this" } else { "that" };
                            out.push(Finding::new(
                                tok.range.clone(),
                                "en.demonstrative-number",
                                Kind::Grammar,
                                format!("Use singular “{fix}” before singular “{}”.", next.text),
                                vec![match_case(&tok.text, fix)],
                            ));
                        }
                    }
                }

                // 14. Modal + "to <VB>" (`can to go` -> `can go`, `must to do` -> `must do`)
                if matches!(
                    w,
                    "can"
                        | "could"
                        | "will"
                        | "would"
                        | "shall"
                        | "should"
                        | "must"
                        | "may"
                        | "might"
                ) && tokens.get(i + 1).is_some_and(|n| n.lower == "to")
                    && tokens.get(i + 2).is_some_and(|n2| {
                        n2.is_word()
                            && n2.has_entry(MorphTag::VERB | MorphTag::BASE_FORM)
                            && !n2.has_entry(MorphTag::DET)
                    })
                {
                    let to_tok = &tokens[i + 1];
                    out.push(Finding::new(
                        tok.range.start..to_tok.range.end,
                        "en.modal-to",
                        Kind::Grammar,
                        "Omit “to” after a modal verb.",
                        vec![tok.text.clone()],
                    ));
                }

                // 15. `is/are/was/were` + finite present/past verb (`is violates` -> `violates` / `is violating`)
                if matches!(w, "is" | "are" | "was" | "were")
                    && !closes_relative_clause(tokens, i)
                    && let Some(next) = tokens.get(i + 1)
                    && next.is_word()
                    && next.has_entry(MorphTag::VERB | MorphTag::THIRD | MorphTag::SINGULAR)
                    && !next.has_entry(MorphTag::NOUN)
                    && !next.has_entry(MorphTag::ADJ)
                    && !next.has_entry(MorphTag::PAST_PART)
                    && !next.has_entry(MorphTag::PRES_PART)
                    && let Some(lid) = next.lemma_matching(MorphTag::VERB)
                    && let Some(vbg) = doc.lexicon.inflect(
                        lid,
                        MorphTag::VERB | MorphTag::PRES_PART,
                        MorphTag::EMPTY,
                    )
                {
                    out.push(Finding::new(
                        next.range.clone(),
                        "en.be-finite-verb",
                        Kind::Grammar,
                        "Use the -ing participle after “be”, or omit “be”.",
                        vec![match_case(&next.text, vbg)],
                    ));
                }

                // 16. Common English confusables (`loose`/`lose`, `advise`/`advice`, `much`+NNS, `in the moment`)
                if w == "loose"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "to" | "will"
                            | "would"
                            | "can"
                            | "could"
                            | "may"
                            | "might"
                            | "should"
                            | "must"
                            | "not"
                            | "don't"
                            | "doesn't"
                            | "didn't"
                            | "never"
                    )
                    && tokens.get(i + 1).is_some_and(|n| {
                        n.is_word()
                            && matches!(
                                n.lower.as_str(),
                                "the"
                                    | "a"
                                    | "an"
                                    | "my"
                                    | "your"
                                    | "his"
                                    | "her"
                                    | "its"
                                    | "our"
                                    | "their"
                                    | "this"
                                    | "that"
                                    | "it"
                                    | "them"
                                    | "weight"
                                    | "money"
                                    | "time"
                                    | "sight"
                                    | "track"
                                    | "control"
                                    | "interest"
                                    | "focus"
                            )
                    })
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.loose-lose",
                        Kind::Grammar,
                        "Use the verb “lose” instead of the adjective “loose”.",
                        vec![match_case(&tok.text, "lose")],
                    ));
                }

                if w == "much"
                    && let Some(next) = tokens.get(i + 1)
                    && next.is_word()
                    && next.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                    && !next.has_entry(MorphTag::NOUN | MorphTag::SINGULAR)
                    && !next.has_entry(MorphTag::COMPARATIVE)
                    && !matches!(
                        next.lower.as_str(),
                        "thanks" | "more" | "less" | "better" | "worse"
                    )
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.much-many",
                        Kind::Grammar,
                        "Use “many” with countable plural nouns.",
                        vec![match_case(&tok.text, "many")],
                    ));
                }

                if w == "in"
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "the")
                    && tokens.get(i + 2).is_some_and(|n| n.lower == "moment")
                    && tokens
                        .get(i + 3)
                        .is_none_or(|n| matches!(n.lower.as_str(), "not" | "." | "," | "!" | "?"))
                {
                    let end = tokens[i + 2].range.end;
                    out.push(Finding::new(
                        tok.range.start..end,
                        "en.preposition-idiom",
                        Kind::Grammar,
                        "Did you mean “at the moment”?",
                        vec![match_case(&tok.text, "at the moment")],
                    ));
                }

                // 17. Missing copula: `I/He/She/It/They/We not <ADJ>` or
                //     `If they [really/very/so/quite/still] <predicative ADJ>` at clause start
                if is_clause_start(tokens, i)
                    && matches!(w, "i" | "he" | "she" | "it" | "they" | "we" | "you")
                {
                    let cop = match w {
                        "i" => "am",
                        "he" | "she" | "it" => "is",
                        _ => "are",
                    };
                    if tokens.get(i + 1).is_some_and(|n| n.lower == "not")
                        && tokens.get(i + 2).is_some_and(|n2| {
                            n2.is_word()
                                && n2.has_entry(MorphTag::ADJ)
                                && !n2.has_entry(MorphTag::VERB)
                                && n2.lower != "only"
                        })
                    {
                        out.push(Finding::new(
                            tok.range.start..tokens[i + 1].range.end,
                            "en.missing-copula",
                            Kind::Grammar,
                            format!("Insert “{cop}” before “not”."),
                            vec![format!("{} {cop} not", tok.text)],
                        ));
                    } else if let Some(adv) = tokens.get(i + 1)
                        && adv.is_word()
                        && matches!(
                            adv.lower.as_str(),
                            "really"
                                | "very"
                                | "so"
                                | "quite"
                                | "extremely"
                                | "totally"
                                | "completely"
                                | "truly"
                                | "still"
                        )
                        && let Some(adj) = tokens.get(i + 2)
                        && adj.is_word()
                        && ((adj.lower == "interested"
                            && tokens.get(i + 3).is_some_and(|n| n.lower == "in"))
                            || (!adj.has_entry(MorphTag::VERB)
                                && !adj.has_entry(MorphTag::NOUN)
                                && matches!(
                                    adj.lower.as_str(),
                                    "afraid"
                                        | "aware"
                                        | "sure"
                                        | "certain"
                                        | "able"
                                        | "unable"
                                        | "ready"
                                        | "willing"
                                        | "happy"
                                        | "glad"
                                        | "sorry"
                                        | "proud"
                                        | "angry"
                                        | "tired"
                                        | "bored"
                                        | "excited"
                                        | "worried"
                                        | "satisfied"
                                        | "pleased"
                                        | "disappointed"
                                        | "surprised"
                                        | "familiar"
                                        | "busy"
                                        | "available"
                                        | "important"
                                        | "necessary"
                                        | "possible"
                                        | "impossible"
                                        | "different"
                                        | "useful"
                                        | "helpful"
                                        | "comfortable"
                                        | "responsible"
                                        | "capable"
                                        | "eligible"
                                )
                                && tokens.get(i + 3).is_none_or(|n| {
                                    !n.is_word()
                                        || n.has_entry(MorphTag::PREP)
                                        || n.has_entry(MorphTag::CONJ)
                                        || n.lower == "to"
                                })))
                    {
                        out.push(Finding::new(
                            adv.range.start..adj.range.end,
                            "en.missing-copula",
                            Kind::Grammar,
                            format!("Insert “{cop}” before “{} {}”.", adv.text, adj.text),
                            vec![format!("{cop} {} {}", adv.text, adj.text)],
                        ));
                    }
                }

                // 18. Standalone lowercase English pronoun "i" -> "I" (skip "(i)" / "i.e." / math variables like "i/2", "i = 1")
                if tok.text == "i"
                    && !tokens.get(i.wrapping_sub(1)).is_some_and(|p| {
                        matches!(
                            p.text.as_str(),
                            "(" | "[" | "/" | "=" | "+" | "-" | "*" | "<" | ">" | "^" | "_" | "|"
                        ) || matches!(
                            p.lower.as_str(),
                            "of" | "for" | "let" | "where" | "index" | "step" | "term"
                        )
                    })
                    && !tokens.get(i + 1).is_some_and(|n| {
                        matches!(
                            n.text.as_str(),
                            "." | ")"
                                | "]"
                                | "/"
                                | "="
                                | "+"
                                | "-"
                                | "*"
                                | "<"
                                | ">"
                                | "^"
                                | "_"
                                | "|"
                        )
                    })
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.pronoun-i",
                        Kind::Capitalization,
                        "Capitalize the pronoun “I”.",
                        vec!["I".to_owned()],
                    ));
                }

                // 19. Plural quantifier (`several`, `many`, `both`, `numerous`) + singular-only countable noun
                //     ("There are several reason." -> "reasons")
                let partitive = (w == "the"
                    && i >= 2
                    && tokens[i - 1].lower == "of"
                    && matches!(
                        tokens[i - 2].lower.as_str(),
                        "one" | "each" | "both" | "either" | "neither"
                    ))
                    || (w == "of"
                        && i >= 2
                        && tokens[i - 1].lower == "number"
                        && matches!(tokens[i - 2].lower.as_str(), "a" | "the"));
                if (matches!(
                    w,
                    "several"
                        | "many"
                        | "both"
                        | "numerous"
                        | "two"
                        | "three"
                        | "four"
                        | "five"
                        | "six"
                        | "seven"
                        | "eight"
                        | "nine"
                        | "ten"
                ) || partitive)
                    && let Some(next) = tokens.get(i + 1)
                    && next.is_word()
                    && next.text.len() >= 3
                    && !next.is_capitalized
                    && next.has_entry(MorphTag::NOUN | MorphTag::SINGULAR)
                    && !next.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                    && (!partitive || partitive_head(next))
                    && (w != "both"
                        || (!next.has_entry(MorphTag::UNCOUNTABLE)
                            && !tokens.get(i + 2).is_some_and(|n2| n2.lower == "and")))
                    && (!next.has_entry(MorphTag::ADJ)
                        || (next.lower == "kind"
                            && tokens.get(i + 2).is_some_and(|n2| n2.lower == "of")))
                    && !next.has_entry(MorphTag::ADV)
                    && !next.has_entry(MorphTag::DET)
                    && !next.has_entry(MorphTag::PREP)
                    && !next.has_entry(MorphTag::CONJ)
                    && !next.has_entry(MorphTag::PRON)
                    && !matches!(
                        next.lower.as_str(),
                        "a" | "an"
                            | "more"
                            | "other"
                            | "times"
                            | "people"
                            | "hundred"
                            | "thousand"
                            | "million"
                            | "billion"
                            | "dozen"
                            | "percent"
                            | "half"
                            | "quarter"
                            | "part"
                            | "way"
                            | "step"
                            | "stage"
                            | "phase"
                            | "tier"
                            | "fold"
                            | "bit"
                            | "byte"
                            | "word"
                            | "line"
                            | "side"
                            | "body"
                            | "point"
                            | "dimensional"
                            | "variable"
                            | "sample"
                            | "tailed"
                            | "sided"
                            | "thirds"
                            | "fourths"
                            | "fifths"
                    )
                    && tokens.get(i + 2).is_none_or(|n2| {
                        !matches!(
                            n2.lower.as_str(),
                            "old" | "long" | "wide" | "tall" | "high" | "deep"
                        ) && ends_quantified_noun(n2, partitive)
                    })
                    && let Some(lid) = next.lemma_matching(MorphTag::NOUN | MorphTag::SINGULAR)
                    && let Some(pl) =
                        doc.lexicon
                            .inflect(lid, MorphTag::NOUN | MorphTag::PLURAL, MorphTag::EMPTY)
                    && !pl.eq_ignore_ascii_case(&next.text)
                {
                    out.push(Finding::new(
                        next.range.clone(),
                        "en.quantifier-plural",
                        Kind::Grammar,
                        format!("Use the plural “{pl}” here."),
                        vec![match_case(&next.text, pl)],
                    ));
                }

                // 19b. Indefinite article "a"/"an" + unambiguously plural countable noun
                //      ("make a products" -> "product"), guarded against noun-adjuncts ("a systems engineer"),
                //      suspended hyphens ("a months- or years-long study"), and mid-sentence symbol "A" ("G to A mutations").
                if matches!(w, "a" | "an")
                    && !(tok.text == "A"
                        && i > 0
                        && !matches!(
                            tokens[i - 1].text.as_str(),
                            "\"" | "“" | "'" | "‘" | "(" | "[" | ":" | "—" | "–"
                        ))
                    && !tokens
                        .get(i + 2)
                        .is_some_and(|n2| n2.is_punct("-") && n2.attached_left)
                    && let Some(next) = tokens.get(i + 1)
                    && next.is_word()
                    && !next.is_capitalized
                    && next.has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                    && !next.has_entry(MorphTag::NOUN | MorphTag::SINGULAR)
                    && !next.has_entry(MorphTag::ADJ)
                    && !next.has_entry(MorphTag::ADV)
                    && !next.has_entry(MorphTag::VERB)
                    && !matches!(
                        next.lower.as_str(),
                        "few"
                            | "lot"
                            | "series"
                            | "species"
                            | "means"
                            | "news"
                            | "physics"
                            | "mathematics"
                            | "statistics"
                            | "economics"
                            | "linguistics"
                            | "politics"
                            | "ethics"
                            | "genetics"
                            | "kinetics"
                            | "mechanics"
                            | "optics"
                            | "acoustics"
                            | "dynamics"
                            | "thermodynamics"
                            | "aerodynamics"
                            | "hydrodynamics"
                            | "electronics"
                            | "robotics"
                            | "analytics"
                            | "metrics"
                            | "diagnostics"
                            | "logistics"
                            | "tactics"
                            | "civics"
                            | "classics"
                            | "comics"
                            | "ceramics"
                            | "cosmetics"
                            | "gymnastics"
                            | "athletics"
                            | "pediatrics"
                            | "obstetrics"
                            | "orthopedics"
                            | "psychiatrics"
                            | "semantics"
                            | "pragmatics"
                            | "phonetics"
                            | "phonemics"
                            | "syntactics"
                            | "combinatorics"
                            | "bioinformatics"
                            | "genomics"
                            | "proteomics"
                            | "ergonomics"
                            | "headquarters"
                            | "crossroads"
                            | "barracks"
                            | "gallows"
                            | "summons"
                            | "corps"
                            | "chassis"
                            | "debris"
                            | "precis"
                            | "bourgeois"
                            | "clothes"
                            | "scissors"
                            | "trousers"
                            | "pants"
                            | "glasses"
                            | "pliers"
                            | "tongs"
                            | "tweezers"
                            | "binoculars"
                            | "shears"
                            | "premises"
                            | "auspices"
                            | "outskirts"
                            | "remains"
                            | "thanks"
                            | "goods"
                            | "odds"
                            | "grounds"
                            | "savings"
                            | "earnings"
                            | "findings"
                            | "surroundings"
                            | "proceedings"
                            | "belongings"
                            | "data"
                            | "media"
                            | "criteria"
                            | "phenomena"
                            | "bacteria"
                            | "alumni"
                            | "people"
                            | "police"
                            | "cattle"
                    )
                    && !next.lower.ends_with("ics")
                    && !next.lower.ends_with("itis")
                    && !next.lower.ends_with("sis")
                    && !next.lower.ends_with("ous")
                    && tokens.get(i + 2).is_none_or(|n2| {
                        !n2.is_word()
                            || (!n2.has_entry(MorphTag::NOUN)
                                && !n2.has_entry(MorphTag::PROPER_NOUN)
                                && !n2.has_entry(MorphTag::ADJ)
                                && (n2.has_entry(MorphTag::VERB)
                                    || n2.has_entry(MorphTag::PREP)
                                    || (n2.has_entry(MorphTag::CONJ)
                                        && !(n2.lower == "and"
                                            && tokens.get(i + 3).is_some_and(|n3| {
                                                n3.has_entry(MorphTag::NOUN)
                                                    && !n3.has_entry(
                                                        MorphTag::VERB | MorphTag::BASE_FORM,
                                                    )
                                            })
                                            && tokens
                                                .get(i + 4)
                                                .is_some_and(|n4| n4.has_entry(MorphTag::NOUN))))
                                    || n2.has_entry(MorphTag::MODAL)))
                    })
                    && let Some(lid) = next.lemma_matching(MorphTag::NOUN | MorphTag::PLURAL)
                    && let Some(sg) = doc.lexicon.inflect(
                        lid,
                        MorphTag::NOUN | MorphTag::SINGULAR,
                        MorphTag::EMPTY,
                    )
                    && !sg.eq_ignore_ascii_case(&next.text)
                {
                    out.push(Finding::new(
                        next.range.clone(),
                        "en.article-plural",
                        Kind::Grammar,
                        format!("Use singular “{sg}” after “{}”.", tok.text),
                        vec![match_case(&next.text, sg)],
                    ));
                }

                // 20. Modal + "be" + bare verb instead of past participle ("would be decrease" -> "decreased")
                if w == "be"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "will"
                            | "would"
                            | "can"
                            | "could"
                            | "should"
                            | "must"
                            | "may"
                            | "might"
                            | "to"
                            | "please"
                    )
                    && let Some(next) = tokens.get(i + 1)
                    && next.is_word()
                    && !next.is_capitalized
                    && next.has_entry(MorphTag::VERB | MorphTag::BASE_FORM)
                    && !next.has_entry(MorphTag::PAST_PART)
                    && !next.has_entry(MorphTag::PRES_PART)
                    && !next.has_entry(MorphTag::ADJ)
                    && !next.has_entry(MorphTag::ADV)
                    && !next.has_entry(MorphTag::PREP)
                    && !next.has_entry(MorphTag::DET)
                    && !next.has_entry(MorphTag::PRON)
                    && (!next.has_entry(MorphTag::NOUN)
                        || (tokens
                            .get(i.wrapping_sub(2))
                            .is_none_or(|p2| p2.lower != "there")
                            && matches!(
                                next.lower.as_str(),
                                "decrease"
                                    | "increase"
                                    | "reduce"
                                    | "improve"
                                    | "remove"
                                    | "replace"
                                    | "produce"
                                    | "destroy"
                                    | "create"
                                    | "develop"
                                    | "resolve"
                                    | "solve"
                                    | "affect"
                                    | "confirm"
                                    | "verify"
                                    | "detect"
                                    | "prevent"
                                    | "avoid"
                                    | "protect"
                                    | "accept"
                                    | "reject"
                                    | "select"
                                    | "collect"
                                    | "connect"
                                    | "publish"
                                    | "establish"
                                    | "achieve"
                                    | "obtain"
                                    | "provide"
                                    | "include"
                                    | "exclude"
                                    | "require"
                                    | "allow"
                                    | "enable"
                                    | "ensure"
                                    | "explain"
                                    | "describe"
                                    | "discuss"
                                    | "consider"
                                    | "compare"
                                    | "combine"
                                    | "divide"
                                    | "convert"
                                    | "transform"
                                    | "translate"
                                    | "evaluate"
                                    | "examine"
                                    | "observe"
                                    | "identify"
                                    | "determine"
                                    | "discover"
                                    | "perform"
                                    | "conduct"
                                    | "implement"
                                    | "apply"
                                    | "adopt"
                                    | "employ"
                                    | "maintain"
                                    | "preserve"
                                    | "restore"
                                    | "cancel"
                                    | "complete"
                                    | "delete"
                                    | "install"
                                    | "prepare"
                            )
                            && tokens.get(i + 2).is_none_or(|n2| {
                                !n2.is_word()
                                    || n2.has_entry(MorphTag::ADV)
                                    || (n2.has_entry(MorphTag::PREP) && n2.lower != "of")
                                    || n2.has_entry(MorphTag::CONJ)
                            })))
                    && let Some(lid) = next.lemma_matching(MorphTag::VERB)
                    && let Some(vbn) = doc.lexicon.inflect(
                        lid,
                        MorphTag::VERB | MorphTag::PAST_PART,
                        MorphTag::EMPTY,
                    )
                    && !vbn.eq_ignore_ascii_case(&next.text)
                {
                    out.push(Finding::new(
                        next.range.clone(),
                        "en.passive-participle",
                        Kind::Grammar,
                        "Use the past participle after “be”.",
                        vec![match_case(&next.text, vbn)],
                    ));
                }

                // 21. Singular noun + "who" + plural verb ("a person who are" -> "is")
                if w == "who"
                    && i >= 2
                    && matches!(
                        tokens[i - 2].lower.as_str(),
                        "a" | "an" | "one" | "every" | "each"
                    )
                    && tokens[i - 1].has_entry(MorphTag::NOUN | MorphTag::SINGULAR)
                    && !tokens[i - 1].has_entry(MorphTag::NOUN | MorphTag::PLURAL)
                    && let Some(verb) = tokens.get(i + 1)
                    && matches!(verb.lower.as_str(), "are" | "were" | "have")
                {
                    let fix = match verb.lower.as_str() {
                        "are" => "is",
                        "were" => "was",
                        _ => "has",
                    };
                    out.push(Finding::new(
                        verb.range.clone(),
                        "en.relative-agreement",
                        Kind::Grammar,
                        format!("Use singular “{fix}” to match “{}”.", tokens[i - 1].text),
                        vec![match_case(&verb.text, fix)],
                    ));
                }

                // 22. Object pronoun case after unambiguous prepositions/transitive verbs
                //     ("help they to" -> "them", "with he" -> "him", "for they" -> "them").
                if matches!(w, "they" | "he" | "she" | "we")
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "help"
                            | "helps"
                            | "helped"
                            | "helping"
                            | "give"
                            | "gives"
                            | "gave"
                            | "tell"
                            | "tells"
                            | "told"
                            | "ask"
                            | "asks"
                            | "asked"
                            | "teach"
                            | "teaches"
                            | "taught"
                            | "allow"
                            | "allows"
                            | "allowed"
                            | "encourage"
                            | "encourages"
                            | "encouraged"
                            | "with"
                            | "for"
                            | "from"
                            | "between"
                            | "among"
                            | "against"
                            | "without"
                            | "about"
                    )
                    && tokens.get(i + 1).is_none_or(|n| {
                        !n.is_word()
                            || n.lower == "to"
                            || (n.has_entry(MorphTag::PREP) && n.lower != "like")
                            || matches!(
                                n.lower.as_str(),
                                "and" | "or" | "in" | "on" | "at" | "with" | "for" | "from"
                            )
                    })
                {
                    let obj = match w {
                        "they" => "them",
                        "he" => "him",
                        "she" => "her",
                        "we" => "us",
                        _ => unreachable!(),
                    };
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.pronoun-case",
                        Kind::Grammar,
                        format!("Use the object pronoun “{obj}” here."),
                        vec![match_case(&tok.text, obj)],
                    ));
                }

                // 23. High-precision English confusables & fixed expressions:
                //     "have/has/had mad <det>" -> "made", "I'm don with" -> "done",
                //     "points of views" -> "points of view", "use to <VB>" -> "used to",
                //     "is/are/was/were suppose to" -> "supposed to", "some one" -> "someone",
                //     "to her the/a/my/your/our/their" -> "hear".
                if w == "mad"
                    && i > 0
                    && matches!(tokens[i - 1].lower.as_str(), "have" | "has" | "had")
                    && tokens.get(i + 1).is_some_and(|n| {
                        matches!(
                            n.lower.as_str(),
                            "a" | "an"
                                | "the"
                                | "some"
                                | "many"
                                | "this"
                                | "that"
                                | "it"
                                | "me"
                                | "us"
                                | "them"
                        )
                    })
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.confusable",
                        Kind::Grammar,
                        "Did you mean the past participle “made”?",
                        vec![match_case(&tok.text, "made")],
                    ));
                }
                if w == "don"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "i'm"
                            | "am"
                            | "is"
                            | "are"
                            | "was"
                            | "were"
                            | "be"
                            | "been"
                            | "have"
                            | "has"
                            | "had"
                    )
                    && tokens.get(i + 1).is_none_or(|n| {
                        !n.is_word() || matches!(n.lower.as_str(), "with" | "by" | "for" | "in")
                    })
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.confusable",
                        Kind::Grammar,
                        "Did you mean “done”?",
                        vec![match_case(&tok.text, "done")],
                    ));
                }
                if w == "her"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "to" | "can"
                            | "could"
                            | "will"
                            | "would"
                            | "didn't"
                            | "don't"
                            | "doesn't"
                            | "cannot"
                            | "can't"
                    )
                    && tokens.get(i + 1).is_some_and(|n| {
                        matches!(
                            n.lower.as_str(),
                            "the" | "a" | "an" | "that" | "this" | "what" | "about" | "from"
                        )
                    })
                    && (tokens[i - 1].lower != "to"
                        || (i >= 2
                            && matches!(
                                tokens[i - 2].lower.as_str(),
                                "like"
                                    | "want"
                                    | "wants"
                                    | "wanted"
                                    | "need"
                                    | "needs"
                                    | "needed"
                                    | "able"
                                    | "unable"
                                    | "hard"
                                    | "easy"
                                    | "difficult"
                                    | "happy"
                                    | "glad"
                                    | "sorry"
                                    | "wait"
                            )))
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.confusable",
                        Kind::Grammar,
                        "Did you mean the verb “hear”?",
                        vec![match_case(&tok.text, "hear")],
                    ));
                }
                if w == "points"
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "of")
                    && tokens.get(i + 2).is_some_and(|n| n.lower == "views")
                {
                    out.push(Finding::new(
                        tok.range.start..tokens[i + 2].range.end,
                        "en.idiom",
                        Kind::Grammar,
                        "The plural of “point of view” is “points of view”.",
                        vec![match_case(&tok.text, "points of view")],
                    ));
                }
                if w == "suppose"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "am" | "is" | "are" | "was" | "were" | "be" | "been" | "not"
                    )
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "to")
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.verb-form",
                        Kind::Grammar,
                        "Use “supposed to”.",
                        vec![match_case(&tok.text, "supposed")],
                    ));
                }
                if w == "use"
                    && i > 0
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "i" | "you" | "he" | "she" | "we" | "they"
                    )
                    // Require clause-start or non-relative conjunction before the subject pronoun
                    // so contact relatives ("The method we use to solve...") and modal questions
                    // ("Which tool can we use to test?") are never flagged.
                    && (i == 1
                        || !tokens[i - 2].is_word()
                        || matches!(
                            tokens[i - 2].lower.as_str(),
                            "and" | "but" | "so" | "because" | "when" | "while" | "if"
                                | "although" | "though" | "since" | "before" | "after"
                        ))
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "to")
                    && tokens.get(i + 2).is_some_and(|n| {
                        n.is_word() && n.has_entry(MorphTag::VERB | MorphTag::BASE_FORM)
                    })
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.verb-form",
                        Kind::Grammar,
                        "Use “used to” for past habits.",
                        vec![match_case(&tok.text, "used")],
                    ));
                }
                if w == "some"
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "one")
                    && (tokens.get(i + 2).is_some_and(|n| {
                        n.is_word()
                            && (n.has_entry(MorphTag::VERB | MorphTag::FINITE)
                                || n.has_entry(MorphTag::MODAL)
                                || n.lower == "who")
                    }) || (i > 0
                        && matches!(
                            tokens[i - 1].lower.as_str(),
                            "to" | "for" | "with" | "from" | "by" | "about" | "of"
                        )
                        && tokens.get(i + 2).is_none_or(|n| !n.is_word())))
                {
                    out.push(Finding::new(
                        tok.range.start..tokens[i + 1].range.end,
                        "en.compound",
                        Kind::Grammar,
                        "Write “someone” as one word.",
                        vec![match_case(&tok.text, "someone")],
                    ));
                }
                // "did/do/does a mistake" -> "made/make/makes a mistake"
                if matches!(w, "did" | "do" | "does")
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "a")
                    && tokens.get(i + 2).is_some_and(|n| {
                        matches!(n.lower.as_str(), "mistake" | "decision" | "choice")
                    })
                {
                    let fix = match w {
                        "did" => "made",
                        "does" => "makes",
                        _ => "make",
                    };
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.collocation",
                        Kind::Grammar,
                        format!("Use “{fix}” with “{}”.", tokens[i + 2].text),
                        vec![match_case(&tok.text, fix)],
                    ));
                }
                // "no fly zone" -> "no-fly zone", "There fore" -> "Therefore", "each others" -> "each other's"
                if w == "no"
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "fly")
                    && tokens
                        .get(i + 2)
                        .is_some_and(|n| matches!(n.lower.as_str(), "zone" | "zones" | "list"))
                {
                    out.push(Finding::new(
                        tok.range.start..tokens[i + 1].range.end,
                        "en.compound",
                        Kind::Grammar,
                        "Hyphenate “no-fly”.",
                        vec![match_case(&tok.text, "no-fly")],
                    ));
                }
                if w == "there" && tokens.get(i + 1).is_some_and(|n| n.lower == "fore") {
                    out.push(Finding::new(
                        tok.range.start..tokens[i + 1].range.end,
                        "en.compound",
                        Kind::Grammar,
                        "Write “therefore” as one word.",
                        vec![match_case(&tok.text, "therefore")],
                    ));
                }
                if w == "each" && tokens.get(i + 1).is_some_and(|n| n.lower == "others") {
                    out.push(Finding::new(
                        tokens[i + 1].range.clone(),
                        "en.possessive",
                        Kind::Grammar,
                        "Use the possessive “each other's”.",
                        vec![match_case(&tokens[i + 1].text, "other's")],
                    ));
                }
                if w == "all"
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "and")
                    && tokens.get(i + 2).is_some_and(|n| n.lower == "all")
                    && is_clause_start(tokens, i)
                {
                    out.push(Finding::new(
                        tok.range.start..tokens[i + 2].range.end,
                        "en.idiom",
                        Kind::Grammar,
                        "The idiom is “all in all”.",
                        vec![match_case(&tok.text, "all in all")],
                    ));
                }
                if w == "force" && tokens.get(i + 1).is_some_and(|n| n.lower == "feed") {
                    out.push(Finding::new(
                        tok.range.start..tokens[i + 1].range.end,
                        "en.compound",
                        Kind::Grammar,
                        "Hyphenate “force-feed”.",
                        vec![match_case(&tok.text, "force-feed")],
                    ));
                }

                // 25. Passive `be`/`been`/`is`/`are`/`was`/`were` + irregular past-only VBD
                //     ("will be took" -> "taken", "was wrote" -> "written", "were gave" -> "given").
                if matches!(w, "be" | "been" | "is" | "are" | "was" | "were")
                    && !closes_relative_clause(tokens, i)
                    && let Some(next) = tokens.get(i + 1)
                    && next.is_word()
                    && !next.is_capitalized
                {
                    let pp_fix = match next.lower.as_str() {
                        "took" => Some("taken"),
                        "wrote" => Some("written"),
                        "gave" => Some("given"),
                        "broke" => Some("broken"),
                        "chose" => Some("chosen"),
                        "drove" => Some("driven"),
                        "ate" => Some("eaten"),
                        "forgot" => Some("forgotten"),
                        "froze" => Some("frozen"),
                        "knew" => Some("known"),
                        "spoke" => Some("spoken"),
                        "stole" => Some("stolen"),
                        "threw" => Some("thrown"),
                        "wore" => Some("worn"),
                        "shook" => Some("shaken"),
                        "forbade" => Some("forbidden"),
                        "forgave" => Some("forgiven"),
                        "hid" => Some("hidden"),
                        _ => None,
                    };
                    if let Some(fix) = pp_fix {
                        out.push(Finding::new(
                            next.range.clone(),
                            "en.passive-participle",
                            Kind::Grammar,
                            format!("Use the past participle “{fix}” after “{}”.", tok.text),
                            vec![match_case(&next.text, fix)],
                        ));
                    }
                }

                // 26. Infinitive `to` + unambiguous irregular past-only VBD followed by an object
                //     pronoun/determiner/adv/punct ("to sent them" -> "send", "to wrote a" -> "write").
                //     Guard stranded prepositional `to` in contact/relative clauses
                //     ("The person I spoke to told me", "The agency we applied to sent us a letter").
                let stranded_rel_to = i >= 2
                    && tokens[i - 1].is_word()
                    && (closes_relative_clause(tokens, i - 1)
                        || matches!(
                            tokens[i - 1].lower.as_str(),
                            "spoke"
                                | "talked"
                                | "applied"
                                | "wrote"
                                | "listened"
                                | "belonged"
                                | "referred"
                                | "replied"
                                | "responded"
                                | "went"
                                | "came"
                                | "led"
                                | "pointed"
                                | "turned"
                                | "moved"
                                | "returned"
                                | "agreed"
                                | "objected"
                                | "contributed"
                                | "subscribed"
                                | "committed"
                                | "dedicated"
                                | "devoted"
                                | "exposed"
                                | "related"
                                | "compared"
                                | "connected"
                                | "attached"
                                | "linked"
                                | "added"
                                | "sent"
                                | "gave"
                                | "handed"
                                | "showed"
                                | "explained"
                                | "introduced"
                                | "married"
                                | "engaged"
                        ));
                if w == "to"
                    && !stranded_rel_to
                    && let Some(next) = tokens.get(i + 1)
                    && next.is_word()
                    && !next.is_capitalized
                    && tokens.get(i + 2).is_some_and(|n2| {
                        !n2.is_word()
                            || matches!(
                                n2.lower.as_str(),
                                "me" | "him"
                                    | "her"
                                    | "us"
                                    | "them"
                                    | "it"
                                    | "you"
                                    | "a"
                                    | "an"
                                    | "the"
                                    | "this"
                                    | "that"
                                    | "these"
                                    | "those"
                                    | "my"
                                    | "our"
                                    | "their"
                                    | "his"
                                    | "your"
                                    | "some"
                                    | "more"
                                    | "about"
                                    | "with"
                                    | "in"
                                    | "on"
                                    | "out"
                                    | "up"
                                    | "down"
                                    | "back"
                                    | "away"
                                    | "over"
                            )
                    })
                {
                    let inf_fix = match next.lower.as_str() {
                        "sent" => Some("send"),
                        "wrote" => Some("write"),
                        "took" => Some("take"),
                        "gave" => Some("give"),
                        "went" => Some("go"),
                        "came" => Some("come"),
                        "ate" => Some("eat"),
                        "spoke" => Some("speak"),
                        "chose" => Some("choose"),
                        "drove" => Some("drive"),
                        "forgot" => Some("forget"),
                        "knew" => Some("know"),
                        "stole" => Some("steal"),
                        "threw" => Some("throw"),
                        "wore" => Some("wear"),
                        "bought" => Some("buy"),
                        "brought" => Some("bring"),
                        "caught" => Some("catch"),
                        "taught" => Some("teach"),
                        "told" => Some("tell"),
                        _ => None,
                    };
                    if let Some(fix) = inf_fix {
                        out.push(Finding::new(
                            next.range.clone(),
                            "en.base-verb",
                            Kind::Grammar,
                            format!("Use the base verb “{fix}” after “to”."),
                            vec![match_case(&next.text, fix)],
                        ));
                    }
                }

                // 28. Comparative + "that" -> "than" before a number or comparative anchor
                //     ("greater that 10 meters" -> "than", "more that 50%" -> "than").
                if matches!(
                    w,
                    "greater"
                        | "higher"
                        | "lower"
                        | "larger"
                        | "smaller"
                        | "older"
                        | "younger"
                        | "faster"
                        | "slower"
                        | "longer"
                        | "shorter"
                        | "bigger"
                        | "heavier"
                        | "cheaper"
                        | "stronger"
                        | "weaker"
                        | "wider"
                        | "deeper"
                        | "more"
                        | "less"
                        | "fewer"
                        | "better"
                        | "worse"
                ) && let Some(that_tok) = tokens.get(i + 1)
                    && that_tok.lower == "that"
                    && let Some(after) = tokens.get(i + 2)
                    && (after
                        .text
                        .chars()
                        .next()
                        .is_some_and(|c| c.is_ascii_digit())
                        || matches!(
                            after.lower.as_str(),
                            "before" | "expected" | "usual" | "ever"
                        ))
                {
                    out.push(Finding::new(
                        that_tok.range.clone(),
                        "en.comparative-than",
                        Kind::Grammar,
                        "Use “than” for comparisons.",
                        vec![match_case(&that_tok.text, "than")],
                    ));
                }

                // 30. Inverted existential agreement ("Is there too many people?" -> "Are",
                //     "Was there many students?" -> "Were").
                if matches!(w, "is" | "was")
                    && is_clause_start(tokens, i)
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "there")
                    && tokens.get(i + 2).is_some_and(|n2| {
                        matches!(
                            n2.lower.as_str(),
                            "many"
                                | "several"
                                | "numerous"
                                | "few"
                                | "two"
                                | "three"
                                | "four"
                                | "five"
                                | "six"
                                | "seven"
                                | "eight"
                                | "nine"
                                | "ten"
                                | "lots"
                        ) || (matches!(n2.lower.as_str(), "too" | "so" | "very" | "how")
                            && tokens
                                .get(i + 3)
                                .is_some_and(|n3| matches!(n3.lower.as_str(), "many" | "few")))
                    })
                {
                    let fix = if w == "is" { "are" } else { "were" };
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.existential-agreement",
                        Kind::Grammar,
                        format!("Use plural “{fix}” here."),
                        vec![match_case(&tok.text, fix)],
                    ));
                }

                // 31. Indefinite article before strictly uncountable nouns
                //     ("an advice" -> "advice", "a homework" -> "homework", "an equipment" -> "equipment")
                //     when NOT modifying a following countable noun ("an information system").
                if matches!(w, "a" | "an")
                    && let Some(next) = tokens.get(i + 1)
                    && next.is_word()
                    && !next.is_capitalized
                    && matches!(
                        next.lower.as_str(),
                        "homework"
                            | "equipment"
                            | "furniture"
                            | "luggage"
                            | "baggage"
                            | "advice"
                            | "information"
                            | "software"
                    )
                    && tokens.get(i + 2).is_none_or(|n2| {
                        !n2.is_word()
                            || (!n2.has_entry(MorphTag::NOUN)
                                && !n2.has_entry(MorphTag::PROPER_NOUN)
                                && !n2.has_entry(MorphTag::ADJ))
                    })
                {
                    out.push(Finding::new(
                        tok.range.start..next.range.end,
                        "en.uncountable-article",
                        Kind::Grammar,
                        format!(
                            "“{}” is uncountable and does not take “{}”.",
                            next.text, tok.text
                        ),
                        vec![match_case(&tok.text, &next.text)],
                    ));
                }

                // 32. High-precision confusables & phrases ("all the sudden", "as oppose to",
                //     "far be it for me", "lot's of", "Further more", "use there idea",
                //     "will effect our", "has bee", "have red a", "ie.", "PHD", "We'Re").
                if w == "all"
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "the")
                    && tokens.get(i + 2).is_some_and(|n| n.lower == "sudden")
                {
                    out.push(Finding::new(
                        tok.range.start..tokens[i + 2].range.end,
                        "en.idiom",
                        Kind::Grammar,
                        "The standard phrase is “all of a sudden”.",
                        vec![match_case(&tok.text, "all of a sudden")],
                    ));
                }
                if w == "as"
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "oppose")
                    && tokens.get(i + 2).is_some_and(|n| n.lower == "to")
                {
                    out.push(Finding::new(
                        tok.range.start..tokens[i + 2].range.end,
                        "en.idiom",
                        Kind::Grammar,
                        "Use “as opposed to”.",
                        vec![match_case(&tok.text, "as opposed to")],
                    ));
                }
                if w == "far"
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "be")
                    && tokens.get(i + 2).is_some_and(|n| n.lower == "it")
                    && tokens.get(i + 3).is_some_and(|n| n.lower == "for")
                    && tokens.get(i + 4).is_some_and(|n| n.lower == "me")
                {
                    out.push(Finding::new(
                        tokens[i + 3].range.clone(),
                        "en.idiom",
                        Kind::Grammar,
                        "The idiom is “far be it from me”.",
                        vec!["from".to_owned()],
                    ));
                }
                if w == "all"
                    && is_clause_start(tokens, i)
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "though")
                {
                    out.push(Finding::new(
                        tok.range.start..tokens[i + 1].range.end,
                        "en.compound",
                        Kind::Grammar,
                        "Write “although” as one word.",
                        vec![match_case(&tok.text, "although")],
                    ));
                }
                if w == "further"
                    && is_clause_start(tokens, i)
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "more")
                    && !tokens
                        .get(i + 2)
                        .is_some_and(|n2| n2.has_entry(MorphTag::ADJ))
                {
                    out.push(Finding::new(
                        tok.range.start..tokens[i + 1].range.end,
                        "en.compound",
                        Kind::Grammar,
                        "Write “furthermore” as one word.",
                        vec![match_case(&tok.text, "furthermore")],
                    ));
                }
                if w == "more"
                    && is_clause_start(tokens, i)
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "over")
                    && tokens.get(i + 2).is_some_and(|n| n.is_punct(","))
                {
                    out.push(Finding::new(
                        tok.range.start..tokens[i + 1].range.end,
                        "en.compound",
                        Kind::Grammar,
                        "Write “moreover” as one word.",
                        vec![match_case(&tok.text, "moreover")],
                    ));
                }
                if matches!(w, "lot's" | "lot’s")
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "of")
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.possessive",
                        Kind::Grammar,
                        "Use “lots of” without an apostrophe.",
                        vec![match_case(&tok.text, "lots")],
                    ));
                }
                if w == "firstly"
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "of")
                    && tokens.get(i + 2).is_some_and(|n| n.lower == "all")
                {
                    out.push(Finding::new(
                        tok.range.start..tokens[i + 2].range.end,
                        "en.idiom",
                        Kind::Grammar,
                        "Use “first of all”.",
                        vec![match_case(&tok.text, "first of all")],
                    ));
                }
                if w == "beat"
                    && is_clause_start(tokens, i)
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "regards")
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.confusable",
                        Kind::Grammar,
                        "Did you mean “best regards”?",
                        vec![match_case(&tok.text, "best")],
                    ));
                }
                if w == "out"
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "of")
                    && tokens.get(i + 2).is_some_and(|n| n.lower == "sigh")
                {
                    out.push(Finding::new(
                        tokens[i + 2].range.clone(),
                        "en.confusable",
                        Kind::Grammar,
                        "Did you mean “out of sight”?",
                        vec![match_case(&tokens[i + 2].text, "sight")],
                    ));
                }
                if w == "bases"
                    && i >= 3
                    && tokens[i - 3].lower == "on"
                    && tokens[i - 2].lower == "a"
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "daily"
                            | "weekly"
                            | "monthly"
                            | "yearly"
                            | "regular"
                            | "permanent"
                            | "temporary"
                            | "voluntary"
                    )
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.confusable",
                        Kind::Grammar,
                        "Use singular “basis” here.",
                        vec![match_case(&tok.text, "basis")],
                    ));
                }
                if w == "word"
                    && tokens.get(i + 1).is_some_and(|n| n.lower == "war")
                    && tokens.get(i + 2).is_some_and(|n| {
                        matches!(
                            n.lower.as_str(),
                            "i" | "ii" | "iii" | "1" | "2" | "one" | "two"
                        )
                    })
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.confusable",
                        Kind::Grammar,
                        "Did you mean “World War”?",
                        vec![match_case(&tok.text, "world")],
                    ));
                }
                if w == "word"
                    && i >= 3
                    && tokens[i - 1].lower == "the"
                    && tokens[i - 2].lower == "in"
                    && tokens.get(i + 1).is_none_or(|n| !n.is_word())
                    && tokens[..i - 2].iter().rev().take(4).any(|t| {
                        matches!(
                            t.lower.as_str(),
                            "best"
                                | "worst"
                                | "biggest"
                                | "largest"
                                | "highest"
                                | "oldest"
                                | "smallest"
                                | "fastest"
                                | "richest"
                                | "poorest"
                                | "longest"
                                | "tallest"
                                | "greatest"
                        )
                    })
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.confusable",
                        Kind::Grammar,
                        "Did you mean “world”?",
                        vec![match_case(&tok.text, "world")],
                    ));
                }
                if w == "bee"
                    && i > 0
                    && matches!(tokens[i - 1].lower.as_str(), "have" | "has" | "had")
                    && tokens.get(i + 1).is_some_and(|n| {
                        n.is_word()
                            && (n.has_entry(MorphTag::PAST_PART)
                                || n.has_entry(MorphTag::PRES_PART)
                                || n.has_entry(MorphTag::ADV)
                                || n.has_entry(MorphTag::ADJ))
                    })
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.confusable",
                        Kind::Grammar,
                        "Did you mean “been”?",
                        vec![match_case(&tok.text, "been")],
                    ));
                }
                if w == "red"
                    && i > 0
                    && matches!(tokens[i - 1].lower.as_str(), "have" | "has" | "had")
                    && tokens.get(i + 1).is_some_and(|n| {
                        matches!(
                            n.lower.as_str(),
                            "a" | "an"
                                | "the"
                                | "this"
                                | "that"
                                | "my"
                                | "your"
                                | "his"
                                | "her"
                                | "our"
                                | "their"
                                | "some"
                                | "many"
                                | "several"
                        )
                    })
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.confusable",
                        Kind::Grammar,
                        "Did you mean “read”?",
                        vec![match_case(&tok.text, "read")],
                    ));
                }
                if w == "effect"
                    && i > 0
                    && !tokens[i - 1].is_capitalized
                    && !(i >= 2
                        && matches!(
                            tokens[i - 2].lower.as_str(),
                            "a" | "an"
                                | "the"
                                | "free"
                                | "good"
                                | "ill"
                                | "iron"
                                | "strong"
                                | "weak"
                        ))
                    && matches!(
                        tokens[i - 1].lower.as_str(),
                        "will"
                            | "would"
                            | "can"
                            | "could"
                            | "may"
                            | "might"
                            | "must"
                            | "should"
                            | "shall"
                            | "does"
                            | "did"
                            | "don't"
                            | "doesn't"
                            | "didn't"
                    )
                    && tokens.get(i + 1).is_some_and(|n| {
                        matches!(
                            n.lower.as_str(),
                            "us" | "them"
                                | "me"
                                | "you"
                                | "him"
                                | "her"
                                | "it"
                                | "people"
                                | "students"
                                | "children"
                                | "society"
                                | "our"
                                | "their"
                                | "my"
                                | "your"
                                | "his"
                                | "its"
                        )
                    })
                {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.confusable",
                        Kind::Grammar,
                        "Use the verb “affect” here.",
                        vec![match_case(&tok.text, "affect")],
                    ));
                }
                if w == "ie"
                    && tokens.get(i + 1).is_some_and(|n| n.is_punct("."))
                    && (i == 0 || !tokens[i - 1].is_punct("."))
                {
                    out.push(Finding::new(
                        tok.range.start..tokens[i + 1].range.end,
                        "en.abbreviation",
                        Kind::Punctuation,
                        "Write “i.e.” with two periods.",
                        vec!["i.e.".to_owned()],
                    ));
                }
                if tok.text == "PHD" {
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.casing",
                        Kind::Capitalization,
                        "Standard capitalization is “PhD”.",
                        vec!["PhD".to_owned()],
                    ));
                } else if tok.text == "PH"
                    && tokens.get(i + 1).is_some_and(|n| n.is_punct("."))
                    && tokens.get(i + 2).is_some_and(|n| n.text == "D")
                    && tokens.get(i + 3).is_some_and(|n| n.is_punct("."))
                {
                    out.push(Finding::new(
                        tok.range.start..tokens[i + 3].range.end,
                        "en.casing",
                        Kind::Capitalization,
                        "Standard capitalization is “Ph.D.”.",
                        vec!["Ph.D.".to_owned()],
                    ));
                }
                // Mixed-case contractions ("We'Re" -> "We're", "it'S" -> "it's", "don'T" -> "don't").
                if let Some((left, right)) = tok.text.split_once(['\'', '’'])
                    && !left.is_empty()
                    && !right.is_empty()
                    && !tok.is_all_caps
                    && right.chars().next().is_some_and(char::is_uppercase)
                    && matches!(
                        w,
                        "i'm"
                            | "i've"
                            | "i'll"
                            | "i'd"
                            | "we're"
                            | "we've"
                            | "we'll"
                            | "we'd"
                            | "you're"
                            | "you've"
                            | "you'll"
                            | "you'd"
                            | "they're"
                            | "they've"
                            | "they'll"
                            | "they'd"
                            | "it's"
                            | "he's"
                            | "she's"
                            | "that's"
                            | "what's"
                            | "there's"
                            | "here's"
                            | "don't"
                            | "doesn't"
                            | "didn't"
                            | "can't"
                            | "won't"
                            | "isn't"
                            | "aren't"
                            | "wasn't"
                            | "weren't"
                            | "hasn't"
                            | "haven't"
                            | "hadn't"
                            | "couldn't"
                            | "wouldn't"
                            | "shouldn't"
                    )
                {
                    let apo = if tok.text.contains('’') { "’" } else { "'" };
                    let fixed = format!("{left}{apo}{}", right.to_lowercase());
                    out.push(Finding::new(
                        tok.range.clone(),
                        "en.casing",
                        Kind::Capitalization,
                        "Lowercase the letter after the apostrophe.",
                        vec![fixed],
                    ));
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// 5. Opt-in academic style linter (`options.style = true`)
// ---------------------------------------------------------------------------

struct StyleLinter;

impl Linter for StyleLinter {
    fn lint(&self, doc: &Document<'_>, out: &mut Vec<Finding>) {
        const PHRASES: &[(&[&str], &str, &str)] = &[
            (
                &["in", "order", "to"],
                "to",
                "Consider tightening “in order to” to “to”.",
            ),
            (
                &["due", "to", "the", "fact", "that"],
                "because",
                "Consider tightening “due to the fact that” to “because”.",
            ),
            (
                &["at", "this", "point", "in", "time"],
                "now",
                "Consider tightening “at this point in time” to “now”.",
            ),
            (
                &["in", "the", "event", "that"],
                "if",
                "Consider tightening “in the event that” to “if”.",
            ),
            (
                &["very", "unique"],
                "unique",
                "“Unique” is already absolute; consider removing “very”.",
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
                            "en.style.wordy",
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
