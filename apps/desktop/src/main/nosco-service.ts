import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { NoscoBibItem, NoscoDocument, NoscoHeader } from '@maple/shared';
import type { NoscoAvailability, NoscoSettings } from '../shared/ipc';

const exec = promisify(execFile);
const headerModels = [
  'header',
  'segmentation',
  'name-header',
  'date',
  'affiliation-address',
];
const fulltextModels = [
  'name-citation',
  'citation',
  'reference-segmenter',
  'fulltext',
  'figure',
  'table',
];

interface NoscoOptions {
  getSettings?: () => Promise<NoscoSettings> | NoscoSettings;
  resourcesPath?: string;
  env?: NodeJS.ProcessEnv;
  binary?: string;
  modelsDir?: string;
}

async function exists(path: string, directory = false) {
  const info = await stat(path).catch(() => undefined);
  return directory ? info?.isDirectory() : info?.isFile();
}

async function firstExisting(paths: string[], directory = false) {
  for (const path of paths) if (await exists(path, directory)) return path;
}

async function detectModels(
  dir?: string,
): Promise<NoscoAvailability['modelMode']> {
  if (!dir) return 'none';
  let mode: NoscoAvailability['modelMode'] = 'none';
  for (const packed of [true, false]) {
    if (
      !(await exists(join(dir, packed ? 'lexicon.glex' : 'lexicon'), !packed))
    )
      continue;
    const hasModel = (slug: string) =>
      exists(
        packed
          ? join(dir, `${slug}.gcrf`)
          : join(dir, 'models', slug, 'model.wapiti'),
      );
    if (!(await Promise.all(headerModels.map(hasModel))).every(Boolean))
      continue;
    if ((await Promise.all(fulltextModels.map(hasModel))).every(Boolean))
      return 'full';
    mode = 'header';
  }
  return mode;
}

export class NoscoService {
  constructor(private readonly options: NoscoOptions = {}) {}

  private async discover() {
    const { getSettings, resourcesPath, env = process.env } = this.options;
    const settings = await getSettings?.();
    const executable = process.platform === 'win32' ? 'nosco.exe' : 'nosco';
    const bundled = resourcesPath ? [join(resourcesPath, 'nosco')] : [];
    const binaryPath =
      this.options.binary ||
      settings?.noscoBinaryPath ||
      env.NOSCO_BIN ||
      (await firstExisting([
        ...bundled.map((path) => join(path, executable)),
        join(homedir(), '.cargo', 'bin', executable),
      ])) ||
      'nosco';
    const modelsPath =
      this.options.modelsDir ||
      settings?.noscoModelsPath ||
      env.NOSCO_MODELS ||
      (await firstExisting(
        [
          ...bundled.map((path) => join(path, 'models')),
          join(homedir(), '.local', 'share', 'nosco', 'models'),
          join(homedir(), '.cache', 'nosco', 'models'),
        ],
        true,
      ));
    return { binaryPath, modelsPath };
  }

  async checkAvailability(): Promise<NoscoAvailability> {
    const paths = await this.discover();
    const [version, modelMode] = await Promise.all([
      exec(paths.binaryPath, ['--version'], {
        env: this.options.env,
        timeout: 5000,
        windowsHide: true,
      }).then(
        ({ stdout }) => stdout.trim(),
        () => undefined,
      ),
      detectModels(paths.modelsPath),
    ]);
    const binaryFound = version !== undefined;
    const modelsFound = modelMode !== 'none';
    return {
      ...paths,
      available: binaryFound && modelsFound,
      binaryFound,
      modelsFound,
      modelMode,
      version,
      error: !binaryFound
        ? 'Nosco could not run. Choose the Nosco executable in Settings.'
        : !modelsFound
          ? 'Nosco models were not found. Run nosco setup or choose a models folder in Settings.'
          : undefined,
    };
  }

  private async run<T>(
    args: (models: string) => string[],
    timeout: number,
    bufferMiB: number,
  ): Promise<T> {
    const { binaryPath, modelsPath } = await this.discover();
    if (!modelsPath)
      throw new Error(
        'Choose a Nosco models folder in Settings or run nosco setup.',
      );
    const { stdout } = await exec(binaryPath, args(modelsPath), {
      env: this.options.env,
      timeout,
      maxBuffer: bufferMiB * 1024 * 1024,
      windowsHide: true,
    });
    return JSON.parse(stdout) as T;
  }

  processHeader(pdfPath: string): Promise<NoscoHeader> {
    return this.run(
      (models) => [
        'process',
        pdfPath,
        '--models',
        models,
        '--mode',
        'header',
        '--format',
        'json',
      ],
      30_000,
      8,
    );
  }

  processFulltext(pdfPath: string): Promise<NoscoDocument> {
    return this.run(
      (models) => [
        'process',
        pdfPath,
        '--models',
        models,
        '--mode',
        'fulltext',
        '--format',
        'json',
      ],
      120_000,
      32,
    );
  }

  parseCitation(text: string): Promise<NoscoBibItem> {
    return this.run(
      (models) => [
        'parse-citation',
        '--models',
        models,
        '--format',
        'json',
        '--',
        text,
      ],
      15_000,
      2,
    );
  }
}
