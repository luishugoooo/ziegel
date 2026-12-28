//! Language-agnostic document model: Unicode-aware tokenizer, sentence
//! segmenter, and morphological lexicon attachment with compound fallback.

use crate::lexicon::{LexEntry, Lexicon};
use crate::morph::MorphTag;
use std::ops::Range;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenKind {
    Word,
    Number,
    Punctuation,
}

#[derive(Debug, Clone)]
pub struct Token {
    pub range: Range<usize>,
    pub kind: TokenKind,
    pub text: String,
    pub lower: String,
    pub is_capitalized: bool,
    pub is_all_caps: bool,
    pub is_elision: bool,
    /// True when no whitespace separated this token from the previous token.
    pub attached_left: bool,
    /// Morphological analyses attached from the lexicon (narrowed by disambiguator).
    pub analyses: Vec<LexEntry>,
    /// Union of all active `MorphTag`s across `analyses` for fast O(1) checks.
    pub morph: MorphTag,
    /// Original un-disambiguated union from the lexicon.
    pub raw_morph: MorphTag,
}

impl Token {
    #[inline]
    pub fn is_word(&self) -> bool {
        self.kind == TokenKind::Word
    }

    #[inline]
    pub fn is_punct(&self, s: &str) -> bool {
        self.kind == TokenKind::Punctuation && self.text == s
    }

    #[inline]
    pub fn has(&self, tag: MorphTag) -> bool {
        self.morph.contains(tag)
    }

    #[inline]
    pub fn any(&self, tag: MorphTag) -> bool {
        self.morph.intersects(tag)
    }

    #[inline]
    pub fn has_entry(&self, required: MorphTag) -> bool {
        self.analyses.iter().any(|e| e.morph.contains(required))
    }

    #[inline]
    pub fn lemma_matching(&self, required: MorphTag) -> Option<u32> {
        self.analyses
            .iter()
            .find(|e| e.morph.contains(required))
            .map(|e| e.lemma_id)
    }

    pub fn recompute_morph(&mut self) {
        let mut union = MorphTag::EMPTY;
        for a in &self.analyses {
            union |= a.morph;
        }
        self.morph = union;
    }

    /// Keep only analyses matching `pred`, if at least one analysis survives.
    pub fn narrow(&mut self, pred: impl Fn(&LexEntry) -> bool) {
        if self.analyses.iter().any(&pred) {
            self.analyses.retain(pred);
            self.recompute_morph();
        }
    }
}

#[derive(Debug, Clone)]
pub struct Sentence {
    /// Range of indices into `Document::tokens`.
    pub tokens: Range<usize>,
}

pub struct Document<'a> {
    pub text: &'a str,
    pub tokens: Vec<Token>,
    pub sentences: Vec<Sentence>,
    pub lexicon: &'a Lexicon,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenizerMode {
    English,
    German,
    French,
}

impl<'a> Document<'a> {
    pub fn analyze(text: &'a str, lexicon: &'a Lexicon, mode: TokenizerMode) -> Self {
        let mut tokens = tokenize(text, mode);
        attach_lexicon(&mut tokens, lexicon, mode);
        let sentences = segment_sentences(text, &tokens, mode);
        Self {
            text,
            tokens,
            sentences,
            lexicon,
        }
    }

    pub fn sentence_tokens(&self, sentence: &Sentence) -> &[Token] {
        &self.tokens[sentence.tokens.clone()]
    }

    pub fn gap_between(&self, left: &Token, right: &Token) -> &'a str {
        &self.text[left.range.end..right.range.start]
    }
}

fn is_apostrophe(c: char) -> bool {
    matches!(c, '\'' | '’')
}

fn is_french_elision_prefix(lower: &str) -> bool {
    matches!(
        lower,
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
    )
}

