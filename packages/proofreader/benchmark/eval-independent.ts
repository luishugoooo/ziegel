// Independent external corpus evaluator (arXiv, HAL, Wikipedia, JFLEG,
// and LanguageTool XML grammar examples) with strict dev/test splits.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = import.meta.dir;
const target = resolve(root, '../target');
const cacheDir = join(target, 'eval-corpora');
const dataDir = resolve(root, '../data');
const native = join(target, 'release', 'proofreader-benchmark');
mkdirSync(cacheDir, { recursive: true });

interface PairCase {
  source: string;
  ruleId: string;
  category: string;
  bad: string;
  good: string;
  from: number;
  to: number;
}

interface CleanDoc {
  source: string;
  title: string;
  text: string;
}

interface JflegItem {
  src: string;
  refs: string[];
}

interface Issue {
  from: number;
  to: number;
  rule: string;
  suggestions: string[];
}

async function fetchCached(filename: string, url: string): Promise<string> {
  const path = join(cacheDir, filename);
  if (existsSync(path)) return Bun.file(path).text();
  const res = await fetch(url, {
    headers: { 'User-Agent': 'ZiegelProofreaderEval/1.0 (local research)' },
  });
  if (!res.ok) throw new Error(`${res.status} fetching ${url}`);
  const text = await res.text();
  await Bun.write(path, text);
  return text;
}

function cleanWikiText(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim();
}

function stripLatexMath(raw: string): string {
  // Remove inline LaTeX math ($...$) and collapse whitespace so we test prose,
  // matching how Ziegel's editor excludes math spans via check_spans.
  return raw
    .replace(/\$\$[^$]+\$\$/g, ' ')
    .replace(/\$[^$]+\$/g, ' ')
    .replace(/\\[a-zA-Z]+\{[^}]*\}/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim();
}

function detokenizeJfleg(s: string): string {
  return s
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/\s+(n't|'s|'m|'re|'ve|'ll|'d)\b/gi, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s+%/g, '%')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchWikiSummaries(
  lang: 'en' | 'de' | 'fr',
  titles: string[],
): Promise<CleanDoc[]> {
  const cachePath = join(cacheDir, `wiki-v2-${lang}.json`);
  if (existsSync(cachePath)) return Bun.file(cachePath).json();
  const docs: CleanDoc[] = [];
  // Batch 20 titles per Wikipedia Action API call (fast & avoids 429 rate limits).
  for (let i = 0; i < titles.length; i += 20) {
    const batch = titles.slice(i, i + 20).join('|');
    const url = `https://${lang}.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&redirects=1&format=json&titles=${encodeURIComponent(batch)}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'ZiegelProofreaderEval/1.0 (local research)' },
    });
    if (!res.ok) continue;
    const json = (await res.json()) as {
      query?: { pages?: Record<string, { title?: string; extract?: string }> };
    };
    for (const page of Object.values(json.query?.pages ?? {})) {
      if (!page.extract || page.extract.length < 180) continue;
      // Take the first two paragraphs of each article intro so prose stays rich & realistic.
      const text = cleanWikiText(
        page.extract
          .split(/\n+/)
          .filter((p) => p.trim().length > 60)
          .slice(0, 2)
          .join(' '),
      );
      if (text.length >= 180) {
        docs.push({
          source: `wikipedia-${lang}`,
          title: page.title ?? lang,
          text,
        });
      }
    }
  }
  await Bun.write(cachePath, JSON.stringify(docs, null, 2));
  return docs;
}

async function fetchArxivAbstracts(): Promise<CleanDoc[]> {
  const cachePath = join(cacheDir, 'arxiv-en.json');
  if (existsSync(cachePath)) return Bun.file(cachePath).json();
  const cats = ['q-bio.PE', 'econ.GN', 'physics.soc-ph', 'cs.CL'];
  const docs: CleanDoc[] = [];
  for (const cat of cats) {
    const xml = await fetchCached(
      `arxiv-${cat}.xml`,
      `https://export.arxiv.org/api/query?search_query=cat:${cat}&start=0&max_results=12`,
    );
    const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) ?? [];
    for (const entry of entries) {
      const titleM = /<title>([\s\S]*?)<\/title>/.exec(entry);
      const sumM = /<summary>([\s\S]*?)<\/summary>/.exec(entry);
      if (!sumM) continue;
      const text = stripLatexMath(sumM[1]);
      if (text.length >= 200 && !text.includes('\\')) {
        docs.push({
          source: `arxiv-${cat}`,
          title: cleanWikiText(titleM?.[1] ?? cat),
          text,
        });
      }
    }
  }
  const trimmed = docs.slice(0, 40);
  await Bun.write(cachePath, JSON.stringify(trimmed, null, 2));
  return trimmed;
}

