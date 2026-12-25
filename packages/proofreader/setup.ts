// Provision trusted language data once and compile compact ZLEX binary
// morphological lexicons. The Rust library never uses the network.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = import.meta.dir;
const data = join(root, 'data');
const cache = join(root, 'target', 'downloads');
const offline = process.argv.includes('--offline');
await mkdir(cache, { recursive: true });

// Bit layout must stay in sync with src/morph.rs
const M = {
  NOUN: 1n << 0n,
  PROPER_NOUN: 1n << 1n,
  VERB: 1n << 2n,
  AUXILIARY: 1n << 3n,
  MODAL: 1n << 4n,
  ADJ: 1n << 5n,
  ADV: 1n << 6n,
  DET: 1n << 7n,
  PRON: 1n << 8n,
  PREP: 1n << 9n,
  CONJ: 1n << 10n,
  SUB_CONJ: 1n << 11n,
  INTERJ: 1n << 12n,
  NUM: 1n << 13n,
  PARTICLE: 1n << 14n,
  OTHER: 1n << 15n,

  SINGULAR: 1n << 16n,
  PLURAL: 1n << 17n,

  MASCULINE: 1n << 18n,
  FEMININE: 1n << 19n,
  NEUTER: 1n << 20n,

  NOMINATIVE: 1n << 21n,
  ACCUSATIVE: 1n << 22n,
  DATIVE: 1n << 23n,
  GENITIVE: 1n << 24n,

  FIRST: 1n << 25n,
  SECOND: 1n << 26n,
  THIRD: 1n << 27n,

  FINITE: 1n << 28n,
  INFINITIVE: 1n << 29n,
  PAST_PART: 1n << 30n,
  PRES_PART: 1n << 31n,
  IMPERATIVE: 1n << 32n,
  BASE_FORM: 1n << 33n,

  PRESENT: 1n << 34n,
  PAST: 1n << 35n,
  FUTURE: 1n << 36n,
  IMPERFECT: 1n << 37n,

  INDICATIVE: 1n << 38n,
  SUBJUNCTIVE: 1n << 39n,
  CONDITIONAL: 1n << 40n,

  POSITIVE: 1n << 41n,
  COMPARATIVE: 1n << 42n,
  SUPERLATIVE: 1n << 43n,

  DEFINITE: 1n << 44n,
  INDEFINITE: 1n << 45n,
  POSSESSIVE: 1n << 46n,
  DEMONSTRATIVE: 1n << 47n,
  RELATIVE: 1n << 48n,
  INTERROGATIVE: 1n << 49n,
  REFLEXIVE: 1n << 50n,
  SUBJECT_PRON: 1n << 51n,
  OBJECT_PRON: 1n << 52n,
  UNCOUNTABLE: 1n << 53n,
  PREDICATIVE: 1n << 54n,
  ADJ_DEF: 1n << 55n,
  ADJ_IND: 1n << 56n,
  ADJ_SOL: 1n << 57n,
  PREP_DAT: 1n << 58n,
  PREP_AKK: 1n << 59n,
  PREP_GEN: 1n << 60n,
  AUX_AVOIR: 1n << 61n,
  AUX_ETRE: 1n << 62n,
  SUBORD_VERB: 1n << 63n,
} as const;

const CASE_MASK = M.NOMINATIVE | M.ACCUSATIVE | M.DATIVE | M.GENITIVE;
const ADJ_DECL_MASK = M.ADJ_DEF | M.ADJ_IND | M.ADJ_SOL;

