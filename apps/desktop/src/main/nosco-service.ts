import { type ChildProcess, execFile, spawn } from 'node:child_process';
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
const DEFAULT_SERVE_IDLE_MS = 90_000;

type ManagedNoscoPaths = { binary: string; models: string };

interface NoscoOptions {
  getSettings?: () => Promise<NoscoSettings> | NoscoSettings;
  managed?: ManagedNoscoPaths | (() => Promise<ManagedNoscoPaths>);
  env?: NodeJS.ProcessEnv;
  binary?: string;
  modelsDir?: string;
  /** Disable persistent `nosco serve` worker mode (falls back to one-shot CLI). */
  useServe?: boolean;
  /** Idle timeout before shutting down the persistent `nosco serve` worker. */
  serveIdleTimeoutMs?: number;
}

class ServeUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServeUnsupportedError';
  }
}

interface ServeRequestPayload {
  op: string;
  input?: string;
  max_pages?: number;
  output?: string;
  text?: string;
  models?: string;
}

interface ServeResponseEnvelope {
  id: number | null;
  ok: boolean;
  result?: unknown;
  category?: NoscoFailureCategory | 'invalid-request';
  error?: string;
}

interface PendingServeRequest {
  op: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class NoscoServeWorker {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, PendingServeRequest>();
  private nextId = 1;
  private stdoutBuffer = '';
  private stderrTail = '';
  private responsesReceived = 0;
  private closed = false;
  private retiring = false;
  private idleTimer?: ReturnType<typeof setTimeout>;

  constructor(
    readonly key: string,
    binaryPath: string,
    modelsPath: string | undefined,
    env: NodeJS.ProcessEnv,
    private readonly idleTimeoutMs: number,
    private readonly onDetach: (worker: NoscoServeWorker) => void,
    private readonly onTerminate: (worker: NoscoServeWorker) => void,
  ) {
    const args = ['serve'];
    if (modelsPath) args.push('--models', modelsPath);
    this.child = spawn(binaryPath, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      this.failAll(new NoscoError('io-error', error.message, error));
    });
    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (chunk: string) => this.handleStdout(chunk));
    this.child.stderr?.setEncoding('utf8');
    this.child.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    this.child.on('error', (error: NodeJS.ErrnoException) => {
      const noscoError =
        error.code === 'ENOENT'
          ? new NoscoError(
              'binary-missing',
              'Nosco executable was not found.',
              error,
            )
          : new NoscoError('io-error', error.message, error);
      this.failAll(noscoError);
    });
    this.child.on('exit', (code, signal) => {
      const stderr = this.stderrTail.trim();
      const unsupported =
        this.responsesReceived === 0 &&
        (/(?:unrecognized|unknown) subcommand/i.test(stderr) ||
          code !== 0 ||
          signal !== null);
      const err = unsupported
        ? new ServeUnsupportedError(
            stderr || `Nosco serve exited with code ${code ?? signal}.`,
          )
        : new NoscoError(
            'parse-failed',
            stderr || `Nosco serve exited unexpectedly (${code ?? signal}).`,
          );
      this.failAll(err);
    });
  }

  private armIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.closed || this.pending.size > 0 || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.dispose();
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private terminateChild() {
    try {
      this.child.stdin?.destroy();
    } catch {
      // Ignore stream destroy errors.
    }
    try {
      if (this.child.exitCode === null && !this.child.killed) {
        this.child.kill();
      }
    } catch {
      // Ignore kill errors if the process already exited.
    }
  }

  private terminateNow() {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    this.onDetach(this);
    this.onTerminate(this);
    this.terminateChild();
  }

  private handleStdout(chunk: string) {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line) this.handleLine(line);
      newlineIndex = this.stdoutBuffer.indexOf('\n');
    }
  }

  private handleLine(line: string) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.failAll(
        this.responsesReceived === 0
          ? new ServeUnsupportedError('Nosco serve returned non-JSON output.')
          : new NoscoError(
              'parse-failed',
              'Nosco serve returned malformed JSON.',
            ),
      );
      return;
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      typeof (parsed as { ok?: unknown }).ok !== 'boolean'
    ) {
      this.failAll(
        this.responsesReceived === 0
          ? new ServeUnsupportedError(
              'Nosco serve returned an invalid response envelope.',
            )
          : new NoscoError(
              'parse-failed',
              'Nosco serve returned an invalid response envelope.',
            ),
      );
      return;
    }
    const envelope = parsed as ServeResponseEnvelope;
    this.responsesReceived++;
    if (typeof envelope.id !== 'number') return;
    const entry = this.pending.get(envelope.id);
    if (!entry) return;
    this.pending.delete(envelope.id);
    clearTimeout(entry.timer);
    if (this.retiring && this.pending.size === 0) {
      this.terminateNow();
    } else {
      this.armIdleTimer();
    }
    if (envelope.ok) {
      entry.resolve(envelope.result);
    } else {
      const category: NoscoFailureCategory =
        envelope.category && envelope.category !== 'invalid-request'
          ? envelope.category
          : 'parse-failed';
      entry.reject(
        new NoscoError(category, envelope.error || `Nosco ${entry.op} failed.`),
      );
    }
  }

  private failAll(error: Error) {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    this.onDetach(this);
    this.onTerminate(this);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    this.terminateChild();
  }

  request(payload: ServeRequestPayload, timeoutMs: number): Promise<unknown> {
    if (
      this.closed ||
      this.retiring ||
      !this.child.stdin ||
      this.child.stdin.destroyed
    ) {
      return Promise.reject(
        new NoscoError('io-error', 'Nosco worker is closed.'),
      );
    }
    this.clearIdleTimer();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        this.retire();
        reject(new NoscoError('timeout', `Nosco ${payload.op} timed out.`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { op: payload.op, resolve, reject, timer });
      try {
        this.child.stdin?.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(
          new NoscoError(
            'io-error',
            error instanceof Error ? error.message : String(error),
            error,
          ),
        );
      }
    });
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    this.onDetach(this);
    this.onTerminate(this);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new NoscoError('io-error', 'Nosco worker shut down.'));
    }
    this.pending.clear();
    try {
      if (this.child.stdin && !this.child.stdin.destroyed) {
        this.child.stdin.write(
          `${JSON.stringify({ id: 0, op: 'shutdown' })}\n`,
        );
        this.child.stdin.end();
      }
    } catch {
      // Ignore write errors during shutdown.
    }
    const killTimer = setTimeout(() => {
      if (this.child.exitCode === null && !this.child.killed) {
        this.child.kill();
      }
    }, 500);
    killTimer.unref();
  }

  retire() {
    this.retiring = true;
    this.onDetach(this);
    if (this.pending.size === 0) this.terminateNow();
  }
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