async function fetchHalAbstracts(lang: 'fr' | 'de'): Promise<CleanDoc[]> {
  const cachePath = join(cacheDir, `hal-v2-${lang}.json`);
  if (existsSync(cachePath)) return Bun.file(cachePath).json();
  const field = `${lang}_abstract_s`;
  const url = `https://api.archives-ouvertes.fr/search/?q=${field}:*&fl=title_s,${field}&rows=80&wt=json`;
  const json = JSON.parse(
    await fetchCached(`hal-v2-raw-${lang}.json`, url),
  ) as {
    response?: { docs?: Array<Record<string, string[] | undefined>> };
  };
  const docs: CleanDoc[] = [];
  for (const item of json.response?.docs ?? []) {
    const raw = item[field]?.[0];
    if (!raw) continue;
    const text = stripLatexMath(raw);
    if (text.length < 200 || text.length > 1800 || text.includes('http')) {
      continue;
    }
    // Sanity language guard against mislabeled abstracts in HAL metadata.
    const lower = ` ${text.toLowerCase()} `;
    if (
      lang === 'de' &&
      !(
        [' und ', ' der ', ' die ', ' das '].filter((w) => lower.includes(w))
          .length >= 3
      )
    ) {
      continue;
    }
    if (
      lang === 'fr' &&
      !(
        [' les ', ' des ', ' dans ', ' une ', ' pour ', ' est '].filter((w) =>
          lower.includes(w),
        ).length >= 3
      )
    ) {
      continue;
    }
    docs.push({
      source: `hal-${lang}`,
      title: item.title_s?.[0] ?? 'HAL abstract',
      text,
    });
    if (docs.length >= 40) break;
  }
  await Bun.write(cachePath, JSON.stringify(docs, null, 2));
  return docs;
}

