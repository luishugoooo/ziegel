import { execFile } from 'node:child_process';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import type { TypstCompileResult, TypstDiagnostic } from '@maple/shared';
import type { TypstAvailability, TypstExportResult } from '../shared/ipc';
import { projectPath, sibling } from './project-files';
import { getPathKey, getRuntimeEnv } from './shell-env';

const exec = promisify(execFile);
const excludedProjectDirectories = new Set([
  '.git',
  '.maple',
  'node_modules',
  '.venv',
  'venv',
]);

export function parseTypstDiagnostics(stderr: string): TypstDiagnostic[] {
  const diagnostics: TypstDiagnostic[] = [];
  let current: TypstDiagnostic | undefined;
  for (const raw of stripVTControlCharacters(stderr).split('\n')) {
    const line = raw.trim();
    const short = /^(.*):(\d+):(\d+):\s*(error|warning):\s*(.*)$/.exec(line);
    if (short) {
      const [, file, row, column, severity, message] = short;
      current = {
        severity: severity === 'error' ? 'error' : 'warning',
        message,
        file,
        line: Number(row),
        column: Number(column),
      };
      diagnostics.push(current);
      continue;
    }

    const heading = /^(error|warning):\s*(.*)$/.exec(line);
    if (heading) {
      current = {
        severity: heading[1] === 'error' ? 'error' : 'warning',
        message: heading[2],
      };
      diagnostics.push(current);
      continue;
    }
    if (!current) continue;

    const location = /^(?:┌─|╭─|-->)\s*(.*):(\d+):(\d+)$/.exec(line);
    if (location && !current.file) {
      const [, file, row, column] = location;
      Object.assign(current, {
        file,
        line: Number(row),
        column: Number(column),
      });
    }
    const hint = /^(?:[=│]\s*)?(?:hint|help):\s*(.*)$/.exec(line);
    if (hint) current.hint = [current.hint, hint[1]].filter(Boolean).join('\n');
  }
  return diagnostics;
}

export interface TypstServiceOptions {
  getManagedBinary?: () => Promise<string | undefined> | string | undefined;
  env?: NodeJS.ProcessEnv;
  resolveEnv?: (options?: {
    refresh?: boolean;
  }) => Promise<NodeJS.ProcessEnv> | NodeJS.ProcessEnv;
}

export class TypstService {
  constructor(
    private readonly getProjectPath: () => string | Promise<string>,
    private readonly binary = 'typst',
    private readonly options: TypstServiceOptions = {},
  ) {}

  private async getExecEnv(refresh = false): Promise<NodeJS.ProcessEnv> {
    if (this.options.env !== undefined) return this.options.env;
    if (this.options.resolveEnv) return this.options.resolveEnv({ refresh });
    return getRuntimeEnv({ refresh });
  }

  private async probeOnPath(
    env: NodeJS.ProcessEnv,
  ): Promise<{ stdout: string; env: NodeJS.ProcessEnv }> {
    const baseOptions = {
      timeout: 5000,
      windowsHide: true,
    };
    try {
      const { stdout } = await exec('typst', ['--version'], {
        ...baseOptions,
        env,
      });
      return { stdout, env };
    } catch (error) {
      if (
        this.options.env === undefined &&
        (error as NodeJS.ErrnoException)?.code === 'ENOENT'
      ) {
        const refreshed = await this.getExecEnv(true);
        const currentPath = env[getPathKey(env)];
        const refreshedPath = refreshed[getPathKey(refreshed)];
        if (refreshedPath && refreshedPath !== currentPath) {
          const { stdout } = await exec('typst', ['--version'], {
            ...baseOptions,
            env: refreshed,
          });
          return { stdout, env: refreshed };
        }
      }
      throw error;
    }
  }

  async checkAvailability(): Promise<TypstAvailability> {
    const env = await this.getExecEnv();
    const execOptions = {
      env,
      timeout: 5000,
      windowsHide: true,
    };
    if (this.binary !== 'typst') {
      try {
        const { stdout } = await exec(this.binary, ['--version'], execOptions);
        return {
          available: true,
          version: stdout.trim(),
          binaryPath: this.binary,
          managed: false,
        };
      } catch (error) {
        return {
          available: false,
          binaryPath: this.binary,
          managed: false,
          error: this.failure(error),
        };
      }
    }

    try {
      const { stdout } = await this.probeOnPath(env);
      return {
        available: true,
        version: stdout.trim(),
        binaryPath: 'typst',
        managed: false,
      };
    } catch (pathError) {
      const managed = await this.options.getManagedBinary?.();
      if (managed) {
        try {
          const { stdout } = await exec(managed, ['--version'], execOptions);
          return {
            available: true,
            version: stdout.trim(),
            binaryPath: managed,
            managed: true,
          };
        } catch (managedError) {
          return {
            available: false,
            binaryPath: managed,
            managed: false,
            error: this.failure(managedError),
          };
        }
      }
      return {
        available: false,
        managed: false,
        error: this.failure(pathError),
      };
    }
  }

