//! Compact pure-Rust binary morphological lexicon (`ZLEX` v1) with fast
//! forward lookup (`surface -> [(lemma, MorphTag)]`) and reverse inflection
//! synthesis (`(lemma, required_tags) -> surface`).

use crate::Error;
use crate::morph::MorphTag;
use flate2::read::GzDecoder;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;
use unicode_normalization::UnicodeNormalization;

const MAGIC: &[u8; 4] = b"ZLEX";
const VERSION: u32 = 1;
// The largest shipped lexicon expands to 32 MiB. Bound decompression
// before trusting counts and offsets read from a damaged installation.
const MAX_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LexEntry {
    pub lemma_id: u32,
    pub morph: MorphTag,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LemmaForm {
    pub word_id: u32,
    pub morph: MorphTag,
}

pub struct Lexicon {
    word_offsets: Vec<u32>,
    word_bytes: Vec<u8>,
    word_freq: Vec<u16>,
    word_entry_offsets: Vec<u32>,
    lemma_offsets: Vec<u32>,
    lemma_bytes: Vec<u8>,
    entries: Vec<LexEntry>,
    lemma_form_offsets: Vec<u32>,
    lemma_forms: Vec<LemmaForm>,
    /// Diacritic-folded lowercase -> best accented `word_id` (for O(1) accent-restoration suggestions).
    accent_index: HashMap<String, u32>,
}

impl Lexicon {
    pub fn load(path: &Path) -> Result<Self, Error> {
        let err = |reason: String| Error::Load {
            path: path.to_owned(),
            reason,
        };
        let file = File::open(path).map_err(|e| err(e.to_string()))?;
        let decoder = GzDecoder::new(BufReader::new(file));
        let mut buf = Vec::new();
        decoder
            .take(MAX_BYTES + 1)
            .read_to_end(&mut buf)
            .map_err(|e| err(e.to_string()))?;
        Self::from_bytes(&buf).map_err(err)
    }

    pub fn from_bytes(buf: &[u8]) -> Result<Self, String> {
        if buf.len() as u64 > MAX_BYTES {
            return Err("ZLEX lexicon too large".into());
        }
        let mut pos = 0usize;
        let take = |pos: &mut usize, n: usize| -> Result<&[u8], String> {
            let end = pos.checked_add(n).ok_or("lexicon offset overflow")?;
            if end > buf.len() {
                return Err("unexpected EOF reading ZLEX lexicon".into());
            }
            let slice = &buf[*pos..end];
            *pos = end;
            Ok(slice)
        };
        let read_u32 = |pos: &mut usize| -> Result<u32, String> {
            let b = take(pos, 4)?;
            Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        };

        let magic = take(&mut pos, 4)?;
        if magic != MAGIC {
            return Err("invalid ZLEX magic header".into());
        }
        let version = read_u32(&mut pos)?;
        if version != VERSION {
            return Err(format!("unsupported ZLEX version {version}"));
        }

        let word_count = read_u32(&mut pos)? as usize;
        let lemma_count = read_u32(&mut pos)? as usize;
        let entry_count = read_u32(&mut pos)? as usize;
        let word_bytes_len = read_u32(&mut pos)? as usize;
        let lemma_bytes_len = read_u32(&mut pos)? as usize;

        // Compute in u64 so malformed u32 counts cannot overflow even
        // on 32-bit hosts. The exact length also rules out trailing data.
        let expected = pos as u64
            + 12
            + 10 * word_count as u64
            + 4 * lemma_count as u64
            + word_bytes_len as u64
            + lemma_bytes_len as u64
            + 12 * entry_count as u64;
        if expected != buf.len() as u64 {
            return Err("ZLEX size mismatch".into());
        }

        let word_offsets = read_u32_vec(take(&mut pos, (word_count + 1) * 4)?)?;
        let word_bytes = take(&mut pos, word_bytes_len)?.to_vec();
        let word_freq = read_u16_vec(take(&mut pos, word_count * 2)?)?;
        let word_entry_offsets = read_u32_vec(take(&mut pos, (word_count + 1) * 4)?)?;
        let lemma_offsets = read_u32_vec(take(&mut pos, (lemma_count + 1) * 4)?)?;
        let lemma_bytes = take(&mut pos, lemma_bytes_len)?.to_vec();

        let words = validate_pool(&word_offsets, &word_bytes)?;
        validate_pool(&lemma_offsets, &lemma_bytes)?;
        if !word_offsets
            .windows(2)
            .map(|p| &words[p[0] as usize..p[1] as usize])
            .is_sorted_by(|a, b| a < b)
        {
            return Err("ZLEX words must be strictly sorted".into());
        }
        if word_entry_offsets[0] != 0
            || !word_entry_offsets.is_sorted()
            || word_entry_offsets[word_count] as usize != entry_count
        {
            return Err("entry offset table mismatch".into());
        }

        let raw_entries = take(&mut pos, entry_count * 12)?;
        let mut entries = Vec::with_capacity(entry_count);
        let mut lemma_counts = vec![0u32; lemma_count];
        for chunk in raw_entries.as_chunks::<12>().0 {
            let lemma_id = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            let morph = MorphTag(u64::from_le_bytes([
                chunk[4], chunk[5], chunk[6], chunk[7], chunk[8], chunk[9], chunk[10], chunk[11],
            ]));
            if (lemma_id as usize) >= lemma_count {
                return Err("lemma_id out of bounds".into());
            }
            entries.push(LexEntry { lemma_id, morph });
            lemma_counts[lemma_id as usize] += 1;
        }

        // Build compact CSR reverse index: lemma_id -> [(word_id, morph)].
        let mut lemma_form_offsets = Vec::with_capacity(lemma_count + 1);
        let mut acc = 0u32;
        for &count in &lemma_counts {
            lemma_form_offsets.push(acc);
            acc += count;
        }
        lemma_form_offsets.push(acc);

        let mut cursor = lemma_form_offsets[..lemma_count].to_vec();
        let mut lemma_forms = vec![
            LemmaForm {
                word_id: 0,
                morph: MorphTag::EMPTY,
            };
            entry_count
        ];
        for word_id in 0..word_count {
            let start = word_entry_offsets[word_id] as usize;
            let end = word_entry_offsets[word_id + 1] as usize;
            for entry in &entries[start..end] {
                let slot = &mut cursor[entry.lemma_id as usize];
                lemma_forms[*slot as usize] = LemmaForm {
                    word_id: word_id as u32,
                    morph: entry.morph,
                };
                *slot += 1;
            }
        }

        // Build a compact accent-folding index for words containing non-ASCII letters
        // (enables O(1) restoration of multi-accent typos like "securite" -> "sécurité").
        let mut accent_index: HashMap<String, u32> = HashMap::new();
        for word_id in 0..word_count {
            let start = word_offsets[word_id] as usize;
            let end = word_offsets[word_id + 1] as usize;
            let s = std::str::from_utf8(&word_bytes[start..end]).unwrap_or("");
            if s.is_ascii() || s.len() < 3 {
                continue;
            }
            let freq = word_freq[word_id];
            let folded = fold_ascii_lower(s);
            if folded.is_empty() || folded == s.to_lowercase() {
                continue;
            }
            accent_index
                .entry(folded)
                .and_modify(|existing| {
                    let prev_freq = word_freq[*existing as usize];
                    if freq < prev_freq {
                        *existing = word_id as u32;
                    }
                })
                .or_insert(word_id as u32);
        }

        Ok(Self {
            word_offsets,
            word_bytes,
            word_freq,
            word_entry_offsets,
            lemma_offsets,
            lemma_bytes,
            entries,
            lemma_form_offsets,
            lemma_forms,
            accent_index,
        })
    }

    #[inline]
    pub fn word_count(&self) -> usize {
        self.word_freq.len()
    }

    #[inline]
    pub fn word_str(&self, word_id: u32) -> &str {
        let idx = word_id as usize;
        let start = self.word_offsets[idx] as usize;
        let end = self.word_offsets[idx + 1] as usize;
        // Validated as UTF-8 on load.
        std::str::from_utf8(&self.word_bytes[start..end]).unwrap_or("")
    }

    #[inline]
    pub fn lemma_str(&self, lemma_id: u32) -> &str {
        let idx = lemma_id as usize;
        let start = self.lemma_offsets[idx] as usize;
        let end = self.lemma_offsets[idx + 1] as usize;
        std::str::from_utf8(&self.lemma_bytes[start..end]).unwrap_or("")
    }

    #[inline]
    pub fn find_word_id(&self, surface: &str) -> Option<u32> {
        let target = surface.as_bytes();
        let mut lo = 0usize;
        let mut hi = self.word_count();
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let start = self.word_offsets[mid] as usize;
            let end = self.word_offsets[mid + 1] as usize;
            match self.word_bytes[start..end].cmp(target) {
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
                std::cmp::Ordering::Equal => return Some(mid as u32),
            }
        }
        None
    }

    #[inline]
    pub fn lookup(&self, surface: &str) -> &[LexEntry] {
        let Some(id) = self.find_word_id(surface) else {
            return &[];
        };
        let idx = id as usize;
        let start = self.word_entry_offsets[idx] as usize;
        let end = self.word_entry_offsets[idx + 1] as usize;
        &self.entries[start..end]
    }

    /// Look up the highest-frequency accented word whose diacritic-folded lowercase
    /// matches `word` (e.g. `"securite"` -> `Some("sécurité")`).
    #[inline]
    pub fn find_accented(&self, word: &str) -> Option<&str> {
        let folded = fold_ascii_lower(word);
        let &id = self.accent_index.get(&folded)?;
        Some(self.word_str(id))
    }

    /// Frequency rank (`0` = most frequent, `u16::MAX` = unranked).
    #[inline]
    pub fn freq_rank(&self, surface: &str) -> u16 {
        if let Some(id) = self.find_word_id(surface) {
            return self.word_freq[id as usize];
        }
        let lower = surface.to_lowercase();
        if lower != surface
            && let Some(id) = self.find_word_id(&lower)
        {
            return self.word_freq[id as usize];
        }
        u16::MAX
    }

    #[inline]
    pub fn forms_for_lemma(&self, lemma_id: u32) -> &[LemmaForm] {
        let idx = lemma_id as usize;
        let start = self.lemma_form_offsets[idx] as usize;
        let end = self.lemma_form_offsets[idx + 1] as usize;
        &self.lemma_forms[start..end]
    }

    /// Synthesize the best surface form of `lemma_id` matching all `required`
    /// flags and none of `forbidden` flags, preferring higher-frequency forms.
    pub fn inflect(&self, lemma_id: u32, required: MorphTag, forbidden: MorphTag) -> Option<&str> {
        let mut best: Option<(u16, usize, &str)> = None;
        for form in self.forms_for_lemma(lemma_id) {
            if form.morph.contains(required) && !form.morph.intersects(forbidden) {
                let surface = self.word_str(form.word_id);
                let freq = self.word_freq[form.word_id as usize];
                let key = (freq, surface.len(), surface);
                if best.is_none_or(|b| key.0 < b.0 || (key.0 == b.0 && key.1 < b.1)) {
                    best = Some(key);
                }
            }
        }
        best.map(|(_, _, s)| s)
    }
}