async function fetchJfleg(split: 'dev' | 'test'): Promise<JflegItem[]> {
  const base = `https://raw.githubusercontent.com/keisks/jfleg/master/${split}/${split}`;
  const srcLines = (await fetchCached(`jfleg-${split}.src`, `${base}.src`))
    .trim()
    .split('\n');
  const refs = await Promise.all(
    [0, 1, 2, 3].map(async (i) =>
      (await fetchCached(`jfleg-${split}.ref${i}`, `${base}.ref${i}`))
        .trim()
        .split('\n'),
    ),
  );
  return srcLines.map((src, idx) => ({
    src: detokenizeJfleg(src),
    refs: refs.map((r) => detokenizeJfleg(r[idx] ?? '')).filter(Boolean),
  }));
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function extractLtExamples(
  xml: string,
  sourceLabel: string,
  maxTotal: number,
): PairCase[] {
  const excludedCategories = new Set([
    'STYLE',
    'REDUNDANCY',
    'COLLOQUIALISMS',
    'PLAIN_ENGLISH',
    'WIKIPEDIA',
    'STIL',
    'UMGANGSSPRACHE',
    'REGIONALISMS',
    'AMERICAN_ENGLISH_STYLE',
    'BRITISH_ENGLISH',
    'CREATIVE_WRITING',
    'GENDER_NEUTRALITY',
    'TYPOGRAPHY',
  ]);
  // Parse categories -> rules -> <example correction="...">...<marker>...</marker>...</example>
  const byCategory = new Map<string, PairCase[]>();
  const catRe = /<category\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/category>/g;
  for (const catMatch of xml.matchAll(catRe)) {
    const category = catMatch[1];
    if (excludedCategories.has(category)) continue;
    const catBody = catMatch[2];
    const ruleRe = /<rule\b[^>]*>([\s\S]*?)<\/rule>/g;
    let ruleIdx = 0;
    for (const ruleMatch of catBody.matchAll(ruleRe)) {
      ruleIdx++;
      const ruleBody = ruleMatch[1];
      const idM = /\bid="([^"]+)"/.exec(ruleMatch[0]);
      const ruleId = idM?.[1] ?? `${category}#${ruleIdx}`;
      const exRe =
        /<example\b[^>]*\bcorrection="([^"]+)"[^>]*>([\s\S]*?)<\/example>/g;
      const firstEx = exRe.exec(ruleBody);
      if (!firstEx) continue;
      const correctionAttr = decodeXmlEntities(firstEx[1]);
      const fix = correctionAttr.split('|')[0];
      const inner = firstEx[2];
      // Require exactly one <marker>...</marker> and no other XML tags inside.
      const m = /^([\s\S]*?)<marker>([\s\S]*?)<\/marker>([\s\S]*)$/.exec(inner);
      if (!m) continue;
      if (m[1].includes('<') || m[2].includes('<') || m[3].includes('<')) {
        continue;
      }
      const prefix = decodeXmlEntities(m[1]).replace(/\s+/g, ' ');
      const error = decodeXmlEntities(m[2]).replace(/\s+/g, ' ');
      const suffix = decodeXmlEntities(m[3]).replace(/\s+/g, ' ');
      if (!error || error === fix) continue;
      const bad = `${prefix}${error}${suffix}`.trim();
      const good = `${prefix}${fix}${suffix}`.trim();
      const leadTrim =
        `${prefix}${error}${suffix}`.length -
        `${prefix}${error}${suffix}`.trimStart().length;
      const from = prefix.length - leadTrim;
      const to = from + error.length;
      if (from < 0 || bad.length < 15 || bad.length > 180 || bad === good) {
        continue;
      }
      let bucket = byCategory.get(category);
      if (!bucket) {
        bucket = [];
        byCategory.set(category, bucket);
      }
      bucket.push({
        source: sourceLabel,
        ruleId,
        category,
        bad,
        good,
        from,
        to,
      });
    }
  }

  // Deterministic stratified round-robin sampling across categories so no single
  // category dominates the benchmark.
  const categories = [...byCategory.keys()].sort();
  const cursors = new Map(categories.map((c) => [c, 0]));
  const selected: PairCase[] = [];
  const seenBad = new Set<string>();
  while (selected.length < maxTotal) {
    let addedAny = false;
    for (const c of categories) {
      const list = byCategory.get(c) ?? [];
      let idx = cursors.get(c) ?? 0;
      while (idx < list.length && seenBad.has(list[idx].bad)) idx++;
      if (idx < list.length) {
        selected.push(list[idx]);
        seenBad.add(list[idx].bad);
        cursors.set(c, idx + 1);
        addedAny = true;
        if (selected.length >= maxTotal) break;
      }
    }
    if (!addedAny) break;
  }
  return selected;
}