fn tokenize(text: &str, mode: TokenizerMode) -> Vec<Token> {
    let mut tokens = Vec::new();
    let mut iter = text.char_indices().peekable();
    let mut prev_end = 0usize;

    while let Some(&(start, ch)) = iter.peek() {
        if ch.is_whitespace() {
            iter.next();
            continue;
        }
        let attached_left = !tokens.is_empty() && start == prev_end;

        if ch.is_alphabetic() {
            let mut end = start + ch.len_utf8();
            iter.next();
            let mut split_elision = false;

            while let Some(&(idx, next_ch)) = iter.peek() {
                if next_ch.is_alphanumeric() || is_combining(next_ch) {
                    end = idx + next_ch.len_utf8();
                    iter.next();
                } else if next_ch == '\u{00AD}' {
                    let rest = &text[idx + next_ch.len_utf8()..];
                    if rest.chars().next().is_some_and(char::is_alphabetic) {
                        end = idx + next_ch.len_utf8();
                        iter.next();
                    } else {
                        break;
                    }
                } else if is_apostrophe(next_ch) {
                    let rest = &text[idx + next_ch.len_utf8()..];
                    let has_letter_after = rest.chars().next().is_some_and(char::is_alphabetic);
                    if !has_letter_after {
                        break;
                    }
                    let prefix_lower = text[start..idx].to_lowercase();
                    if mode == TokenizerMode::French && is_french_elision_prefix(&prefix_lower) {
                        // Emit the elided prefix including the apostrophe as its own token.
                        end = idx + next_ch.len_utf8();
                        iter.next();
                        split_elision = true;
                        break;
                    }
                    // Keep internal apostrophes in English contractions/possessives and
                    // non-elision French words like "aujourd'hui".
                    end = idx + next_ch.len_utf8();
                    iter.next();
                } else if next_ch == '-' {
                    let rest = &text[idx + 1..];
                    if rest.chars().next().is_some_and(char::is_alphabetic) {
                        // Keep hyphenated compounds together (e.g. "state-of-the-art", "long-term").
                        end = idx + 1;
                        iter.next();
                    } else {
                        break;
                    }
                } else {
                    break;
                }
            }

            let raw = &text[start..end];
            let clean = raw.replace('\u{00AD}', "");
            let lower = clean.replace('’', "'").to_lowercase();
            let first = clean.chars().next().unwrap_or(' ');
            let letter_count = clean.chars().filter(|c| c.is_alphabetic()).count();
            let is_capitalized = first.is_uppercase();
            let is_all_caps = letter_count >= 2
                && clean
                    .chars()
                    .filter(|c| c.is_alphabetic())
                    .all(char::is_uppercase);

            tokens.push(Token {
                range: start..end,
                kind: TokenKind::Word,
                text: raw.to_owned(),
                lower,
                is_capitalized,
                is_all_caps,
                is_elision: split_elision,
                attached_left,
                analyses: Vec::new(),
                morph: MorphTag::EMPTY,
                raw_morph: MorphTag::EMPTY,
            });
            prev_end = end;
        } else if ch.is_ascii_digit() {
            let mut end = start + ch.len_utf8();
            let mut has_alpha = false;
            iter.next();
            while let Some(&(idx, next_ch)) = iter.peek() {
                if next_ch.is_ascii_digit()
                    || (!has_alpha
                        && matches!(next_ch, '.' | ',')
                        && text[idx + 1..]
                            .chars()
                            .next()
                            .is_some_and(|c| c.is_ascii_digit()))
                {
                    end = idx + next_ch.len_utf8();
                    iter.next();
                } else if next_ch.is_alphabetic() {
                    has_alpha = true;
                    end = idx + next_ch.len_utf8();
                    iter.next();
                } else {
                    break;
                }
            }
            let raw = &text[start..end];
            if has_alpha {
                let lower = raw.to_lowercase();
                tokens.push(Token {
                    range: start..end,
                    kind: TokenKind::Word,
                    text: raw.to_owned(),
                    lower,
                    is_capitalized: false,
                    is_all_caps: false,
                    is_elision: false,
                    attached_left,
                    analyses: Vec::new(),
                    morph: MorphTag::EMPTY,
                    raw_morph: MorphTag::EMPTY,
                });
            } else {
                tokens.push(Token {
                    range: start..end,
                    kind: TokenKind::Number,
                    text: raw.to_owned(),
                    lower: raw.to_owned(),
                    is_capitalized: false,
                    is_all_caps: false,
                    is_elision: false,
                    attached_left,
                    analyses: Vec::new(),
                    morph: MorphTag::NUM,
                    raw_morph: MorphTag::NUM,
                });
            }
            prev_end = end;
        } else {
            let end = start + ch.len_utf8();
            iter.next();
            let raw = &text[start..end];
            tokens.push(Token {
                range: start..end,
                kind: TokenKind::Punctuation,
                text: raw.to_owned(),
                lower: raw.to_owned(),
                is_capitalized: false,
                is_all_caps: false,
                is_elision: false,
                attached_left,
                analyses: Vec::new(),
                morph: MorphTag::EMPTY,
                raw_morph: MorphTag::EMPTY,
            });
            prev_end = end;
        }
    }

    tokens
}