fn validate_pool<'a>(offsets: &[u32], pool: &'a [u8]) -> Result<&'a str, String> {
    let strings = std::str::from_utf8(pool).map_err(|_| "non-UTF-8 string pool in ZLEX lexicon")?;
    if offsets.first() != Some(&0)
        || offsets.last().copied() != Some(strings.len() as u32)
        || !offsets.is_sorted()
        || offsets
            .iter()
            .any(|&i| !strings.is_char_boundary(i as usize))
    {
        return Err("invalid ZLEX string offsets".into());
    }
    Ok(strings)
}

fn fold_ascii_lower(s: &str) -> String {
    s.to_lowercase()
        .nfd()
        .filter(|&c| !matches!(c as u32, 0x0300..=0x036F))
        .collect()
}

fn read_u32_vec(bytes: &[u8]) -> Result<Vec<u32>, String> {
    if !bytes.len().is_multiple_of(4) {
        return Err("unaligned u32 slice".into());
    }
    Ok(bytes
        .as_chunks::<4>()
        .0
        .iter()
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect())
}

fn read_u16_vec(bytes: &[u8]) -> Result<Vec<u16>, String> {
    if !bytes.len().is_multiple_of(2) {
        return Err("unaligned u16 slice".into());
    }
    Ok(bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn two_words() -> Vec<u8> {
        let mut buf = b"ZLEX".to_vec();
        let ints = |values: &[u32]| {
            values
                .iter()
                .flat_map(|x| x.to_le_bytes())
                .collect::<Vec<_>>()
        };
        buf.extend(ints(&[1, 2, 1, 2, 3, 1, 0, 1, 3]));
        buf.extend("aé".as_bytes());
        buf.extend([0; 4]);
        buf.extend(ints(&[0, 1, 2, 0, 1]));
        buf.push(b'a');
        buf.extend([0; 24]);
        buf
    }

    #[test]
    fn rejects_damaged_tables_before_indexing() {
        let buf = two_words();
        assert_eq!(Lexicon::from_bytes(&buf).unwrap().word_str(1), "é");
        for end in 0..buf.len() {
            assert!(Lexicon::from_bytes(&buf[..end]).is_err());
        }
        // Huge header, nonzero origin, split UTF-8, descending entry
        // offsets, bad lemma pool and out-of-range lemma id.
        for (at, value) in [(8, u32::MAX), (28, 1), (32, 2), (51, 3), (59, 1), (68, 1)] {
            let mut bad = buf.clone();
            bad[at..at + 4].copy_from_slice(&value.to_le_bytes());
            assert!(Lexicon::from_bytes(&bad).is_err(), "offset {at}");
        }
        let mut unsorted = buf;
        unsorted[32..36].copy_from_slice(&2u32.to_le_bytes());
        unsorted[40..43].copy_from_slice("éa".as_bytes());
        assert!(Lexicon::from_bytes(&unsorted).is_err());
    }
}