async function download(
  url: string,
  digest: string,
  filename: string,
): Promise<Uint8Array> {
  const path = join(cache, digest);
  const cached = Bun.file(path);
  const verify = (bytes: Uint8Array) =>
    createHash('sha256').update(bytes).digest('hex') === digest;
  // A published source bundle supplies the exact inputs. Never silently
  // substitute a cached file or fetch a replacement for a corrupt one.
  const bundled = Bun.file(join(root, 'inputs', filename));
  if (await bundled.exists()) {
    const bytes = await bundled.bytes();
    if (!verify(bytes)) throw new Error(`Checksum mismatch for ${filename}`);
    return bytes;
  }
  if (await cached.exists()) {
    const bytes = await cached.bytes();
    if (verify(bytes)) return bytes;
  }
  if (offline)
    throw new Error(
      `Missing or corrupt input ${filename}. Run bun setup.ts to populate the cache.`,
    );
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} fetching ${url}`);
  const bytes = await response.bytes();
  if (!verify(bytes)) throw new Error(`Checksum mismatch for ${url}`);
  await Bun.write(path, bytes);
  return bytes;
}

const dictionaries = [
  [
    'en',
    '4.0.0',
    '160cba5e6c0230d43d70b0c929e498566ff2c3c4bcf840318d98ce28e31ee756',
  ],
  [
    'en-gb',
    '3.0.0',
    '67b3ac7f78c31408927b9e4e4f55bbd6a338ae6596a5c09bd937e471694fa218',
  ],
  [
    'de',
    '3.0.0',
    '50b5640b33c276a49cc15f426f2d31ee5faf397f4a27e92b1678e77f43f8d14a',
  ],
  [
    'fr',
    '3.0.0',
    'b20ab69249881bc36b1dcdfbfd2df226660a7cecc95f2cf122714008b491c78e',
  ],
] as const;

// Keep build inputs alongside runtime data for redistribution compliance.
const sources = [
  [
    'igerman98-20161207.tar.bz2',
    'https://www.j3e.de/ispell/igerman98/dict/igerman98-20161207.tar.bz2',
    '17296f03c5fea62d76ecc530ebe80f6adc430278f58d472dc1842d71612960a8',
  ],
  [
    'en.zip',
    'https://f000.backblazeb2.com/file/nlprule/en.zip',
    '57a0ded6f3becbb669835c0ef9a8841c642cd809c005357ff48bf5c6319adf01',
  ],
  [
    'de.zip',
    'https://f000.backblazeb2.com/file/nlprule/de.zip',
    '7b6db2dfed10811651ad1cd344affc8162b4ad5b33269e2623c39ccd7c89fd75',
  ],
  [
    'french-pos-dict.tar.gz',
    'https://codeload.github.com/languagetool-org/french-pos-dict/tar.gz/ff11b571918809d8ae39669a9c815c71c1d9fb6c',
    'dd60173754f50fe65b830740149c9fca39bcda1e794cfe9537c7f45f679d7a45',
  ],
] as const;

function mapEnTag(tag: string): bigint {
  switch (tag) {
    case 'NN':
      return M.NOUN | M.SINGULAR;
    case 'NN:U':
      return M.NOUN | M.SINGULAR | M.UNCOUNTABLE;
    case 'NN:UN':
      return M.NOUN | M.SINGULAR | M.UNCOUNTABLE;
    case 'NNS':
      return M.NOUN | M.PLURAL;
    case 'NNP':
      return M.PROPER_NOUN | M.SINGULAR;
    case 'NNPS':
      return M.PROPER_NOUN | M.PLURAL;
    case 'VB':
      return M.VERB | M.BASE_FORM | M.INFINITIVE;
    case 'VBP':
      return M.VERB | M.FINITE | M.PRESENT;
    case 'VBZ':
      return M.VERB | M.FINITE | M.PRESENT | M.THIRD | M.SINGULAR;
    case 'VBD':
      return M.VERB | M.FINITE | M.PAST;
    case 'VBN':
      return M.VERB | M.PAST_PART;
    case 'VBG':
      return M.VERB | M.PRES_PART;
    case 'MD':
      return M.MODAL | M.FINITE;
    case 'JJ':
      return M.ADJ | M.POSITIVE;
    case 'JJR':
      return M.ADJ | M.COMPARATIVE;
    case 'JJS':
      return M.ADJ | M.SUPERLATIVE;
    case 'RB':
      return M.ADV | M.POSITIVE;
    case 'RBR':
      return M.ADV | M.COMPARATIVE;
    case 'RBS':
      return M.ADV | M.SUPERLATIVE;
    case 'DT':
    case 'PDT':
      return M.DET;
    case 'PRP':
      return M.PRON;
    case 'PRP$':
      return M.DET | M.POSSESSIVE;
    case 'WDT':
    case 'WP':
      return M.PRON | M.RELATIVE | M.INTERROGATIVE;
    case 'WP$':
      return M.DET | M.POSSESSIVE | M.RELATIVE;
    case 'WRB':
      return M.ADV | M.RELATIVE | M.INTERROGATIVE;
    case 'IN':
      return M.PREP;
    case 'TO':
      return M.PARTICLE | M.PREP;
    case 'CC':
      return M.CONJ;
    case 'EX':
      return M.PRON;
    case 'CD':
      return M.NUM;
    case 'RP':
      return M.PARTICLE;
    case 'UH':
      return M.INTERJ;
    default:
      return 0n;
  }
}

function mapDeTag(rawTag: string): bigint {
  const tag = rawTag.split(' ')[0];
  const parts = tag.split(':');
  const head = parts[0];
  let bits = 0n;

  switch (head) {
    case 'SUB':
      bits |= M.NOUN;
      break;
    case 'EIG':
      bits |= M.PROPER_NOUN;
      break;
    case 'VER':
      bits |= M.VERB;
      if (parts.includes('AUX')) bits |= M.AUXILIARY;
      if (parts.includes('MOD')) bits |= M.MODAL;
      if (parts.includes('INF')) bits |= M.INFINITIVE;
      if (parts.includes('PA2')) bits |= M.PAST_PART;
      if (parts.includes('PA1')) bits |= M.PRES_PART;
      if (parts.includes('IMP')) bits |= M.IMPERATIVE | M.FINITE;
      if (parts.includes('PRÄ')) bits |= M.FINITE | M.PRESENT | M.INDICATIVE;
      if (parts.includes('PRT')) bits |= M.FINITE | M.PAST | M.INDICATIVE;
      if (parts.includes('KJ1')) bits |= M.FINITE | M.PRESENT | M.SUBJUNCTIVE;
      if (parts.includes('KJ2')) bits |= M.FINITE | M.PAST | M.SUBJUNCTIVE;
      if (parts.includes('NEB')) bits |= M.SUBORD_VERB;
      break;
    case 'PA1':
      bits |= M.ADJ | M.PRES_PART;
      break;
    case 'PA2':
      bits |= M.ADJ | M.PAST_PART;
      break;
    case 'ADJ':
      bits |= M.ADJ;
      break;
    case 'ADV':
      bits |= M.ADV;
      break;
    case 'ART':
      bits |= M.DET;
      if (parts.includes('DEF')) bits |= M.DEFINITE;
      if (parts.includes('IND')) bits |= M.INDEFINITE;
      break;
    case 'PRO':
      bits |= M.PRON;
      if (parts.includes('POS')) bits |= M.POSSESSIVE;
      if (parts.includes('DEM')) bits |= M.DEMONSTRATIVE;
      if (parts.includes('REL')) bits |= M.RELATIVE;
      if (parts.includes('INR')) bits |= M.INTERROGATIVE;
      if (parts.includes('IND')) bits |= M.INDEFINITE;
      if (parts.includes('REF')) bits |= M.REFLEXIVE;
      if (parts.includes('BEG')) bits |= M.DET;
      break;
    case 'PRP':
      bits |= M.PREP;
      for (const p of parts.slice(1)) {
        if (p.includes('DAT')) bits |= M.PREP_DAT;
        if (p.includes('AKK')) bits |= M.PREP_AKK;
        if (p.includes('GEN')) bits |= M.PREP_GEN;
      }
      return bits;
    case 'KON':
      bits |= parts.includes('UNT') ? M.SUB_CONJ : M.CONJ;
      return bits;
    case 'NEG':
      return M.PARTICLE | M.ADV;
    case 'ZAL':
      return M.NUM;
    case 'INJ':
      return M.INTERJ;
    case 'ZUS':
      return M.PARTICLE;
    default:
      return 0n;
  }

  for (const p of parts.slice(1)) {
    switch (p) {
      case 'SIN':
        bits |= M.SINGULAR;
        break;
      case 'PLU':
        bits |= M.PLURAL;
        break;
      case 'MAS':
        bits |= M.MASCULINE;
        break;
      case 'FEM':
        bits |= M.FEMININE;
        break;
      case 'NEU':
        bits |= M.NEUTER;
        break;
      case 'NOM':
        bits |= M.NOMINATIVE;
        break;
      case 'AKK':
        bits |= M.ACCUSATIVE;
        break;
      case 'DAT':
        bits |= M.DATIVE;
        break;
      case 'GEN':
        bits |= M.GENITIVE;
        break;
      case '1':
        bits |= M.FIRST;
        break;
      case '2':
        bits |= M.SECOND;
        break;
      case '3':
        bits |= M.THIRD;
        break;
      case 'GRU':
        bits |= M.POSITIVE;
        break;
      case 'KOM':
        bits |= M.COMPARATIVE;
        break;
      case 'SUP':
        bits |= M.SUPERLATIVE;
        break;
      case 'PRD':
        bits |= M.PREDICATIVE;
        break;
      case 'DEF':
        bits |= M.ADJ_DEF;
        break;
      case 'IND':
        bits |= M.ADJ_IND;
        break;
      case 'SOL':
        bits |= M.ADJ_SOL;
        break;
    }
  }
  return bits;
}

function mapFrTag(tag: string): bigint {
  const parts = tag.split(' ');
  const head = parts[0];
  let bits = 0n;

  switch (head) {
    case 'N':
      bits |= M.NOUN;
      break;
    case 'Z':
      bits |= M.PROPER_NOUN;
      break;
    case 'J':
      bits |= M.ADJ;
      break;
    case 'D':
      bits |= M.DET;
      break;
    case 'P+D':
      bits |= M.PREP | M.DET;
      break;
    case 'P+R':
      bits |= M.PREP | M.PRON | M.RELATIVE;
      break;
    case 'P':
      return M.PREP;
    case 'A':
      bits |= M.ADV;
      if (parts.includes('inte')) bits |= M.INTERROGATIVE;
      return bits;
    case 'C':
      return parts.includes('sub') ? M.SUB_CONJ : M.CONJ;
    case 'I':
      return M.INTERJ;
    case 'K':
      return M.NUM;
    case 'R':
      bits |= M.PRON;
      if (parts.includes('suj')) bits |= M.SUBJECT_PRON;
      if (parts.includes('obj')) bits |= M.OBJECT_PRON;
      if (parts.includes('dem')) bits |= M.DEMONSTRATIVE;
      if (parts.includes('rel')) bits |= M.RELATIVE;
      if (parts.includes('inte')) bits |= M.INTERROGATIVE;
      break;
    case 'V':
      bits |= M.VERB;
      if (parts.includes('avoir')) bits |= M.AUXILIARY | M.AUX_AVOIR;
      if (parts.includes('etre')) bits |= M.AUXILIARY | M.AUX_ETRE;
      if (parts.includes('inf')) bits |= M.INFINITIVE;
      if (parts.includes('ppa')) bits |= M.PAST_PART;
      if (parts.includes('ppr')) bits |= M.PRES_PART;
      if (parts.includes('ind')) bits |= M.FINITE | M.INDICATIVE;
      if (parts.includes('sub')) bits |= M.FINITE | M.SUBJUNCTIVE;
      if (parts.includes('con')) bits |= M.FINITE | M.CONDITIONAL;
      if (parts.includes('imp')) bits |= M.FINITE | M.IMPERATIVE;
      if (parts.includes('pres')) bits |= M.PRESENT;
      if (parts.includes('impa')) bits |= M.PAST | M.IMPERFECT;
      if (parts.includes('psim')) bits |= M.PAST;
      if (parts.includes('futu')) bits |= M.FUTURE;
      break;
    default:
      return 0n;
  }

  for (const p of parts.slice(1)) {
    switch (p) {
      case 'm':
        bits |= M.MASCULINE;
        break;
      case 'f':
        bits |= M.FEMININE;
        break;
      case 'e':
        bits |= M.MASCULINE | M.FEMININE;
        break;
      case 's':
        bits |= M.SINGULAR;
        break;
      case 'p':
        bits |= M.PLURAL;
        break;
      case 'sp':
        bits |= M.SINGULAR | M.PLURAL;
        break;
      case '1':
        bits |= M.FIRST;
        break;
      case '2':
        bits |= M.SECOND;
        break;
      case '3':
        bits |= M.THIRD;
        break;
    }
  }
  return bits;
}

function encodeZlex(
  wordMap: Map<string, Map<string, bigint[]>>,
  freqMap: Map<string, number>,
): Uint8Array {
  const enc = new TextEncoder();
  // Sort surface forms in UTF-8 byte order (matches Rust `&[u8]::cmp`).
  const sortedWords = [...wordMap.keys()].sort((a, b) => {
    const ba = enc.encode(a);
    const bb = enc.encode(b);
    const len = Math.min(ba.length, bb.length);
    for (let i = 0; i < len; i++) {
      if (ba[i] !== bb[i]) return ba[i] - bb[i];
    }
    return ba.length - bb.length;
  });

  const lemmaToId = new Map<string, number>();
  const lemmas: string[] = [];
  const getLemmaId = (lemma: string): number => {
    let id = lemmaToId.get(lemma);
    if (id === undefined) {
      id = lemmas.length;
      lemmaToId.set(lemma, id);
      lemmas.push(lemma);
    }
    return id;
  };

  const wordBytesList: Uint8Array[] = [];
  const wordOffsets = new Uint32Array(sortedWords.length + 1);
  const wordFreq = new Uint16Array(sortedWords.length);
  const wordEntryOffsets = new Uint32Array(sortedWords.length + 1);
  const entryLemmas: number[] = [];
  const entryMorphs: bigint[] = [];

  let wordBytePos = 0;
  for (let i = 0; i < sortedWords.length; i++) {
    const w = sortedWords[i];
    const wb = enc.encode(w);
    wordOffsets[i] = wordBytePos;
    wordBytesList.push(wb);
    wordBytePos += wb.length;

    const rank = freqMap.get(w) ?? freqMap.get(w.toLowerCase()) ?? 65535;
    wordFreq[i] = Math.min(65535, Math.max(0, rank));
    wordEntryOffsets[i] = entryLemmas.length;

    const lemmaGroups = wordMap.get(w);
    if (lemmaGroups) {
      for (const [lemma, morphs] of lemmaGroups) {
        const lid = getLemmaId(lemma);
        for (const m of morphs) {
          entryLemmas.push(lid);
          entryMorphs.push(m);
        }
      }
    }
  }
  wordOffsets[sortedWords.length] = wordBytePos;
  wordEntryOffsets[sortedWords.length] = entryLemmas.length;

  const lemmaBytesList: Uint8Array[] = [];
  const lemmaOffsets = new Uint32Array(lemmas.length + 1);
  let lemmaBytePos = 0;
  for (let i = 0; i < lemmas.length; i++) {
    const lb = enc.encode(lemmas[i]);
    lemmaOffsets[i] = lemmaBytePos;
    lemmaBytesList.push(lb);
    lemmaBytePos += lb.length;
  }
  lemmaOffsets[lemmas.length] = lemmaBytePos;

  const wordCount = sortedWords.length;
  const lemmaCount = lemmas.length;
  const entryCount = entryLemmas.length;

  const totalSize =
    4 + // magic
    4 * 6 + // version, wordCount, lemmaCount, entryCount, wordBytesLen, lemmaBytesLen
    (wordCount + 1) * 4 +
    wordBytePos +
    wordCount * 2 +
    (wordCount + 1) * 4 +
    (lemmaCount + 1) * 4 +
    lemmaBytePos +
    entryCount * 12;

  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);
  let pos = 0;

  out.set([0x5a, 0x4c, 0x45, 0x58], pos); // "ZLEX"
  pos += 4;
  view.setUint32(pos, 1, true);
  pos += 4;
  view.setUint32(pos, wordCount, true);
  pos += 4;
  view.setUint32(pos, lemmaCount, true);
  pos += 4;
  view.setUint32(pos, entryCount, true);
  pos += 4;
  view.setUint32(pos, wordBytePos, true);
  pos += 4;
  view.setUint32(pos, lemmaBytePos, true);
  pos += 4;

  for (let i = 0; i < wordOffsets.length; i++) {
    view.setUint32(pos, wordOffsets[i], true);
    pos += 4;
  }
  for (const wb of wordBytesList) {
    out.set(wb, pos);
    pos += wb.length;
  }
  for (let i = 0; i < wordFreq.length; i++) {
    view.setUint16(pos, wordFreq[i], true);
    pos += 2;
  }
  for (let i = 0; i < wordEntryOffsets.length; i++) {
    view.setUint32(pos, wordEntryOffsets[i], true);
    pos += 4;
  }
  for (let i = 0; i < lemmaOffsets.length; i++) {
    view.setUint32(pos, lemmaOffsets[i], true);
    pos += 4;
  }
  for (const lb of lemmaBytesList) {
    out.set(lb, pos);
    pos += lb.length;
  }
  for (let i = 0; i < entryCount; i++) {
    view.setUint32(pos, entryLemmas[i], true);
    pos += 4;
    view.setBigUint64(pos, entryMorphs[i], true);
    pos += 8;
  }

  return gzipSync(out, { level: 6 });
}

function addEntry(
  wordMap: Map<string, Map<string, bigint[]>>,
  word: string,
  lemma: string,
  morph: bigint,
  mergeMask: bigint,
) {
  if (morph === 0n || !word || word === '-') return;
  let byLemma = wordMap.get(word);
  if (!byLemma) {
    byLemma = new Map();
    wordMap.set(word, byLemma);
  }
  let list = byLemma.get(lemma);
  if (!list) {
    list = [morph];
    byLemma.set(lemma, list);
    return;
  }
  const key = morph & ~mergeMask;
  for (let i = 0; i < list.length; i++) {
    if ((list[i] & ~mergeMask) === key) {
      list[i] |= morph;
      return;
    }
  }
  list.push(morph);
}

function runText(cmd: string, args: string[]): string {
  const res = spawnSync(cmd, args, {
    maxBuffer: 400 * 1024 * 1024,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`Command failed: ${cmd} ${args.join(' ')}: ${res.stderr}`);
  }
  return res.stdout;
}

function readZipText(zipPath: string, member: string): string {
  if (process.platform === 'win32') {
    return runText('tar.exe', ['-xOf', zipPath, member]);
  }
  return runText('unzip', ['-p', zipPath, member]);
}

function compileEnLexicon(enZipPath: string): Uint8Array {
  const removed = new Set<string>();
  for (const line of readZipText(enZipPath, 'en/tags/removed.txt').split(
    '\n',
  )) {
    const s = line.trim();
    if (s && !s.startsWith('#')) removed.add(s);
  }
  const freqMap = new Map<string, number>();
  let rank = 0;
  for (const line of readZipText(enZipPath, 'en/common.txt').split('\n')) {
    const w = line.trim();
    if (w && !freqMap.has(w)) freqMap.set(w, rank++);
  }
  const wordMap = new Map<string, Map<string, bigint[]>>();
  for (const file of ['en/tags/output.dump', 'en/tags/added.txt']) {
    for (const line of readZipText(enZipPath, file).split('\n')) {
      if (!line || line.startsWith('#')) continue;
      if (removed.has(line.trim())) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const morph = mapEnTag(parts[2].trim());
      addEntry(wordMap, parts[0], parts[1], morph, 0n);
    }
  }
  return encodeZlex(wordMap, freqMap);
}

function compileDeLexicon(deZipPath: string): Uint8Array {
  const removed = new Set<string>();
  for (const line of readZipText(deZipPath, 'de/tags/removed.txt').split(
    '\n',
  )) {
    const s = line.trim();
    if (s && !s.startsWith('#')) removed.add(s);
  }
  const freqMap = new Map<string, number>();
  let rank = 0;
  for (const line of readZipText(deZipPath, 'de/common.txt').split('\n')) {
    const w = line.trim();
    if (w && !freqMap.has(w)) freqMap.set(w, rank++);
  }
  const wordMap = new Map<string, Map<string, bigint[]>>();
  // Merge identical entries differing only in Case or Adjective declension class
  // (lossless and shrinks DE from 4.68M raw lines to ~900k compact entries).
  const mergeMask = CASE_MASK | ADJ_DECL_MASK;
  for (const file of ['de/tags/output.dump', 'de/tags/added.txt']) {
    const raw = readZipText(deZipPath, file);
    let start = 0;
    while (start < raw.length) {
      let end = raw.indexOf('\n', start);
      if (end === -1) end = raw.length;
      const line = raw.slice(start, end).trim();
      start = end + 1;
      if (!line || line.startsWith('#')) continue;
      if (removed.has(line)) continue;
      const t1 = line.indexOf('\t');
      if (t1 <= 0) continue;
      const t2 = line.indexOf('\t', t1 + 1);
      if (t2 <= t1) continue;
      const word = line.slice(0, t1);
      const lemma = line.slice(t1 + 1, t2);
      const tag = line.slice(t2 + 1);
      const morph = mapDeTag(tag);
      addEntry(wordMap, word, lemma, morph, mergeMask);
    }
  }
  return encodeZlex(wordMap, freqMap);
}

async function compileFrLexicon(frTarPath: string): Promise<Uint8Array> {
  const archiveFiles = await new Bun.Archive(
    await Bun.file(frTarPath).bytes(),
  ).files();
  const findMember = async (suffix: string): Promise<string> => {
    for (const [name, file] of archiveFiles) {
      if (name.endsWith(suffix)) {
        return file.text();
      }
    }
    throw new Error(`Missing *${suffix} in ${frTarPath}`);
  };

  const removed = new Set<string>();
  for (const line of (await findMember('/lt-changes/removed.txt')).split(
    '\n',
  )) {
    const s = line.trim();
    if (s && !s.startsWith('#')) removed.add(s);
  }
  // Extract corpus frequency ranks from Grammalecte v7.0 lexique (sorted by freq descending).
  const freqTotals = new Map<string, number>();
  const lexique = await findMember(
    '/data/src-dict/lexique-grammalecte-fr-v7.0.txt',
  );
  for (const line of lexique.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const parts = line.split('\t');
    if (parts.length < 16) continue;
    const word = parts[2];
    const count = Number(parts[15]);
    if (!word || Number.isNaN(count)) continue;
    const prev = freqTotals.get(word) ?? 0;
    if (count > prev) freqTotals.set(word, count);
  }
  const freqMap = new Map<string, number>();
  const sortedFreq = [...freqTotals.entries()].sort((a, b) => b[1] - a[1]);
  for (let i = 0; i < Math.min(sortedFreq.length, 65000); i++) {
    freqMap.set(sortedFreq[i][0], i);
  }

  const wordMap = new Map<string, Map<string, bigint[]>>();
  for (const suffix of ['/data/src-dict/dict.txt', '/lt-changes/added.txt']) {
    for (const line of (await findMember(suffix)).split('\n')) {
      const s = line.trim();
      if (!s || s.startsWith('#') || removed.has(s)) continue;
      const parts = s.split('\t');
      if (parts.length < 3) continue;
      const morph = mapFrTag(parts[2]);
      addEntry(wordMap, parts[0], parts[1], morph, 0n);
    }
  }
  return encodeZlex(wordMap, freqMap);
}

const dictionaryInputs = dictionaries.map(([lang, version, digest]) => {
  const name = `dictionary-${lang}`;
  const file = `${name}-${version}.tgz`;
  return [
    file,
    `https://registry.npmjs.org/${name}/-/${file}`,
    digest,
    lang,
  ] as const;
});

