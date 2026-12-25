//! Universal 64-bit morphological feature bitfield shared across all languages.

use std::ops::{BitAnd, BitOr, BitOrAssign};

/// Compact morphological tag packed into a single `u64`.
///
/// The bit layout is shared with `setup.ts` when compiling `ZLEX` lexicons.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub struct MorphTag(pub u64);

// Complete ZLEX v1 64-bit schema mirrored by `setup.ts`; keep unused bits
// defined so bit positions remain self-documenting and cannot drift.
#[allow(dead_code)]
impl MorphTag {
    pub const EMPTY: Self = Self(0);

    // Parts of speech (bits 0..=15)
    pub const NOUN: Self = Self(1 << 0);
    pub const PROPER_NOUN: Self = Self(1 << 1);
    pub const VERB: Self = Self(1 << 2);
    pub const AUXILIARY: Self = Self(1 << 3);
    pub const MODAL: Self = Self(1 << 4);
    pub const ADJ: Self = Self(1 << 5);
    pub const ADV: Self = Self(1 << 6);
    pub const DET: Self = Self(1 << 7);
    pub const PRON: Self = Self(1 << 8);
    pub const PREP: Self = Self(1 << 9);
    pub const CONJ: Self = Self(1 << 10);
    pub const SUB_CONJ: Self = Self(1 << 11);
    pub const INTERJ: Self = Self(1 << 12);
    pub const NUM: Self = Self(1 << 13);
    pub const PARTICLE: Self = Self(1 << 14);
    pub const OTHER: Self = Self(1 << 15);

    pub const POS_MASK: Self = Self(0xFFFF);

    // Number (bits 16..=17)
    pub const SINGULAR: Self = Self(1 << 16);
    pub const PLURAL: Self = Self(1 << 17);
    pub const NUMBER_MASK: Self = Self(Self::SINGULAR.0 | Self::PLURAL.0);

    // Gender (bits 18..=20)
    pub const MASCULINE: Self = Self(1 << 18);
    pub const FEMININE: Self = Self(1 << 19);
    pub const NEUTER: Self = Self(1 << 20);
    pub const GENDER_MASK: Self = Self(Self::MASCULINE.0 | Self::FEMININE.0 | Self::NEUTER.0);

    // Case (bits 21..=24)
    pub const NOMINATIVE: Self = Self(1 << 21);
    pub const ACCUSATIVE: Self = Self(1 << 22);
    pub const DATIVE: Self = Self(1 << 23);
    pub const GENITIVE: Self = Self(1 << 24);
    pub const CASE_MASK: Self =
        Self(Self::NOMINATIVE.0 | Self::ACCUSATIVE.0 | Self::DATIVE.0 | Self::GENITIVE.0);

    // Person (bits 25..=27)
    pub const FIRST: Self = Self(1 << 25);
    pub const SECOND: Self = Self(1 << 26);
    pub const THIRD: Self = Self(1 << 27);
    pub const PERSON_MASK: Self = Self(Self::FIRST.0 | Self::SECOND.0 | Self::THIRD.0);

    // VerbForm (bits 28..=33)
    pub const FINITE: Self = Self(1 << 28);
    pub const INFINITIVE: Self = Self(1 << 29);
    pub const PAST_PART: Self = Self(1 << 30);
    pub const PRES_PART: Self = Self(1 << 31);
    pub const IMPERATIVE: Self = Self(1 << 32);
    pub const BASE_FORM: Self = Self(1 << 33);

    // Tense (bits 34..=37)
    pub const PRESENT: Self = Self(1 << 34);
    pub const PAST: Self = Self(1 << 35);
    pub const FUTURE: Self = Self(1 << 36);
    pub const IMPERFECT: Self = Self(1 << 37);

    // Mood (bits 38..=40)
    pub const INDICATIVE: Self = Self(1 << 38);
    pub const SUBJUNCTIVE: Self = Self(1 << 39);
    pub const CONDITIONAL: Self = Self(1 << 40);

    // Degree (bits 41..=43)
    pub const POSITIVE: Self = Self(1 << 41);
    pub const COMPARATIVE: Self = Self(1 << 42);
    pub const SUPERLATIVE: Self = Self(1 << 43);

    // Fine-grained lexical/syntactic flags (bits 44..=63)
    pub const DEFINITE: Self = Self(1 << 44);
    pub const INDEFINITE: Self = Self(1 << 45);
    pub const POSSESSIVE: Self = Self(1 << 46);
    pub const DEMONSTRATIVE: Self = Self(1 << 47);
    pub const RELATIVE: Self = Self(1 << 48);
    pub const INTERROGATIVE: Self = Self(1 << 49);
    pub const REFLEXIVE: Self = Self(1 << 50);
    pub const SUBJECT_PRON: Self = Self(1 << 51);
    pub const OBJECT_PRON: Self = Self(1 << 52);
    pub const UNCOUNTABLE: Self = Self(1 << 53);
    pub const PREDICATIVE: Self = Self(1 << 54);
    pub const ADJ_DEF: Self = Self(1 << 55);
    pub const ADJ_IND: Self = Self(1 << 56);
    pub const ADJ_SOL: Self = Self(1 << 57);
    pub const PREP_DAT: Self = Self(1 << 58);
    pub const PREP_AKK: Self = Self(1 << 59);
    pub const PREP_GEN: Self = Self(1 << 60);
    pub const AUX_AVOIR: Self = Self(1 << 61);
    pub const AUX_ETRE: Self = Self(1 << 62);
    pub const SUBORD_VERB: Self = Self(1 << 63);

    pub const VERB_LIKE: Self = Self(Self::VERB.0 | Self::AUXILIARY.0 | Self::MODAL.0);

    #[inline]
    pub const fn contains(self, other: Self) -> bool {
        (self.0 & other.0) == other.0
    }

    #[inline]
    pub const fn intersects(self, other: Self) -> bool {
        (self.0 & other.0) != 0
    }

    #[inline]
    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }
}

impl BitOr for MorphTag {
    type Output = Self;
    #[inline]
    fn bitor(self, rhs: Self) -> Self {
        Self(self.0 | rhs.0)
    }
}

impl BitOrAssign for MorphTag {
    #[inline]
    fn bitor_assign(&mut self, rhs: Self) {
        self.0 |= rhs.0;
    }
}

impl BitAnd for MorphTag {
    type Output = Self;
    #[inline]
    fn bitand(self, rhs: Self) -> Self {
        Self(self.0 & rhs.0)
    }
}