fn is_combining(c: char) -> bool {
    matches!(c as u32, 0x0300..=0x036F)
}

fn attach_lexicon(tokens: &mut [Token], lexicon: &Lexicon, mode: TokenizerMode) {
    for (idx, tok) in tokens.iter_mut().enumerate() {
        if tok.kind != TokenKind::Word {
            continue;
        }
        let normalized = tok.text.replace('’', "'").replace('\u{00AD}', "");
        let mut entries = lexicon.lookup(&normalized).to_vec();

        // Sentence-initial or capitalized words: also try lowercase (crucial for EN/FR
        // and for sentence-initial German non-nouns like "Seid", "Wir", "Dieser").
        let try_lower = match mode {
            TokenizerMode::German => {
                // Always try lowercase if sentence-initial or if exact lookup was empty;
                // mid-sentence capitalized words are nouns/proper nouns unless missing.
                idx == 0 || entries.is_empty()
            }
            TokenizerMode::English | TokenizerMode::French => true,
        };
        if try_lower && tok.lower != normalized {
            let lower_entries = lexicon.lookup(&tok.lower);
            for &e in lower_entries {
                if !entries.contains(&e) {
                    entries.push(e);
                }
            }
        }

        // French elided prefixes ("l'", "d'", "s'", "c'", "qu'"): look up both with
        // apostrophe ("l'") and normalized un-elided form if missing.
        if mode == TokenizerMode::French && tok.is_elision && entries.is_empty() {
            let expanded = match tok.lower.as_str() {
                "l'" => Some("le"),
                "d'" => Some("de"),
                "s'" => Some("se"),
                "c'" => Some("ce"),
                "j'" => Some("je"),
                "n'" => Some("ne"),
                "m'" => Some("me"),
                "t'" => Some("te"),
                "qu'" => Some("que"),
                "jusqu'" => Some("jusque"),
                "lorsqu'" => Some("lorsque"),
                "puisqu'" => Some("puisque"),
                "quoiqu'" => Some("quoique"),
                _ => None,
            };
            if let Some(word) = expanded {
                entries.extend_from_slice(lexicon.lookup(word));
            }
        }

        // German compound noun fallback: if a capitalized German word isn't found,
        // inherit gender/number/case from its rightmost known noun suffix
        // (e.g. "Stichprobengröße" -> "Größe", "Kontrollgruppe" -> "Gruppe").
        if mode == TokenizerMode::German
            && entries.is_empty()
            && tok.is_capitalized
            && let Some(compound) = german_compound_lookup(&tok.lower, lexicon)
        {
            entries = compound;
        }

        // Hyphenated word fallback (e.g. "state-of-the-art", "long-term"): check final part
        // for noun/adj features if full hyphenated form wasn't in the lexicon.
        if entries.is_empty()
            && let Some((_, tail)) = tok.lower.rsplit_once('-')
            && !tail.is_empty()
        {
            entries.extend_from_slice(lexicon.lookup(tail));
        }

        let mut union = MorphTag::EMPTY;
        for e in &entries {
            union |= e.morph;
        }
        tok.analyses = entries;
        tok.morph = union;
        tok.raw_morph = union;
    }
}

fn german_compound_lookup(lower: &str, lexicon: &Lexicon) -> Option<Vec<LexEntry>> {
    let chars: Vec<(usize, char)> = lower.char_indices().collect();
    if chars.len() < 7 {
        return None;
    }
    // Search longest suffix first (leaving at least 3 chars for the prefix).
    for &(byte_idx, _) in &chars[3..chars.len().saturating_sub(3)] {
        let suffix = &lower[byte_idx..];
        let mut cap = String::with_capacity(suffix.len() + 1);
        let mut sc = suffix.chars();
        if let Some(first) = sc.next() {
            cap.extend(first.to_uppercase());
            cap.push_str(sc.as_str());
        }
        let found = lexicon.lookup(&cap);
        let noun_entries: Vec<LexEntry> = found
            .iter()
            .copied()
            .filter(|e| e.morph.contains(MorphTag::NOUN))
            .collect();
        if !noun_entries.is_empty() {
            return Some(noun_entries);
        }
    }
    None
}