// Export only verified, pinned inputs. The cache may also contain obsolete
// archives from older versions of the checker.
const exportIndex = process.argv.indexOf('--export-inputs');
if (exportIndex !== -1) {
  const dest = process.argv[exportIndex + 1];
  if (!dest || dest.startsWith('--'))
    throw new Error('Expected an output directory');
  await mkdir(dest);
  for (const [file, url, digest] of [...dictionaryInputs, ...sources]) {
    await Bun.write(join(dest, file), await download(url, digest, file));
  }
  process.exit(0);
}

const stage = join(root, 'target', `packs-${process.pid}`);
try {
  await cp(join(root, 'notices'), join(stage, 'notices'), { recursive: true });
  for (const [name, url, digest, lang] of dictionaryInputs) {
    const archive = await download(url, digest, name);
    const files = await new Bun.Archive(archive).files();
    for (const file of ['index.dic', 'index.aff', 'license']) {
      const entry = files.get(`package/${file}`);
      if (!entry) throw new Error(`Missing ${file} in ${name}`);
      await Bun.write(join(stage, lang, file), entry);
    }
  }
  for (const [file, url, digest] of sources) {
    await Bun.write(
      join(stage, 'sources', file),
      await download(url, digest, file),
    );
  }

  console.log('Compiling en/lexicon.zlex.gz...');
  const enZlex = compileEnLexicon(join(stage, 'sources', 'en.zip'));
  await Bun.write(join(stage, 'en', 'lexicon.zlex.gz'), enZlex);

  console.log('Compiling de/lexicon.zlex.gz...');
  const deZlex = compileDeLexicon(join(stage, 'sources', 'de.zip'));
  await Bun.write(join(stage, 'de', 'lexicon.zlex.gz'), deZlex);

  console.log('Compiling fr/lexicon.zlex.gz...');
  const frZlex = await compileFrLexicon(
    join(stage, 'sources', 'french-pos-dict.tar.gz'),
  );
  await Bun.write(join(stage, 'fr', 'lexicon.zlex.gz'), frZlex);

  console.log(
    `Compiled ZLEX lexicons: en=${(enZlex.length / 1e6).toFixed(2)}MB, de=${(deZlex.length / 1e6).toFixed(2)}MB, fr=${(frZlex.length / 1e6).toFixed(2)}MB`,
  );

  await rm(data, { recursive: true, force: true });
  await rename(stage, data);
} finally {
  await rm(stage, { recursive: true, force: true });
}
