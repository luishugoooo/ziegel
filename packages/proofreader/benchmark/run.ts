import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { inputFor, parseCorpus, parseStress } from './corpus';
import { type Report, summarize } from './score';

const root = import.meta.dir;
const target = resolve(root, '../target');
const output = join(target, 'comparison');
const baselinesDir = join(root, 'baselines');
mkdirSync(output, { recursive: true });
const corpus = parseCorpus(await Bun.file(join(root, 'cases.txt')).text());
const stressMap = parseStress(await Bun.file(join(root, 'stress.txt')).text());
const env: NodeJS.ProcessEnv = { ...process.env, CARGO_TARGET_DIR: target };
delete env.ELECTRON_RUN_AS_NODE;
const run = async (cmd: string[]) => {
  const child = Bun.spawn(cmd, {
    cwd: root,
    env,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if ((await child.exited) !== 0) throw new Error(`Failed to run ${cmd[0]}`);
};
const electron: string = createRequire(
  resolve(root, '../../../apps/desktop/package.json'),
)('electron');
const renderer = join(output, 'renderer.js');
const native = join(target, 'release', 'proofreader-benchmark');
const reportOnly = process.argv.includes('--report-only');
const saveLegacy = process.argv.includes('--save-legacy');
const skipLegacy = process.argv.includes('--skip-legacy');
const onlyZiegel = process.argv.includes('--ziegel-only');

if (!reportOnly) {
  if (!onlyZiegel) {
    const bundle = await Bun.build({
      entrypoints: [join(root, 'renderer.ts')],
      format: 'iife',
      target: 'browser',
    });
    if (!bundle.success)
      throw new AggregateError(bundle.logs, 'Failed to bundle the editor');
    await Bun.write(renderer, bundle.outputs[0]);
  }
  await run(['cargo', 'build', '--release', '--bin', 'proofreader-benchmark']);
}
if (saveLegacy) mkdirSync(baselinesDir, { recursive: true });

const reports: Report[] = [];
for (const language of new Set(corpus.map((c) => c.language))) {
  const cases = corpus.filter((c) => c.language === language);
  const stress = stressMap.get(language) ?? [];
  if (cases.length !== 100)
    throw new Error(`Unexpected case count for ${language}: ${cases.length}`);
  if (stress.length !== 30)
    throw new Error(
      `Unexpected stress count for ${language}: ${stress.length}`,
    );
  const data = inputFor(cases, stress);
  const words = data.document.split(/\s+/).length;
  const input = join(output, `${language}.json`);
  await Bun.write(input, JSON.stringify(data));

  for (const engine of ['ziegel', 'harper', 'electron'] as const) {
    if (engine === 'harper' && language !== 'en-US') continue;
    const path = join(output, `${language}-${engine}.json`);
    const shouldRun = !reportOnly && (!onlyZiegel || engine === 'ziegel');
    if (shouldRun) {
      console.log(language, engine);
      if (engine === 'electron') {
        const display =
          process.platform === 'linux' && !process.env.DISPLAY
            ? ['xvfb-run', '-a']
            : [];
        await run([
          ...display,
          electron,
          `--user-data-dir=${join(output, `profile-${language}`)}`,
          join(root, 'electron.cjs'),
          input,
          path,
          renderer,
        ]);
      } else {
        await run([native, engine, input, path]);
      }
    }
    const raw = await Bun.file(path).json();
    if (
      raw.engine !== engine ||
      raw.results.length !== data.cases.length ||
      raw.edits.length !== data.edits.length ||
      raw.full.length !== data.rounds
    )
      throw new Error(`Incomplete results for ${path}`);

    if (saveLegacy && engine === 'ziegel') {
      await Bun.write(
        join(baselinesDir, `${language}-ziegel-legacy.json`),
        JSON.stringify({ ...raw, version: 'legacy', label: 'Ziegel (legacy)' }),
      );
    }

    reports.push({
      cases,
      stress,
      words,
      raw: {
        ...raw,
        label:
          engine === 'ziegel'
            ? saveLegacy
              ? 'Ziegel (legacy)'
              : 'Ziegel (in-house)'
            : undefined,
      },
    });

    if (engine === 'ziegel' && !saveLegacy && !skipLegacy) {
      const legacyPath = join(baselinesDir, `${language}-ziegel-legacy.json`);
      if (existsSync(legacyPath)) {
        const legacyRaw = await Bun.file(legacyPath).json();
        reports.push({ cases, stress, words, raw: legacyRaw });
      }
    }
  }
}

const { markdown, rows } = summarize(reports);
await Bun.write(join(root, 'results.md'), markdown);
await Bun.write(join(output, 'details.tsv'), rows);
console.log(markdown);
