// Exercise ranking on each edit. The main benchmark changes only a year.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inputFor, parseCorpus, parseStress } from './corpus';
import { percentile } from './score';

const root = import.meta.dir;
const binary = process.argv[2]
  ? resolve(process.argv[2])
  : resolve(root, '../target/release/proofreader-benchmark');
const cases = parseCorpus(await Bun.file(join(root, 'cases.txt')).text());
const stress = parseStress(await Bun.file(join(root, 'stress.txt')).text());
const dir = await mkdtemp(join(tmpdir(), 'proofreader-edits-'));
try {
  for (const [language, paragraphs] of stress) {
    const examples = cases.filter((c) => c.language === language);
    const spelling = examples.filter((c) => c.kind === 'spelling');
    // Keep two errors in the same paragraph while replacing a third sentence.
    // Exclude the spelling examples already used elsewhere in the document.
    const { document } = inputFor(examples, paragraphs);
    const fresh = spelling.filter((c) => !document.includes(c.bad));
    const [a, b, ...changes] = fresh;
    if (changes.length !== 25)
      throw new Error('Expected 25 fresh spelling edits');
    const edit = (sentence: string) =>
      document
        .split('\n\n')
        .map((p, i) => (i === 15 ? [p, a.bad, b.bad, sentence].join(' ') : p))
        .join('\n\n');
    const input = join(dir, 'input.json');
    const output = join(dir, 'output.json');
    await Bun.write(
      input,
      JSON.stringify({
        language,
        cases: [],
        rounds: 0,
        document: edit(''),
        edits: changes.map((c) => edit(c.bad)),
      }),
    );
    const child = Bun.spawn([binary, 'ziegel', input, output], {
      cwd: root,
      stderr: 'inherit',
    });
    if ((await child.exited) !== 0) throw new Error('Benchmark failed');
    const { edits }: { edits: number[] } = await Bun.file(output).json();
    if (edits.length !== changes.length)
      throw new Error('Missing measurements');
    console.log(
      language,
      'median ms',
      percentile(edits, 0.5),
      'p95 ms',
      percentile(edits, 0.95),
    );
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
