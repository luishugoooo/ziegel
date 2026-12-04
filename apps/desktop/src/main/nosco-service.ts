import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  decodeNoscoCapabilities,
  decodeNoscoCitations,
  decodeNoscoDocument,
  decodeNoscoHeader,
  decodeNoscoInspectResult,
  type NoscoCapabilities,
  NoscoContractError,
  type NoscoFailureCategory,
  type NoscoOperation,
} from '@ziegel/shared';
import type { NoscoAvailability, NoscoSettings } from '../shared/ipc';
import { buildAugmentedEnv } from './shell-env';

const exec = promisify(execFile);

interface NoscoOptions {
  getSettings?: () => Promise<NoscoSettings> | NoscoSettings;
  managed?: { binary: string; models: string };
  env?: NodeJS.ProcessEnv;
  binary?: string;
  modelsDir?: string;
}

export class NoscoError extends Error {
  constructor(
    readonly category: NoscoFailureCategory,
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = 'NoscoError';
  }
}

function readJson<T>(json: string, decode: (value: unknown) => T): T {
  try {
    return decode(JSON.parse(json));
  } catch (error) {
    if (error instanceof NoscoContractError)
      throw new NoscoError('schema-incompatible', error.message, error);
    throw new NoscoError('parse-failed', 'Nosco returned invalid JSON.', error);
  }
}

export class NoscoService {
  private cached?: {
    key: string;
    result: Promise<NoscoCapabilities>;
  };

  constructor(private readonly options: NoscoOptions = {}) {}

  invalidateCapabilities() {
    this.cached = undefined;
  }

  private async selection() {
    const settings = await this.options.getSettings?.();
    const source = settings?.noscoSource ?? 'external';
    const env =
      source === 'external'
        ? buildAugmentedEnv(this.options.env)
        : { ...(this.options.env ?? process.env) };
    const external = source === 'external';
    return {
      source,
      env,
      binaryPath: external
        ? (this.options.binary ??
          settings?.noscoBinaryPath ??
          env.NOSCO_BIN ??
          'nosco')
        : this.options.managed?.binary,
      modelsPath: external
        ? (this.options.modelsDir ??
          settings?.noscoModelsPath ??
          env.NOSCO_MODELS)
        : this.options.managed?.models,
    };
  }

  private async run(
    paths: Awaited<ReturnType<NoscoService['selection']>>,
    args: string[],
    timeout: number,
  ) {
    if (!paths.binaryPath)
      throw new NoscoError(
        'binary-missing',
        'Install managed Nosco in Settings.',
      );
    try {
      const { stdout } = await exec(paths.binaryPath, args, {
        env: paths.env,
        timeout,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      });
      return stdout;
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & {
        killed?: boolean;
        stderr?: string;
      };
      if (failure.code === 'ENOENT')
        throw new NoscoError(
          'binary-missing',
          'Nosco executable was not found.',
          error,
        );
      if (failure.killed)
        throw new NoscoError('timeout', `Nosco ${args[0]} timed out.`, error);
      if (
        args[0] === 'capabilities' &&
        /(?:unrecognized|unknown) subcommand/i.test(failure.stderr ?? '')
      )
        throw new NoscoError(
          'schema-incompatible',
          'This Nosco executable does not support the v2 capabilities command.',
          error,
        );
      const detail = failure.stderr?.trim().slice(0, 1000);
      const ioFailure =
        typeof failure.code === 'string' &&
        !failure.code.startsWith('ERR_CHILD_PROCESS');
      throw new NoscoError(
        ioFailure ? 'io-error' : 'parse-failed',
        detail || `Nosco ${args[0]} failed.`,
        error,
      );
    }
  }

  private capabilities(paths: Awaited<ReturnType<NoscoService['selection']>>) {
    const key = JSON.stringify([
      paths.source,
      paths.binaryPath,
      paths.modelsPath,
    ]);
    if (this.cached?.key === key) return this.cached.result;
    const args = ['capabilities', '--format', 'json'];
    if (paths.modelsPath) args.push('--models', paths.modelsPath);
    const result = this.run(paths, args, 5_000)
      .then((stdout) => readJson(stdout, decodeNoscoCapabilities))
      .catch((error) => {
        if (this.cached?.result === result) this.invalidateCapabilities();
        throw error;
      });
    this.cached = { key, result };
    return result;
  }

