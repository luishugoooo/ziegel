import { execFile } from 'node:child_process';
import { realpath, rename, rm } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import type { TypstDiagnostic } from '@ziegel/shared';
import type { TypstExportResult } from '../shared/ipc';
import {
  resolveTinymistBinary,
  type TinymistBundleOptions,
} from './tinymist-binary';
import { sibling, workspacePath } from './workspace-files';

const exec = promisify(execFile);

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

export class TypstService {
  private readonly lifetime = new AbortController();

  dispose() {
    this.lifetime.abort();
  }
  constructor(private readonly bundle: TinymistBundleOptions = {}) {}

  async exportPdf(
    workspaceRoot: string,
    relativePath: string,
    outputPath: string,
  ): Promise<TypstExportResult> {
    const root = await realpath(workspaceRoot);
    const input = await workspacePath(root, relativePath, 'typst');
    const output = resolve(outputPath);
    if (!output.toLowerCase().endsWith('.pdf'))
      throw new Error('Choose a PDF destination.');
    const temporary = sibling(output, '.pdf');
    const parse = (stderr: string) => {
      const diagnostics = parseTypstDiagnostics(stderr);
      for (const diagnostic of diagnostics) {
        if (!diagnostic.file) continue;
        const path = relative(root, resolve(root, diagnostic.file));
        if (
          path &&
          path !== '..' &&
          !path.startsWith(`..${sep}`) &&
          !isAbsolute(path)
        )
          diagnostic.file = path.split(sep).join('/');
      }
      return diagnostics;
    };
    try {
      let stderr: string;
      try {
        const binary = await resolveTinymistBinary(this.bundle);
        ({ stderr } = await exec(
          binary,
          ['compile', '--root', root, '--format', 'pdf', input, temporary],
          {
            cwd: root,
            timeout: 60_000,
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
            killSignal: 'SIGKILL',
            signal: this.lifetime.signal,
          },
        ));
      } catch (error) {
        const stderr = (error as { stderr?: string }).stderr ?? '';
        const diagnostics = parse(stderr);
        if (!diagnostics.some(({ severity }) => severity === 'error')) {
          diagnostics.push({
            severity: 'error',
            message:
              stderr.trim() ||
              (error instanceof Error ? error.message : String(error)),
          });
        }
        return { success: false, diagnostics };
      }
      await rename(temporary, output);
      return { success: true, diagnostics: parse(stderr) };
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