  private failure(error: unknown): string {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return 'The Typst CLI was not found. Install Typst in Settings or make typst available on PATH.';
    }
    return error instanceof Error ? error.message : String(error);
  }

  private async runCompiler(
    root: string,
    input: string,
    output: string,
    format: 'svg' | 'pdf',
    displayPath: string,
  ): Promise<TypstExportResult> {
    const args = ['compile', '--root', root, '--format', format, input, output];
    const env = await this.getExecEnv();
    const options = {
      cwd: root,
      env,
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    };
    const parse = (stderr: string) => {
      const diagnostics = parseTypstDiagnostics(stderr);
      for (const diagnostic of diagnostics) {
        if (diagnostic.file && resolve(root, diagnostic.file) === input)
          diagnostic.file = displayPath;
      }
      return diagnostics;
    };
    try {
      let stderr = '';
      try {
        ({ stderr } = await exec(this.binary, args, options));
      } catch (error) {
        if (
          this.binary === 'typst' &&
          (error as NodeJS.ErrnoException)?.code === 'ENOENT'
        ) {
          let resolved = false;
          if (this.options.env === undefined) {
            const refreshed = await this.getExecEnv(true);
            const currentPath = env[getPathKey(env)];
            const refreshedPath = refreshed[getPathKey(refreshed)];
            if (refreshedPath && refreshedPath !== currentPath) {
              try {
                ({ stderr } = await exec('typst', args, {
                  ...options,
                  env: refreshed,
                }));
                resolved = true;
              } catch (retryError) {
                if ((retryError as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                  throw retryError;
                }
              }
            }
          }
          if (!resolved) {
            const managed = await this.options.getManagedBinary?.();
            if (managed) ({ stderr } = await exec(managed, args, options));
            else throw error;
          }
        } else {
          throw error;
        }
      }
      return { success: true, diagnostics: parse(stderr) };
    } catch (error) {
      const stderr = (error as { stderr?: string })?.stderr ?? '';
      const diagnostics = parse(stderr);
      if (!diagnostics.some(({ severity }) => severity === 'error')) {
        diagnostics.push({
          severity: 'error',
          message: stderr.trim() || this.failure(error),
        });
      }
      return { success: false, diagnostics };
    }
  }

  async compile(
    relativePath: string,
    content?: string,
  ): Promise<TypstCompileResult> {
    const start = Date.now();
    const project = await realpath(await this.getProjectPath());
    const savedPath = await projectPath(project, relativePath, 'typst');
    const outputDir = await mkdtemp(join(tmpdir(), 'maple-typst-'));
    let root = project;
    let input = savedPath;
    let temporary: string | undefined;
    try {
      if (content !== undefined) {
        const candidate = sibling(savedPath, '.typ');
        try {
          const file = await open(candidate, 'wx');
          temporary = candidate;
          try {
            await file.writeFile(content);
          } finally {
            await file.close();
          }
          input = candidate;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (!code || !['EACCES', 'EPERM', 'EROFS', 'ENOENT'].includes(code))
            throw error;
          // Preserve relative and project-root imports even when the source folder is read-only.
          root = join(outputDir, 'project');
          await cp(project, root, {
            recursive: true,
            filter: async (source) => {
              if (source === savedPath) return false;
              const info = await lstat(source);
              return !(
                info.isSymbolicLink() ||
                (info.isDirectory() &&
                  dirname(source) === project &&
                  excludedProjectDirectories.has(basename(source)))
              );
            },
          });
          input = await projectPath(root, relativePath, 'typst');
          await mkdir(dirname(input), { recursive: true });
          await writeFile(input, content);
        }
      }
      const result = await this.runCompiler(
        root,
        input,
        join(outputDir, 'page-{p}.svg'),
        'svg',
        relativePath,
      );
      const pages: string[] = [];
      if (result.success) {
        const files = (await readdir(outputDir)).filter((name) =>
          /^page(?:-\d+|-\{p\})?\.svg$/.test(name),
        );
        files.sort((left, right) =>
          left.localeCompare(right, undefined, { numeric: true }),
        );
        pages.push(
          ...(await Promise.all(
            files.map((name) => readFile(join(outputDir, name), 'utf8')),
          )),
        );
        if (pages.length === 0) {
          result.success = false;
          result.diagnostics.push({
            severity: 'error',
            message: 'Typst produced no SVG pages.',
          });
        }
      }
      return { ...result, pages, durationMs: Date.now() - start };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        pages: [],
        diagnostics: [{ severity: 'error', message }],
        durationMs: Date.now() - start,
      };
    } finally {
      try {
        if (temporary) await rm(temporary, { force: true });
      } finally {
        await rm(outputDir, { recursive: true, force: true });
      }
    }
  }

  async exportPdf(
    projectRoot: string,
    relativePath: string,
    outputPath: string,
  ): Promise<TypstExportResult> {
    const root = await realpath(projectRoot);
    const input = await projectPath(root, relativePath, 'typst');
    const output = resolve(outputPath);
    if (output === input || !output.toLowerCase().endsWith('.pdf'))
      throw new Error('Choose a PDF destination.');
    const temporary = sibling(output, '.pdf');
    try {
      const result = await this.runCompiler(
        root,
        input,
        temporary,
        'pdf',
        relativePath,
      );
      if (result.success) await rename(temporary, output);
      return result;
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
