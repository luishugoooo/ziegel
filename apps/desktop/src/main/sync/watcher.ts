import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { REFERENCES_FILE_PATH, WORKSPACE_FILE_PATH } from '@ziegel/sync-core';
import { type FSWatcher, watch } from 'chokidar';
import { fileInfo } from '../workspace-files';
import { isSyncPath, syncedRoots } from './projector';

function gitFile(root: string) {
  return join(root, '.git');
}

async function gitHeadPath(root: string) {
  const git = gitFile(root);
  const info = await fileInfo(git);
  if (info?.isFile()) {
    const pointer = /^gitdir: (.+)$/m.exec(await readFile(git, 'utf8'));
    if (pointer) return resolve(root, pointer[1].trim(), 'HEAD');
  }
  return join(git, 'HEAD');
}

export async function readGitHead(root: string) {
  const path = await gitHeadPath(root);
  if (!(await fileInfo(path))?.isFile()) return null;
  return (await readFile(path, 'utf8')).trim();
}

export async function gitCheckoutPending(root: string) {
  const head = await gitHeadPath(root);
  return Boolean(
    (await fileInfo(join(dirname(head), 'index.lock'))) ||
      (await fileInfo(`${head}.lock`)),
  );
}

export class WorkspaceSyncWatcher {
  private watcher?: FSWatcher;
  private resolveReady?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private changed = new Set<string>();
  private readonly pending = new Set<ReadonlySet<string>>();
  private closed = false;

  constructor(
    private readonly root: string,
    private readonly onChanges: (paths: ReadonlySet<string>) => Promise<void>,
    private readonly onError: (error: unknown) => void,
  ) {}

  async start() {
    const head = await gitHeadPath(this.root);
    if (this.closed) return;
    const git = gitFile(this.root);
    const watcher = watch([this.root, head], {
      ignoreInitial: true,
      followSymlinks: false,
      atomic: true,
      ignored: (absolute, stats) => {
        if (stats?.isSymbolicLink()) return true;
        if (absolute === head || absolute === git || absolute === this.root)
          return false;
        const path = relative(this.root, absolute).split(sep).join('/');
        if (isAbsolute(path) || path.startsWith('../')) return true;
        return !(
          path === '.ziegel' ||
          path === WORKSPACE_FILE_PATH ||
          path === REFERENCES_FILE_PATH ||
          syncedRoots.includes(path) ||
          isSyncPath(path)
        );
      },
    })
      .on('all', (event, absolute) => {
        if (this.closed) return;
        if (absolute === head || (absolute === git && event !== 'addDir')) {
          // Queue HEAD checks immediately. Every file batch also verifies HEAD
          // before ingestion because checkout can emit file events before HEAD.
          void this.onChanges(new Set()).catch(this.onError);
          return;
        }
        const path = relative(this.root, absolute).split(sep).join('/');
        if (
          path !== WORKSPACE_FILE_PATH &&
          path !== REFERENCES_FILE_PATH &&
          !isSyncPath(path) &&
          !syncedRoots.includes(path)
        )
          return;
        this.retry([path]);
      })
      .on('error', this.onError);
    this.watcher = watcher;
    await new Promise<void>((resolveReady) => {
      if (this.closed) {
        resolveReady();
        return;
      }
      const done = () => {
        if (this.resolveReady === done) this.resolveReady = undefined;
        watcher.off('ready', done);
        watcher.off('error', done);
        resolveReady();
      };
      this.resolveReady = done;
      watcher.once('ready', done);
      watcher.once('error', done);
    });
  }

  retry(paths: Iterable<string>) {
    if (this.closed) return;
    for (const path of paths) this.changed.add(path);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const paths = this.changed;
      this.changed = new Set();
      this.pending.add(paths);
      void this.onChanges(paths)
        .catch(this.onError)
        .finally(() => this.pending.delete(paths));
    }, 120);
  }

  async close() {
    this.closed = true;
    this.resolveReady?.();
    clearTimeout(this.timer);
    const paths = new Set(this.changed);
    for (const batch of this.pending) for (const path of batch) paths.add(path);
    await this.watcher?.close();
    return paths;
  }
}