function readZipEntry(zipPath: string, entry: string): string {
  const res = spawnSync('unzip', ['-p', zipPath, entry], {
    maxBuffer: 100 * 1024 * 1024,
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(`unzip failed: ${res.stderr}`);
  return res.stdout;
}

function runEngine(
  engine: 'ziegel' | 'harper',
  language: string,
  cases: string[],
): Issue[][] {
  const inFile = join(cacheDir, `tmp-in-${language}-${engine}.json`);
  const outFile = join(cacheDir, `tmp-out-${language}-${engine}.json`);
  writeFileSync(
    inFile,
    JSON.stringify({
      language,
      cases,
      document: cases[0] ?? 'Test.',
      edits: [],
      rounds: 0,
    }),
  );
  const res = spawnSync(native, [engine, inFile, outFile], {
    cwd: root,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`${engine} failed: ${res.stderr}`);
  }
  const out = JSON.parse(readFileSync(outFile, 'utf8')) as {
    results: Issue[][];
  };
  return out.results;
}

const EN_WIKI_TITLES = [
  'Photosynthesis',
  'Plate_tectonics',
  'Quantum_mechanics',
  'Antibiotic',
  'Renaissance',
  'General_relativity',
  'DNA_replication',
  'Thermodynamics',
  'Game_theory',
  'Statistics',
  'Epidemiology',
  'Neuroscience',
  'Linguistics',
  'Evolution',
  'Cryptography',
  'Oceanography',
  'Ecology',
  'Immunology',
  'Cell_biology',
  'Machine_learning',
  'Macroeconomics',
  'Microbiology',
  'Paleontology',
  'Spectroscopy',
  'Botany',
  'Geology',
  'Astrophysics',
  'Meteorology',
  'Cartography',
  'Acoustics',
  'Optics',
  'Hydrology',
  'Sociology',
  'Anthropology',
  'Archaeology',
  'Philosophy_of_science',
  'Probability_theory',
  'Graph_theory',
  'Information_theory',
  'Control_theory',
];

const DE_WIKI_TITLES = [
  'Quantenmechanik',
  'Photosynthese',
  'Plattentektonik',
  'Allgemeine_Relativitätstheorie',
  'Thermodynamik',
  'Evolutionsbiologie',
  'Spieltheorie',
  'Statistik',
  'Epidemiologie',
  'Neurowissenschaften',
  'Sprachwissenschaft',
  'Kryptographie',
  'Ozeanographie',
  'Ökologie',
  'Immunologie',
  'Zellbiologie',
  'Maschinelles_Lernen',
  'Makroökonomie',
  'Mikrobiologie',
  'Paläontologie',
  'Spektroskopie',
  'Botanik',
  'Geologie',
  'Astrophysik',
  'Meteorologie',
  'Kartografie',
  'Akustik',
  'Optik',
  'Hydrologie',
  'Soziologie',
  'Anthropologie',
  'Archäologie',
  'Wissenschaftstheorie',
  'Wahrscheinlichkeitstheorie',
  'Graphentheorie',
  'Informationstheorie',
  'Regelungstechnik',
  'Antibiotikum',
  'Renaissance',
  'Klimawandel',
  'Genetik',
  'Biochemie',
  'Geophysik',
  'Astronomie',
  'Informatik',
  'Mathematik',
  'Medizin',
  'Psychologie',
  'Wirtschaftswissenschaft',
  'Rechtswissenschaft',
  'Geschichtswissenschaft',
  'Literaturwissenschaft',
  'Musikwissenschaft',
  'Kunstgeschichte',
  'Philosophie',
  'Physik',
  'Chemie',
  'Biologie',
  'Geographie',
  'Pädagogik',
];

const FR_WIKI_TITLES = [
  'Photosynthèse',
  'Tectonique_des_plaques',
  'Mécanique_quantique',
  'Antibiotique',
  'Renaissance',
  'Relativité_générale',
  'Thermodynamique',
  'Théorie_des_jeux',
  'Statistique',
  'Épidémiologie',
  'Neurosciences',
  'Linguistique',
  'Évolution_(biologie)',
  'Cryptographie',
  'Océanographie',
  'Écologie',
  'Immunologie',
  'Biologie_cellulaire',
  'Apprentissage_automatique',
  'Macroéconomie',
  'Microbiologie',
  'Paléontologie',
  'Spectroscopie',
  'Botanique',
  'Géologie',
  'Astrophysique',
  'Météorologie',
  'Cartographie',
  'Acoustique',
  'Optique',
  'Hydrologie',
  'Sociologie',
  'Anthropologie',
  'Archéologie',
  'Philosophie_des_sciences',
  'Théorie_des_probabilités',
  'Théorie_des_graphes',
  "Théorie_de_l'information",
  'Génétique',
  'Biochimie',
];

function scoreClean(
  docs: CleanDoc[],
  diagsList: Issue[][],
  isSpell: (rule: string) => boolean,
) {
  let words = 0;
  let total = 0;
  let grammar = 0;
  let spelling = 0;
  const byRule = new Map<string, number>();
  const samples: Array<{
    docIdx: number;
    title: string;
    rule: string;
    slice: string;
    suggestions: string[];
    context: string;
  }> = [];

  for (let i = 0; i < docs.length; i++) {
    const text = docs[i].text;
    words += text.match(/\p{L}+/gu)?.length ?? 0;
    for (const d of diagsList[i] ?? []) {
      total++;
      if (isSpell(d.rule)) spelling++;
      else grammar++;
      byRule.set(d.rule, (byRule.get(d.rule) ?? 0) + 1);
      if (samples.length < 40 && !isSpell(d.rule)) {
        const start = Math.max(0, d.from - 35);
        const end = Math.min(text.length, d.to + 35);
        samples.push({
          docIdx: i,
          title: docs[i].title,
          rule: d.rule,
          slice: text.slice(d.from, d.to),
          suggestions: d.suggestions.slice(0, 3),
          context: text.slice(start, end),
        });
      }
    }
  }
  const per1k = (n: number) => ((n / Math.max(1, words)) * 1000).toFixed(2);
  const topRules = [...byRule.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);
  return {
    words,
    total,
    grammar,
    spelling,
    grammarPer1k: per1k(grammar),
    spellingPer1k: per1k(spelling),
    topRules,
    samples,
  };
}

function scorePairs(pairs: PairCase[], results: Issue[][]) {
  let detected = 0;
  let firstFix = 0;
  let top5 = 0;
  let cleanFp = 0;
  let cleanGrammarFp = 0;
  const missed: PairCase[] = [];
  const cleanAlarms: Array<{ pair: PairCase; diags: Issue[] }> = [];

  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i];
    const bad = results[i * 2] ?? [];
    const good = results[i * 2 + 1] ?? [];
    const hits = bad.filter((d) => d.from < p.to && d.to > p.from);
    if (hits.length > 0) {
      detected++;
      const ranks = hits
        .map(
          (d) =>
            d.suggestions
              .slice(0, 5)
              .findIndex(
                (s) =>
                  p.bad.slice(0, d.from) + s + p.bad.slice(d.to) === p.good,
              ) + 1,
        )
        .filter((r) => r > 0);
      if (ranks.length > 0) {
        top5++;
        if (Math.min(...ranks) === 1) firstFix++;
      }
    } else if (missed.length < 30) {
      missed.push(p);
    }
    if (good.length > 0) {
      cleanFp++;
      if (
        good.some((d) => d.rule !== 'spelling.unknown' && d.rule !== 'Spelling')
      ) {
        cleanGrammarFp++;
        if (cleanAlarms.length < 20) cleanAlarms.push({ pair: p, diags: good });
      }
    }
  }
  return {
    total: pairs.length,
    detected,
    firstFix,
    top5,
    cleanFp,
    cleanGrammarFp,
    missed,
    cleanAlarms,
  };
}

