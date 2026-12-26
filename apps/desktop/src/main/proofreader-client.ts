import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import type { ProofreadDiagnostic, ProofreadResult } from '../shared/ipc';
import {
  type ProofreaderBundle,
  type ProofreaderBundleOptions,
  resolveProofreaderBundle,
} from './proofreader-binary';

export interface ProofreaderCheckInput {
  docId: string;
  text: string;
  spans: Array<[number, number]>;
  cursorUtf16?: number | null;
  languages: string[];
  language?: string | null;
  style: boolean;
  vocabulary: string[];
}

export interface ProofreaderRunner {
  check(input: ProofreaderCheckInput): Promise<ProofreadResult>;
  closeDocument(docId: string): Promise<void>;
  dispose(): void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface WireResponse {
  id?: number;
  ok?: boolean;
  error?: string;
  language?: string;
  diagnostics?: ProofreadDiagnostic[];
}

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_STDERR_CHARS = 4096;

export interface ProofreaderClientOptions extends ProofreaderBundleOptions {
  resolveBundle?: () => Promise<ProofreaderBundle>;
}

export class ProofreaderClient implements ProofreaderRunner {
  private readonly resolveBundle: () => Promise<ProofreaderBundle>;
  private child: ChildProcessWithoutNullStreams | null = null;
  private starting: Promise<ChildProcessWithoutNullStreams> | null = null;
  private generation = 0;
  private nextId = 1;
  private buffer = '';
  private readonly pending = new Map<number, PendingRequest>();
  private readonly inFlightDocs = new Set<string>();
  private readonly queuedDocs = new Map<
    string,
    {
      input: ProofreaderCheckInput;
      resolve: (value: ProofreadResult) => void;
      reject: (error: Error) => void;
    }
  >();
  private disposed = false;

  constructor(options: ProofreaderClientOptions = {}) {
    this.resolveBundle =
      options.resolveBundle ?? (() => resolveProofreaderBundle(options));
  }

  private async ensureProcess(): Promise<ChildProcessWithoutNullStreams> {
    if (this.disposed) {
      throw new Error('Proofreader client has been disposed.');
    }
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }
    if (this.starting) return this.starting;

