//! Contextual POS disambiguator (Brill-style) that narrows ambiguous lexicon
//! analyses using surrounding sentence context before linters run.

use crate::doc::{Document, TokenizerMode};
use crate::morph::MorphTag;

pub(crate) fn disambiguate(doc: &mut Document<'_>, mode: TokenizerMode) {
    match mode {
        TokenizerMode::English => disambiguate_en(doc),
        TokenizerMode::German => disambiguate_de(doc),
        TokenizerMode::French => disambiguate_fr(doc),
    }
}

fn disambiguate_en(doc: &mut Document<'_>) {
    for sent in doc.sentences.clone() {
        let range = sent.tokens;
        let len = range.end - range.start;
        if len == 0 {
            continue;
        }
        for offset in 0..len {
            let idx = range.start + offset;
            let prev_lower = (offset > 0).then(|| doc.tokens[idx - 1].lower.clone());
            let prev_morph = if offset > 0 {
                doc.tokens[idx - 1].morph
            } else {
                MorphTag::EMPTY
            };
            let next_morph = if offset + 1 < len {
                doc.tokens[idx + 1].morph
            } else {
                MorphTag::EMPTY
            };

            let tok = &mut doc.tokens[idx];
            if !tok.is_word() || tok.analyses.len() <= 1 {
                continue;
            }

            // Determiner / possessive followed by word -> strongly favor noun/adj/adv over finite verb.
            // Exclude demonstrative pronouns "this"/"that"/"these"/"those" (e.g., "This will give...",
            // "These may include...", "This casts doubt...") which routinely take a modal or finite verb directly.
            if let Some(ref pl) = prev_lower {
                if matches!(
                    pl.as_str(),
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
                        | "each"
                        | "every"
                        | "neither"
                        | "either"
                        | "some"
                        | "any"
                        | "several"
                        | "many"
                        | "few"
                        | "fewer"
                        | "no"
                ) {
                    if tok.has_entry(MorphTag::NOUN)
                        || tok.has_entry(MorphTag::ADJ)
                        || tok.has_entry(MorphTag::ADV)
                        || tok.has_entry(MorphTag::PAST_PART)
                        || tok.has_entry(MorphTag::PRES_PART)
                    {
                        tok.narrow(|e| {
                            e.morph.intersects(
                                MorphTag::NOUN
                                    | MorphTag::ADJ
                                    | MorphTag::ADV
                                    | MorphTag::PAST_PART
                                    | MorphTag::PRES_PART,
                            )
                        });
                    }
                } else if matches!(pl.as_str(), "to") && tok.has_entry(MorphTag::BASE_FORM) {
                    tok.narrow(|e| e.morph.contains(MorphTag::BASE_FORM));
                } else if matches!(
                    pl.as_str(),
                    "will"
                        | "would"
                        | "can"
                        | "could"
                        | "should"
                        | "shall"
                        | "must"
                        | "may"
                        | "might"
                ) && tok.has_entry(MorphTag::VERB)
                    && !(tok.has_entry(MorphTag::NOUN) && next_morph.contains(MorphTag::VERB))
                {
                    tok.narrow(|e| e.morph.contains(MorphTag::VERB));
                } else if matches!(pl.as_str(), "has" | "have" | "had")
                    && (tok.has_entry(MorphTag::PAST_PART) || tok.has_entry(MorphTag::PAST))
                {
                    tok.narrow(|e| {
                        e.morph
                            .intersects(MorphTag::PAST_PART | MorphTag::PAST | MorphTag::ADV)
                    });
                } else if matches!(pl.as_str(), "he" | "she" | "we" | "they" | "i" | "you")
                    && tok.has_entry(MorphTag::VERB_LIKE)
                    && !next_morph.contains(MorphTag::VERB)
                {
                    tok.narrow(|e| {
                        e.morph
                            .intersects(MorphTag::VERB_LIKE | MorphTag::ADV | MorphTag::MODAL)
                    });
                }
            }
            let _ = prev_morph;
        }
    }
}

fn disambiguate_de(doc: &mut Document<'_>) {
    for sent in doc.sentences.clone() {
        let range = sent.tokens;
        let len = range.end - range.start;
        for offset in 0..len {
            let idx = range.start + offset;
            let tok = &mut doc.tokens[idx];
            if !tok.is_word() {
                continue;
            }
            // In German, lowercase words are never nouns (except when checking noun-case separately).
            if !tok.is_capitalized && tok.analyses.len() > 1 {
                tok.narrow(|e| !e.morph.intersects(MorphTag::NOUN | MorphTag::PROPER_NOUN));
            }
            // Mid-sentence capitalized words are nouns/proper nouns/formal Sie/Ihr.
            if offset > 0
                && tok.is_capitalized
                && !matches!(
                    tok.lower.as_str(),
                    "sie" | "ihr" | "ihnen" | "ihre" | "ihrer"
                )
                && tok.has_entry(MorphTag::NOUN | MorphTag::EMPTY)
            {
                tok.narrow(|e| e.morph.intersects(MorphTag::NOUN | MorphTag::PROPER_NOUN));
            }
        }
    }
}

fn disambiguate_fr(doc: &mut Document<'_>) {
    for sent in doc.sentences.clone() {
        let range = sent.tokens;
        let len = range.end - range.start;
        for offset in 0..len {
            let idx = range.start + offset;
            let prev_lower = (offset > 0).then(|| doc.tokens[idx - 1].lower.clone());
            let prev2_is_subj = offset >= 2
                && matches!(
                    doc.tokens[idx - 2].lower.as_str(),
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
                );
            let tok = &mut doc.tokens[idx];
            if !tok.is_word() || tok.analyses.len() <= 1 {
                continue;
            }
            if let Some(ref pl) = prev_lower {
                if matches!(
                    pl.as_str(),
                    "le" | "la"
                        | "les"
                        | "l'"
                        | "un"
                        | "une"
                        | "des"
                        | "du"
                        | "ce"
                        | "cet"
                        | "cette"
                        | "ces"
                        | "mon"
                        | "ma"
                        | "mes"
                        | "ton"
                        | "ta"
                        | "tes"
                        | "son"
                        | "sa"
                        | "ses"
                        | "notre"
                        | "nos"
                        | "votre"
                        | "vos"
                        | "leur"
                        | "leurs"
                        | "chaque"
                        | "quelque"
                        | "quelques"
                        | "plusieurs"
                ) && (tok.has_entry(MorphTag::NOUN) || tok.has_entry(MorphTag::ADJ))
                {
                    if !prev2_is_subj {
                        tok.narrow(|e| {
                            e.morph
                                .intersects(MorphTag::NOUN | MorphTag::ADJ | MorphTag::ADV)
                        });
                    }
                } else if matches!(
                    pl.as_str(),
                    "je" | "j'" | "tu" | "il" | "elle" | "ils" | "elles"
                ) && tok.has_entry(MorphTag::VERB)
                {
                    tok.narrow(|e| {
                        e.morph
                            .intersects(MorphTag::VERB | MorphTag::PRON | MorphTag::ADV)
                    });
                }
            }
        }
    }
}