function scoreJfleg(items: JflegItem[], results: Issue[][]) {
  let sentencesWithError = 0;
  let flaggedOnError = 0;
  let sentencesClean = 0;
  let flaggedOnClean = 0;
  let exactFixMatches = 0;
  let totalFlags = 0;
  let validFixes = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const diags = results[i] ?? [];
    const isClean = item.refs.includes(item.src);
    if (isClean) {
      sentencesClean++;
      if (diags.length > 0) flaggedOnClean++;
    } else {
      sentencesWithError++;
      if (diags.length > 0) flaggedOnError++;
    }
    // Check if applying top-1 diagnostics moves strictly closer to any human reference
    // (or matches an exact edit that appears in a reference).
    let applied = item.src;
    const sorted = [...diags].sort((a, b) => b.from - a.from);
    for (const d of sorted) {
      totalFlags++;
      if (d.suggestions.length > 0) {
        const singleEdit =
          item.src.slice(0, d.from) + d.suggestions[0] + item.src.slice(d.to);
        if (
          item.refs.some(
            (r) => editDistWords(singleEdit, r) < editDistWords(item.src, r),
          )
        ) {
          validFixes++;
        }
        applied =
          applied.slice(0, d.from) + d.suggestions[0] + applied.slice(d.to);
      }
    }
    if (!isClean && item.refs.includes(applied)) {
      exactFixMatches++;
    }
  }
  return {
    total: items.length,
    sentencesWithError,
    flaggedOnError,
    recallPct: (
      (flaggedOnError / Math.max(1, sentencesWithError)) *
      100
    ).toFixed(1),
    sentencesClean,
    flaggedOnClean,
    cleanFpPct: ((flaggedOnClean / Math.max(1, sentencesClean)) * 100).toFixed(
      1,
    ),
    totalFlags,
    validFixes,
    fixPrecisionPct: ((validFixes / Math.max(1, totalFlags)) * 100).toFixed(1),
    exactFixMatches,
  };
}