pub fn is_known_abbreviation(word_lower: &str) -> bool {
    matches!(
        word_lower,
        "al" | "abb"
            | "abs"
            | "allg"
            | "approx"
            | "apr"
            | "arab"
            | "art"
            | "aufl"
            | "av"
            | "avr"
            | "bd"
            | "bearb"
            | "bio"
            | "biol"
            | "bull"
            | "bzgl"
            | "bzw"
            | "ca"
            | "cf"
            | "ch"
            | "chap"
            | "chem"
            | "chr"
            | "cit"
            | "civ"
            | "coll"
            | "com"
            | "crim"
            | "dir"
            | "dr"
            | "dt"
            | "déc"
            | "ed"
            | "eds"
            | "eg"
            | "eigentl"
            | "engl"
            | "env"
            | "eq"
            | "eqs"
            | "etc"
            | "ev"
            | "ex"
            | "fasc"
            | "fig"
            | "figs"
            | "fn"
            | "frz"
            | "févr"
            | "geb"
            | "gest"
            | "ggf"
            | "griech"
            | "hebr"
            | "hg"
            | "hist"
            | "hrsg"
            | "ibid"
            | "ie"
            | "incl"
            | "insb"
            | "ital"
            | "janv"
            | "jh"
            | "jmd"
            | "jmdm"
            | "jmdn"
            | "juil"
            | "jur"
            | "kap"
            | "kath"
            | "lat"
            | "lit"
            | "loc"
            | "math"
            | "max"
            | "med"
            | "min"
            | "mio"
            | "mol"
            | "mr"
            | "mrd"
            | "mrs"
            | "ms"
            | "nat"
            | "no"
            | "nos"
            | "nov"
            | "nr"
            | "oct"
            | "op"
            | "p"
            | "phil"
            | "phys"
            | "pol"
            | "pp"
            | "prof"
            | "prot"
            | "psych"
            | "ref"
            | "refs"
            | "resp"
            | "russ"
            | "s"
            | "sec"
            | "secs"
            | "sept"
            | "seq"
            | "soc"
            | "sog"
            | "soz"
            | "span"
            | "sq"
            | "suiv"
            | "tab"
            | "techn"
            | "tel"
            | "trad"
            | "urspr"
            | "usw"
            | "vgl"
            | "vol"
            | "vols"
            | "vs"
            | "z"
            | "zit"
            | "zzt"
            | "éd"
            | "ökon"
    )
}

fn segment_sentences(text: &str, tokens: &[Token], mode: TokenizerMode) -> Vec<Sentence> {
    if tokens.is_empty() {
        return Vec::new();
    }
    let mut sentences = Vec::new();
    let mut start = 0usize;

    for i in 0..tokens.len() {
        let tok = &tokens[i];
        if tok.kind != TokenKind::Punctuation || !matches!(tok.text.as_str(), "." | "!" | "?") {
            continue;
        }
        let mut is_boundary = true;
        if tok.text == "." {
            // Skip abbreviations like "Fig.", "et al.", "vgl.", "Dr.", single initials "J.",
            // or German ordinal dates like "3. Mai".
            if i > 0 {
                let prev = &tokens[i - 1];
                if prev.kind == TokenKind::Word
                    && (is_known_abbreviation(&prev.lower)
                        || (prev.text.chars().count() == 1 && prev.is_capitalized))
                {
                    is_boundary = false;
                }
                if mode == TokenizerMode::German
                    && prev.kind == TokenKind::Number
                    && tokens.get(i + 1).is_some_and(|next| next.is_word())
                {
                    is_boundary = false;
                }
            }
            // Don't split on ellipsis ("...") or attached dots ("e.g.").
            if tokens
                .get(i + 1)
                .is_some_and(|next| next.attached_left && (next.is_punct(".") || next.is_word()))
            {
                is_boundary = false;
            }
        }
        if is_boundary {
            // Include any immediately attached closing quotes/parens.
            let mut end = i + 1;
            while end < tokens.len()
                && tokens[end].attached_left
                && matches!(
                    tokens[end].text.as_str(),
                    "\"" | "”" | "»" | ")" | "]" | "'"
                )
            {
                end += 1;
            }
            // Ensure whitespace or EOF follows.
            let has_break = end >= tokens.len()
                || text[tokens[end - 1].range.end..tokens[end].range.start]
                    .chars()
                    .any(char::is_whitespace);
            if has_break && end > start {
                sentences.push(Sentence { tokens: start..end });
                start = end;
            }
        }
    }

    if start < tokens.len() {
        sentences.push(Sentence {
            tokens: start..tokens.len(),
        });
    }
    sentences
}