  async getCapabilities() {
    return this.capabilities(await this.selection());
  }

  async checkAvailability(): Promise<NoscoAvailability> {
    const paths = await this.selection();
    const base = {
      source: paths.source,
      binaryPath: paths.binaryPath,
      modelsPath: paths.modelsPath,
    };
    try {
      const capabilities = await this.capabilities(paths);
      const has = (operation: NoscoOperation) =>
        capabilities.operations.some(
          (entry) => entry.operation === operation && entry.available,
        );
      const modelMode = has('fulltext')
        ? 'full'
        : has('header')
          ? 'header'
          : 'none';
      return {
        ...base,
        version: capabilities.version,
        modelsPath: capabilities.models_home ?? paths.modelsPath,
        available: modelMode !== 'none',
        canInspect: has('inspect'),
        binaryFound: true,
        modelsFound: modelMode !== 'none',
        modelMode,
        error:
          modelMode === 'none'
            ? 'Nosco models are unavailable. Choose a models folder or install managed Nosco.'
            : undefined,
      };
    } catch (error) {
      return {
        ...base,
        available: false,
        binaryFound:
          error instanceof NoscoError && error.category !== 'binary-missing',
        modelsFound: false,
        modelMode: 'none',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async operation(operation: NoscoOperation) {
    const paths = await this.selection();
    const capabilities = await this.capabilities(paths);
    const entry = capabilities.operations.find(
      (entry) => entry.operation === operation,
    );
    if (
      !entry?.available ||
      (operation !== 'inspect' && !capabilities.models_home)
    ) {
      const missing = entry?.missing_assets.join(', ');
      throw new NoscoError(
        'models-missing',
        `Nosco ${operation} is unavailable${missing ? `: missing ${missing}` : '.'}`,
      );
    }
    return { paths, models: capabilities.models_home };
  }

  async inspectPdf(pdfPath: string, options?: { maxPages?: number }) {
    const { paths } = await this.operation('inspect');
    const args = ['inspect', pdfPath, '--format', 'json'];
    if (options?.maxPages !== undefined)
      args.push('--max-pages', String(options.maxPages));
    return readJson(
      await this.run(paths, args, 30_000),
      decodeNoscoInspectResult,
    );
  }

  async processHeader(pdfPath: string) {
    const { paths, models } = await this.operation('header');
    return readJson(
      await this.run(
        paths,
        [
          'process',
          pdfPath,
          '--models',
          models ?? '',
          '--mode',
          'header',
          '--format',
          'json',
        ],
        30_000,
      ),
      decodeNoscoHeader,
    );
  }

  async processFulltext(pdfPath: string) {
    const { paths, models } = await this.operation('fulltext');
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), 'ziegel-nosco-'));
      const output = join(directory, 'document.json');
      await this.run(
        paths,
        [
          'process',
          pdfPath,
          '--models',
          models ?? '',
          '--mode',
          'fulltext',
          '--format',
          'json',
          '--output',
          output,
        ],
        120_000,
      );
      return readJson(await readFile(output, 'utf8'), decodeNoscoDocument);
    } catch (error) {
      if (error instanceof NoscoError) throw error;
      throw new NoscoError(
        'io-error',
        'Could not read the Nosco full-text output.',
        error,
      );
    } finally {
      if (directory)
        await rm(directory, { recursive: true, force: true }).catch(
          console.warn,
        );
    }
  }

  async parseCitation(text: string) {
    const { paths, models } = await this.operation('parse-citation');
    const [citation] = readJson(
      await this.run(
        paths,
        [
          'parse-citation',
          '--models',
          models ?? '',
          '--format',
          'json',
          '--',
          text,
        ],
        15_000,
      ),
      decodeNoscoCitations,
    );
    if (!citation)
      throw new NoscoError('parse-failed', 'Nosco returned no citation.');
    return citation;
  }
}