function editDistWords(a: string, b: string): number {
  const wa = a.split(/\s+/);
  const wb = b.split(/\s+/);
  const dp = Array.from({ length: wa.length + 1 }, () =>
    new Array<number>(wb.length + 1).fill(0),
  );
  for (let i = 0; i <= wa.length; i++) dp[i][0] = i;
  for (let j = 0; j <= wb.length; j++) dp[0][j] = j;
  for (let i = 1; i <= wa.length; i++) {
    for (let j = 1; j <= wb.length; j++) {
      const cost = wa[i - 1] === wb[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost,
      );
    }
  }
  return dp[wa.length][wb.length];
}

// --- Main execution ---
const splitArg = process.argv.includes('--test')
  ? 'test'
  : process.argv.includes('--both')
    ? 'both'
    : 'dev';
const dumpDetails = process.argv.includes('--dump-dev');

console.log('Loading / caching independent corpora...');
const [enArxiv, enWiki, deWiki, deHal, frHal, frWiki, jflegDev, jflegTest] =
  await Promise.all([
    fetchArxivAbstracts(),
    fetchWikiSummaries('en', EN_WIKI_TITLES),
    fetchWikiSummaries('de', DE_WIKI_TITLES),
    fetchHalAbstracts('de'),
    fetchHalAbstracts('fr'),
    fetchWikiSummaries('fr', FR_WIKI_TITLES),
    fetchJfleg('dev'),
    fetchJfleg('test'),
  ]);

const frXml = await fetchCached(
  'lt-fr-grammar.xml',
  'https://raw.githubusercontent.com/languagetool-org/languagetool/master/languagetool-language-modules/fr/src/main/resources/org/languagetool/rules/fr/grammar.xml',
);
const enXml = readZipEntry(
  join(dataDir, 'sources', 'en.zip'),
  'en/grammar.xml',
);
const deXml = readZipEntry(
  join(dataDir, 'sources', 'de.zip'),
  'de/grammar.xml',
);

const ltPairs = {
  'en-US': extractLtExamples(enXml, 'lt-en', 400),
  'de-DE': extractLtExamples(deXml, 'lt-de', 400),
  'fr-FR': extractLtExamples(frXml, 'lt-fr', 400),
};

const cleanCorpora = {
  'en-US': [...enArxiv, ...enWiki],
  'de-DE': [...deWiki, ...deHal],
  'fr-FR': [...frHal, ...frWiki],
};

function takeSplit<T>(arr: T[], split: 'dev' | 'test'): T[] {
  // Alternating even/odd indices so dev and test have identical domain mix.
  return arr.filter((_, idx) =>
    split === 'dev' ? idx % 2 === 0 : idx % 2 === 1,
  );
}

function academicSplit(docs: CleanDoc[], split: 'dev' | 'test'): CleanDoc[] {
  // Match challenge.py. An abstract can occur more than once in the feed.
  const seen = new Set(
    split === 'test' ? takeSplit(docs, 'dev').map((doc) => doc.text) : [],
  );
  return takeSplit(docs, split).filter(({ text }) => {
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  });
}

const splits: Array<'dev' | 'test'> =
  splitArg === 'both' ? ['dev', 'test'] : [splitArg];

