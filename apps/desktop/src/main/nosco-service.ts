import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { NoscoBibItem, NoscoDocument, NoscoHeader } from '@ziegel/shared';
import type { NoscoAvailability, NoscoSettings } from '../shared/ipc';
import { getRuntimeEnv } from './shell-env';

const exec = promisify(execFile);
export const NOSCO_HEADER_MODELS = [
  'header',
  'segmentation',
  'name-header',
  'date',
  'affiliation-address',
] as const;
export const NOSCO_FULLTEXT_MODELS = [
  'name-citation',
  'citation',
  'reference-segmenter',
  'fulltext',
  'figure',
  'table',
] as const;
export const NOSCO_ALL_MODELS = [
  ...NOSCO_HEADER_MODELS,
  ...NOSCO_FULLTEXT_MODELS,
] as const;

interface NoscoOptions {
  getSettings?: () => Promise<NoscoSettings> | NoscoSettings;
  getManagedBinary?: () => Promise<string | undefined> | string | undefined;
  getManagedModelsDir?: () => Promise<string | undefined> | string | undefined;
  resourcesPath?: string;
  homeDir?: string;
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

export async function probeNoscoBinary(
  binaryPath: string,
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  return exec(binaryPath, ['--version'], {
    env,
    timeout: 5000,
    windowsHide: true,
  }).then(
    ({ stdout }) => stdout.trim(),
    () => undefined,
  );
}

export async function detectNoscoModels(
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
    if (!(await Promise.all(NOSCO_HEADER_MODELS.map(hasModel))).every(Boolean))
      continue;
    if ((await Promise.all(NOSCO_FULLTEXT_MODELS.map(hasModel))).every(Boolean))
      return 'full';
    mode = 'header';
  }
  return mode;
}

function samePath(left?: string, right?: string) {
  return Boolean(left && right && resolve(left) === resolve(right));
}

export class NoscoService {
  constructor(private readonly options: NoscoOptions = {}) {}

  private async discover() {
    const {
      getSettings,
      getManagedBinary,
      getManagedModelsDir,
      resourcesPath,
      homeDir = homedir(),
    } = this.options;
    const env =
      this.options.env !== undefined ? this.options.env : await getRuntimeEnv();
    const [settings, managedBinaryCandidate, managedModelsCandidate] =
      await Promise.all([
        getSettings?.(),
        getManagedBinary?.(),
        getManagedModelsDir?.(),
      ]);
    const executable = process.platform === 'win32' ? 'nosco.exe' : 'nosco';
    const bundled = resourcesPath ? [join(resourcesPath, 'nosco')] : [];
    const managedBinary =
      managedBinaryCandidate && (await exists(managedBinaryCandidate))
        ? managedBinaryCandidate
        : undefined;
    const managedModels =
      managedModelsCandidate && (await exists(managedModelsCandidate, true))
        ? managedModelsCandidate
        : undefined;

    const preferredBinary =
      this.options.binary ||
      settings?.noscoBinaryPath ||
      env.NOSCO_BIN ||
      (await firstExisting([
        ...bundled.map((path) => join(path, executable)),
        join(homeDir, '.cargo', 'bin', executable),
      ]));

    let binaryPath: string;
    let probedVersion: string | undefined;
    if (preferredBinary) {
      binaryPath = preferredBinary;
    } else if (managedBinary) {
      const pathVersion = await probeNoscoBinary('nosco', env);
      if (pathVersion !== undefined) {
        binaryPath = 'nosco';
        probedVersion = pathVersion;
      } else {
        binaryPath = managedBinary;
      }
    } else {
      binaryPath = 'nosco';
    }

    const explicitModels =
      this.options.modelsDir || settings?.noscoModelsPath || env.NOSCO_MODELS;
    let modelsPath: string | undefined;
    let detectedModelMode: NoscoAvailability['modelMode'] | undefined;
    if (explicitModels) {
      modelsPath = explicitModels;
    } else {
      const candidates = [
        ...bundled.map((path) => join(path, 'models')),
        join(homeDir, '.local', 'share', 'nosco', 'models'),
        join(homeDir, '.cache', 'nosco', 'models'),
        ...(managedModels ? [managedModels] : []),
      ];
      let firstDir: string | undefined;
      let firstHeader: string | undefined;
      for (const candidate of candidates) {
        if (!(await exists(candidate, true))) continue;
        firstDir ??= candidate;
        const mode = await detectNoscoModels(candidate);
        if (mode === 'full') {
          modelsPath = candidate;
          detectedModelMode = 'full';
          break;
        }
        if (mode === 'header' && !firstHeader) firstHeader = candidate;
      }
      if (!modelsPath) {
        modelsPath = firstHeader ?? firstDir;
        detectedModelMode = firstHeader ? 'header' : 'none';
      }
    }

    const isManagedBinary = samePath(binaryPath, managedBinary);
    const isManagedModels = samePath(modelsPath, managedModels);
    return {
      env,
      binaryPath,
      modelsPath,
      probedVersion,
      detectedModelMode,
      managedBinary: isManagedBinary,
      managedModels: isManagedModels,
    };
  }

  async checkAvailability(): Promise<NoscoAvailability> {
    const paths = await this.discover();
    const [version, modelMode] = await Promise.all([
      paths.probedVersion !== undefined
        ? Promise.resolve(paths.probedVersion)
        : probeNoscoBinary(paths.binaryPath, paths.env),
      paths.detectedModelMode !== undefined
        ? Promise.resolve(paths.detectedModelMode)
        : detectNoscoModels(paths.modelsPath),
    ]);
    const binaryFound = version !== undefined;
    const modelsFound = modelMode !== 'none';
    const managedBinary = binaryFound && paths.managedBinary;
    const managedModels = modelsFound && paths.managedModels;
    return {
      binaryPath: paths.binaryPath,
      modelsPath: paths.modelsPath,
      available: binaryFound && modelsFound,
      binaryFound,
      modelsFound,
      modelMode,
      version,
      managed: managedBinary || managedModels,
      managedBinary,
      managedModels,
      error: !binaryFound
        ? 'Nosco could not run. Install Nosco or choose the Nosco executable in Settings.'
        : !modelsFound
          ? 'Nosco models were not found. Install Nosco in Settings, run nosco setup, or choose a models folder.'
          : undefined,
    };
  }

  private async run<T>(
    args: (models: string) => string[],
    timeout: number,
    bufferMiB: number,
  ): Promise<T> {
    const { env, binaryPath, modelsPath } = await this.discover();
    if (!modelsPath)
      throw new Error(
        'Choose a Nosco models folder in Settings or run nosco setup.',
      );
    const { stdout } = await exec(binaryPath, args(modelsPath), {
      env,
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