    const launchGeneration = this.generation;
    const launch = (async () => {
      const bundle = await this.resolveBundle();
      if (this.disposed || this.generation !== launchGeneration) {
        throw new Error('Proofreader stopped.');
      }
      const proc = spawn(bundle.binary, ['--data-dir', bundle.dataDir], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.child = proc;
      this.buffer = '';
      let stderrTail = '';

      const handleTermination = (reason: string) => {
        if (this.child !== proc) return;
        this.child = null;
        this.buffer = '';
        const detail = stderrTail.trim();
        const message = detail ? `${reason}: ${detail}` : reason;
        this.rejectAll(new Error(message));
      };

      proc.stdin.on('error', (error) => {
        handleTermination(`Proofreader stdin error (${error.message})`);
      });

      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk: string) => {
        if (this.child !== proc) return;
        this.onStdout(chunk);
      });
      proc.stdout.on('error', (error) => {
        handleTermination(`Proofreader stdout error (${error.message})`);
      });

      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-MAX_STDERR_CHARS);
      });
      proc.stderr.on('error', (error) => {
        handleTermination(`Proofreader stderr error (${error.message})`);
      });

      proc.on('error', (error) => {
        handleTermination(`Proofreader process error (${error.message})`);
      });

      proc.on('exit', (code, signal) => {
        if (this.child !== proc) return;
        if (this.disposed) {
          this.child = null;
          this.buffer = '';
          this.rejectAll(new Error('Proofreader stopped.'));
          return;
        }
        const suffix = signal
          ? `signal ${signal}`
          : `code ${code ?? 'unknown'}`;
        handleTermination(`Proofreader exited unexpectedly (${suffix})`);
      });

      return proc;
    })().finally(() => {
      if (this.starting === launch) {
        this.starting = null;
      }
    });

    this.starting = launch;
    return launch;
  }

  private onStdout(chunk: string) {
    this.buffer += chunk;
    for (;;) {
      const nl = this.buffer.indexOf('\n');
      if (nl < 0) break;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;

      let message: WireResponse;
      try {
        message = JSON.parse(line) as WireResponse;
      } catch {
        continue;
      }
      if (typeof message.id !== 'number') continue;
      const entry = this.pending.get(message.id);
      if (!entry) continue;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok) {
        entry.resolve(message);
      } else {
        entry.reject(new Error(message.error || 'Proofreader request failed.'));
      }
    }
  }

  private rejectAll(error: Error) {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.inFlightDocs.clear();
    for (const [docId, queued] of this.queuedDocs) {
      this.queuedDocs.delete(docId);
      queued.reject(error);
    }
  }

  private async send(payload: Record<string, unknown>): Promise<WireResponse> {
    const proc = await this.ensureProcess();
    const id = this.nextId++;
    const line = `${JSON.stringify({ id, ...payload })}\n`;

    return new Promise<WireResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.reject(new Error('Proofreader request timed out.'));
        if (this.child === proc) {
          this.stopProcess(true);
        }
      }, REQUEST_TIMEOUT_MS);
      timer.unref();
      this.pending.set(id, {
        resolve: (value) => resolve(value as WireResponse),
        reject,
        timer,
      });

      try {
        proc.stdin.write(line, 'utf8', (error) => {
          if (!error) return;
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(error);
        });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private async runCheck(
    input: ProofreaderCheckInput,
  ): Promise<ProofreadResult> {
    const response = await this.send({
      op: 'check',
      docId: input.docId,
      text: input.text,
      spans: input.spans,
      cursorUtf16: input.cursorUtf16 ?? null,
      language: input.language ?? null,
      languages: input.languages,
      style: input.style,
      vocabulary: input.vocabulary,
    });
    return {
      language: response.language,
      diagnostics: Array.isArray(response.diagnostics)
        ? response.diagnostics
        : [],
    };
  }

  private pumpQueuedDoc(docId: string) {
    const next = this.queuedDocs.get(docId);
    if (!next) {
      this.inFlightDocs.delete(docId);
      return;
    }
    this.queuedDocs.delete(docId);
    void this.runCheck(next.input)
      .then(next.resolve, next.reject)
      .finally(() => this.pumpQueuedDoc(docId));
  }

  async check(input: ProofreaderCheckInput): Promise<ProofreadResult> {
    if (!input.spans.length) return { diagnostics: [] };
    if (!input.docId) return this.runCheck(input);
    if (this.inFlightDocs.has(input.docId)) {
      const previous = this.queuedDocs.get(input.docId);
      if (previous) previous.resolve({ diagnostics: [] });
      return new Promise<ProofreadResult>((resolve, reject) => {
        this.queuedDocs.set(input.docId, { input, resolve, reject });
      });
    }
    this.inFlightDocs.add(input.docId);
    try {
      return await this.runCheck(input);
    } finally {
      this.pumpQueuedDoc(input.docId);
    }
  }

  async closeDocument(docId: string): Promise<void> {
    if (!docId) return;
    const queued = this.queuedDocs.get(docId);
    if (queued) {
      this.queuedDocs.delete(docId);
      queued.resolve({ diagnostics: [] });
    }
    if (!this.child || this.disposed) return;
    try {
      await this.send({ op: 'close', docId });
    } catch {
      // Closing a cached session is best-effort.
    }
  }

  stopProcess(forceKill = false) {
    this.generation += 1;
    const proc = this.child;
    this.child = null;
    this.buffer = '';
    this.rejectAll(new Error('Proofreader stopped.'));
    if (!proc) return;
    try {
      proc.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    if (forceKill) {
      try {
        if (proc.exitCode === null && !proc.killed) proc.kill();
      } catch {
        // Process already exited.
      }
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (proc.exitCode === null && !proc.killed) proc.kill();
      } catch {
        // Process already exited.
      }
    }, 500);
    timer.unref();
    proc.once('exit', () => clearTimeout(timer));
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopProcess(true);
  }
}