function decodeResult<T>(value: unknown, decode: (value: unknown) => T): T {
  try {
    return decode(value);
  } catch (error) {
    if (error instanceof NoscoContractError)
      throw new NoscoError('schema-incompatible', error.message, error);
    throw new NoscoError('parse-failed', 'Nosco returned invalid JSON.', error);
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
  private worker?: NoscoServeWorker;
  private readonly retiringWorkers = new Set<NoscoServeWorker>();
  private readonly serveUnsupported = new Set<string>();

  constructor(private readonly options: NoscoOptions = {}) {}

  invalidateCapabilities() {
    this.cached = undefined;
    this.serveUnsupported.clear();
    this.dispose();
  }

  dispose() {
    this.worker?.dispose();
    this.worker = undefined;
    for (const worker of [...this.retiringWorkers]) {
      worker.dispose();
    }
    this.retiringWorkers.clear();
  }

  private selectionKey(
    paths: Awaited<ReturnType<NoscoService['selection']>>,
    modelsOverride?: string,
  ) {
    return JSON.stringify([
      paths.source,
      paths.binaryPath,
      modelsOverride ?? paths.modelsPath,
    ]);
  }

  private async requestViaServe(
    paths: Awaited<ReturnType<NoscoService['selection']>>,
    modelsOverride: string | undefined,
    payload: ServeRequestPayload,
    timeout: number,
  ): Promise<{ supported: true; result: unknown } | { supported: false }> {
    if (this.options.useServe === false || !paths.binaryPath) {
      return { supported: false };
    }
    const effectiveModels = modelsOverride ?? paths.modelsPath;
    const key = this.selectionKey(paths, effectiveModels);
    if (this.serveUnsupported.has(key)) return { supported: false };

    if (this.worker && this.worker.key !== key) this.worker.retire();
    if (!this.worker) {
      const worker = new NoscoServeWorker(
        key,
        paths.binaryPath,
        effectiveModels,
        paths.env,
        this.options.serveIdleTimeoutMs ?? DEFAULT_SERVE_IDLE_MS,
        (detached) => {
          if (this.worker === detached) {
            this.worker = undefined;
            this.retiringWorkers.add(detached);
          }
        },
        (terminated) => {
          if (this.worker === terminated) this.worker = undefined;
          this.retiringWorkers.delete(terminated);
        },
      );
      this.worker = worker;
    }
    try {
      const result = await this.worker.request(payload, timeout);
      return { supported: true, result };
    } catch (error) {
      if (error instanceof ServeUnsupportedError) {
        this.serveUnsupported.add(key);
        return { supported: false };
      }
      throw error;
    }
  }

  private async selection() {
    const settings = await this.options.getSettings?.();
    const source = settings?.noscoSource ?? 'external';
    const env =
      source === 'external'
        ? buildAugmentedEnv(this.options.env)
        : { ...(this.options.env ?? process.env) };
    const external = source === 'external';
    const managed = external
      ? undefined
      : typeof this.options.managed === 'function'
        ? await this.options.managed()
        : this.options.managed;
    return {
      source,
      env,
      binaryPath: external
        ? (this.options.binary ??
          settings?.noscoBinaryPath ??
          env.NOSCO_BIN ??
          'nosco')
        : managed?.binary,
      modelsPath: external
        ? (this.options.modelsDir ??
          settings?.noscoModelsPath ??
          env.NOSCO_MODELS)
        : managed?.models,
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
    return { paths, models: capabilities.models_home ?? undefined };
  }

  async inspectPdf(pdfPath: string, options?: { maxPages?: number }) {
    const { paths, models } = await this.operation('inspect');
    const served = await this.requestViaServe(
      paths,
      models,
      {
        op: 'inspect',
        input: pdfPath,
        ...(options?.maxPages !== undefined
          ? { max_pages: options.maxPages }
          : {}),
      },
      30_000,
    );
    if (served.supported) {
      return decodeResult(served.result, decodeNoscoInspectResult);
    }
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
    const served = await this.requestViaServe(
      paths,
      models,
      { op: 'header', input: pdfPath },
      30_000,
    );
    if (served.supported) {
      return decodeResult(served.result, decodeNoscoHeader);
    }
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
      const served = await this.requestViaServe(
        paths,
        models,
        { op: 'fulltext', input: pdfPath, output },
        120_000,
      );
      if (served.supported) {
        const result = served.result;
        if (
          result &&
          typeof result === 'object' &&
          !Array.isArray(result) &&
          (result as { output?: unknown }).output === output
        ) {
          return readJson(await readFile(output, 'utf8'), decodeNoscoDocument);
        }
        return decodeResult(result, decodeNoscoDocument);
      }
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
    const served = await this.requestViaServe(
      paths,
      models,
      { op: 'parse-citation', text },
      15_000,
    );
    if (served.supported) {
      const [citation] = decodeResult(served.result, decodeNoscoCitations);
      if (!citation)
        throw new NoscoError('parse-failed', 'Nosco returned no citation.');
      return citation;
    }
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