for (const split of splits) {
  console.log(
    `\n================ ${split.toUpperCase()} SPLIT ================`,
  );

  // 1. Clean real-world prose FP audit
  console.log('\n--- Published Prose (arXiv / HAL / Wikipedia) ---');
  for (const lang of ['en-US', 'de-DE', 'fr-FR'] as const) {
    const docs = academicSplit(cleanCorpora[lang], split);
    const texts = docs.map((d) => d.text);
    const engines: Array<'ziegel' | 'harper'> =
      lang === 'en-US' ? ['ziegel', 'harper'] : ['ziegel'];
    for (const eng of engines) {
      const res = runEngine(eng, lang, texts);
      const stats = scoreClean(
        docs,
        res,
        (r) => r === 'spelling.unknown' || r === 'Spelling',
      );
      console.log(
        `${lang} ${eng.padEnd(7)} | ${docs.length} docs, ${stats.words} words | Other alerts: ${stats.grammar} (${stats.grammarPer1k}/1k w) | Spelling alerts: ${stats.spelling} (${stats.spellingPer1k}/1k w)`,
      );
      if (dumpDetails && split === 'dev' && eng === 'ziegel') {
        console.log('  Top rules:', stats.topRules);
        for (const s of stats.samples.slice(0, 25)) {
          console.log(
            `  [OTHER ALERT] ${s.rule} | "${s.slice}" -> ${JSON.stringify(s.suggestions)} | ...${s.context}...`,
          );
        }
      }
    }
  }

  // 2. LanguageTool independent grammar XML examples
  console.log('\n--- Independent LanguageTool Grammar Examples (200/lang) ---');
  for (const lang of ['en-US', 'de-DE', 'fr-FR'] as const) {
    const pairs = takeSplit(ltPairs[lang], split);
    const texts = pairs.flatMap((p) => [p.bad, p.good]);
    const engines: Array<'ziegel' | 'harper'> =
      lang === 'en-US' ? ['ziegel', 'harper'] : ['ziegel'];
    for (const eng of engines) {
      const res = runEngine(eng, lang, texts);
      const stats = scorePairs(pairs, res);
      console.log(
        `${lang} ${eng.padEnd(7)} | Det: ${stats.detected}/${stats.total} | 1st: ${stats.firstFix}/${stats.total} | Top5: ${stats.top5}/${stats.total} | CleanGramFP: ${stats.cleanGrammarFp}/${stats.total}`,
      );
      if (dumpDetails && split === 'dev' && eng === 'ziegel') {
        console.log('  Sample clean-side grammar FPs:');
        for (const a of stats.cleanAlarms.slice(0, 10)) {
          console.log(
            `    "${a.pair.good}" -> ${JSON.stringify(a.diags.map((d) => ({ rule: d.rule, s: a.pair.good.slice(d.from, d.to), fix: d.suggestions[0] })))}`,
          );
        }
        console.log('  Sample missed cases:');
        for (const m of stats.missed.slice(0, 20)) {
          console.log(
            `    [${m.category}/${m.ruleId}] "${m.bad}" => "${m.good}"`,
          );
        }
      }
    }
  }

  // 3. JFLEG real human-written English essays
  const jflegItems = split === 'dev' ? jflegDev : jflegTest;
  console.log(
    `\n--- JFLEG Real Human ESL Essays (${jflegItems.length} sentences) ---`,
  );
  const jflegTexts = jflegItems.map((it) => it.src);
  for (const eng of ['ziegel', 'harper'] as const) {
    const res = runEngine(eng, 'en-US', jflegTexts);
    const stats = scoreJfleg(jflegItems, res);
    console.log(
      `en-US ${eng.padEnd(7)} | Err-sent flagged: ${stats.flaggedOnError}/${stats.sentencesWithError} (${stats.recallPct}%) | Clean-sent FP: ${stats.flaggedOnClean}/${stats.sentencesClean} (${stats.cleanFpPct}%) | Edit-helps-ref precision: ${stats.validFixes}/${stats.totalFlags} (${stats.fixPrecisionPct}%) | Exact ref: ${stats.exactFixMatches}`,
    );
  }
}
