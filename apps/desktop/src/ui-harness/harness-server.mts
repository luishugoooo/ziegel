import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CitationEnrichmentService } from '../main/citation-enrichment-service';
import { createAppHandlers } from '../main/ipc-handlers';
import { LibraryImportService } from '../main/library-import-service';
import { ProjectManager } from '../main/project-manager';
import { SemanticIndexService } from '../main/semantic-index-service';
import { SettingsStore } from '../main/settings-store';
import * as IPC from '../shared/ipc';
import {
  ipcDescriptor,
  type RequestChannel,
  requestHandlers,
} from '../shared/ipc-descriptor';
import { createScenarioSeed } from './fixtures';
import {
  createFixtureFetch,
  FixtureNosco,
  fixtureLsp,
  fixtureSpellcheck,
  fixtureSync,
  fixtureTools,
  fixtureTypst,
} from './platform-fixtures.mts';
import { seedWorkspace } from './seed-workspace.mts';
import {
  decodeMessage,
  encodeMessage,
  HARNESS_HEADER,
  type HarnessDrop,
  type HarnessPush,
  type HarnessScenarioName,
  isHarnessScenarioName,
  type ScenarioState,
} from './transport';

const version = '0.1.0-harness';

function inside(root: string, target: string) {
  const subpath = relative(root, target);
  return (
    !isAbsolute(subpath) && subpath !== '..' && !subpath.startsWith(`..${sep}`)
  );
}

async function createWorkspace(
  root: string,
  scenario: HarnessScenarioName,
  emit: (push: HarnessPush) => void,
) {
  const seed = createScenarioSeed(scenario);
  const { projectsDir, registryDir, samples, zoteroDir } = await seedWorkspace(
    root,
    seed,
  );
  const publish = (channel: string, payload: unknown) =>
    emit({ channel, payload });
  const externalLinks = new AsyncLocalStorage<string[]>();
  const fetchImpl = createFixtureFetch(seed);
  const settings = new SettingsStore(registryDir);
  await settings.update({
    setupCompleted: seed.setupState.completed,
    noscoSource: 'managed',
  });
  const nosco = new FixtureNosco(settings, root, seed);
  const tools = fixtureTools(nosco, publish);
  let projectRevision = 0;
  const background = new Set<Promise<unknown>>();
  function track<T>(operation: Promise<T>): Promise<T> {
    background.add(operation);
    const done = () => background.delete(operation);
    void operation.then(done, done);
    return operation;
  }
  const projects = new ProjectManager({
    registryDir,
    getProjectsDir: async () =>
      (await settings.get()).projectsDir ?? projectsDir,
    getHighlightInsertionOrder: () => settings.getHighlightInsertionOrder(),
    nosco,
    fetchImpl,
    onProjectChange(event) {
      projectRevision++;
      publish(IPC.PROJECT_UPDATED, event);
    },
    onNoteUpdated: (event) => publish(IPC.NOTE_UPDATED, event),
    onSourceUpgraded: (event) => publish(IPC.SOURCE_UPGRADED, event),
    onPdfFetchStatus: (event) => publish(IPC.PDF_FETCH_STATUS, event),
    onPdfAttached: (projectId, sourceId) => {
      void track(semanticIndex.indexSource(sourceId, { projectId })).catch(
        console.warn,
      );
    },
    // Fixture HTTP responses never reach a real network. Avoid host DNS too.
    dnsLookup: async () => [{ address: '192.0.2.1', family: 4 }],
  });
  const semanticIndex = new SemanticIndexService(projects, nosco, (event) =>
    publish(IPC.SEMANTIC_INDEX_UPDATED, event),
  );
  const indexInBackground = () =>
    track(semanticIndex.indexProjectInBackground());
  const citationEnrichment = new CitationEnrichmentService({
    projects,
    nosco,
    semanticIndex,
    fetchImpl,
    onStatusUpdated: (event) => publish(IPC.CITATION_ENRICHMENT_UPDATED, event),
  });
  const libraryImport = new LibraryImportService(
    projects,
    (event) => publish(IPC.IMPORT_PROGRESS, event),
    () => void indexInBackground().catch(console.warn),
  );
  const spellcheck = fixtureSpellcheck(settings, publish);

  const handlerTable = createAppHandlers({
    projects,
    settings,
    nosco,
    defaultProjectsDir: projectsDir,
    userDataDir: registryDir,
    citationEnrichment,
    spellcheck,
    libraryImport: {
      cancel: libraryImport.cancel.bind(libraryImport),
      cancelInspection: libraryImport.cancelInspection.bind(libraryImport),
      inspectZoteroPath: libraryImport.inspectZoteroPath.bind(libraryImport),
      runZoteroImport: libraryImport.runZoteroImport.bind(libraryImport),
      importReferenceFiles:
        libraryImport.importReferenceFiles.bind(libraryImport),
      // Substitute a known directory for OS-level profile discovery.
      async detectZotero() {
        const inspection = await libraryImport.inspectZoteroPath(zoteroDir);
        return { installations: [inspection.installation], inspection };
      },
    },
    semanticIndex: {
      clipFigure: semanticIndex.clipFigure.bind(semanticIndex),
      getIndex: semanticIndex.getIndex.bind(semanticIndex),
      reindex: semanticIndex.reindex.bind(semanticIndex),
      getCitationGraph: semanticIndex.getCitationGraph.bind(semanticIndex),
      getVisualCitationGraph:
        semanticIndex.getVisualCitationGraph.bind(semanticIndex),
      getCitationContexts:
        semanticIndex.getCitationContexts.bind(semanticIndex),
      isFullNoscoAvailable:
        semanticIndex.isFullNoscoAvailable.bind(semanticIndex),
      search: semanticIndex.search.bind(semanticIndex),
      indexProjectInBackground: indexInBackground,
    },
    toolchains: tools.toolchains,
    embeddingIndex: tools.embeddingIndex,
    onToolchainProgress: tools.progress,
    onNoscoAvailabilityUpdated: (event) =>
      publish(IPC.NOSCO_AVAILABILITY_UPDATED, event),
    connector: { status: () => projects.getConnectorStatus(version, false) },
    typst: fixtureTypst(),
    lsp: fixtureLsp(projects, publish),
    sync: fixtureSync(publish),
    platform: {
      dialog: {
        async showOpenDialog({ title }) {
          const selected: Record<string, string[]> = {
            'Open a Ziegel project folder': [
              seed.projects[seed.activeProjectId ?? seed.recentProjects[0].id]
                .path,
            ],
            'Choose a folder for your project': [join(root, 'custom-project')],
            'Choose the managed projects folder': [
              join(root, 'managed-projects'),
            ],
            'Choose a folder for the synced project': [
              join(root, 'custom-project'),
            ],
            'Choose the Nosco executable': [join(root, 'bin/nosco')],
            'Choose the Nosco models folder': [join(root, 'models')],
            'Choose a file': [join(samples, 'report.pdf')],
            'Choose PDFs, EPUBs, or HTML snapshots': [
              join(samples, 'report.pdf'),
            ],
            'Import files into Typst': [join(samples, 'intro.typ')],
            'Choose reference files': [join(samples, 'paper.bib')],
            'Choose Zotero data folder': [zoteroDir],
            'Choose linked attachments folder': [samples],
          };
          const filePaths = selected[title ?? ''] ?? [];
          return { canceled: filePaths.length === 0, filePaths };
        },
        async showSaveDialog({ defaultPath }) {
          return {
            canceled: false,
            filePath: join(samples, defaultPath ?? 'export.pdf'),
          };
        },
        async showMessageBox() {
          return { response: 1, checkboxChecked: false };
        },
      },
      shell: {
        async openPath(path) {
          externalLinks.getStore()?.push(path);
          return '';
        },
        async openExternal(url) {
          externalLinks.getStore()?.push(url);
        },
        showItemInFolder() {},
        async trashItem(path) {
          if (!inside(root, path) || path === root)
            throw new Error('Project is outside the harness workspace.');
          await rm(path, { recursive: true, force: true });
        },
      },
      async startDrag() {},
      setWindowTheme() {},
      getAppInfo: () => ({
        version,
        electron: 'harness',
        platform: process.platform,
      }),
      checkEmbeddingsHardware: tools.checkEmbeddingsHardware,
    },
  });
  const handlers = requestHandlers(handlerTable);
  const dispose = async () => {
    citationEnrichment.dispose();
    spellcheck.dispose();
    await libraryImport.dispose();
    await Promise.allSettled(background);
    await projects.closeProject();
    await rm(root, { force: true, recursive: true });
  };

  try {
    await spellcheck.initialize();
    if (seed.activeProjectId)
      await handlerTable.projects.openRecent(seed.activeProjectId);
  } catch (error) {
    await dispose();
    throw error;
  }

  async function state(): Promise<ScenarioState> {
    const snapshot = await projects.getActiveProject();
    async function readEntries(
      entries: { path: string }[],
      read: (path: string) => Promise<string>,
    ) {
      const pairs = await Promise.all(
        entries.map(async ({ path }) => {
          try {
            return [path, await read(path)] as const;
          } catch {
            // A concurrent command can remove a path after the snapshot is read.
            return null;
          }
        }),
      );
      return Object.fromEntries(pairs.filter((pair) => pair !== null));
    }
    const [notes, typst] = await Promise.all([
      readEntries(snapshot?.notes ?? [], handlerTable.notes.read),
      readEntries(snapshot?.typstFiles ?? [], handlerTable.typst.read),
    ]);
    return {
      scenario,
      initialLayout: seed.initialLayout,
      activeProjectId: snapshot?.project.meta.id ?? null,
      snapshot,
      notes,
      typst,
    };
  }

  async function assertWorkspacePath(path: unknown, existing: boolean) {
    if (
      typeof path !== 'string' ||
      !isAbsolute(path) ||
      !inside(root, resolve(path))
    )
      throw new Error('Choose a path inside the harness workspace.');
    const actual = await realpath(path).catch(
      (error: NodeJS.ErrnoException) => {
        if (!existing && error.code === 'ENOENT') return null;
        throw error;
      },
    );
    if (actual && !inside(root, actual))
      throw new Error('Choose a path inside the harness workspace.');
  }

  return {
    state,
    dispose,
    async invoke(
      channel: RequestChannel,
      args: unknown[],
      drops: HarnessDrop[],
    ) {
      const handler = handlers.get(channel);
      if (!handler) throw new Error('Unknown harness command.');
      const channels = ipcDescriptor.requests;
      if (channel === channels.projects.setProjectsDir && args[0])
        await assertWorkspacePath(args[0], false);
      const importPaths =
        channel === channels.sources.importFilePaths ||
        channel === channels.typst.importPaths;
      let staging: string | undefined;
      try {
        if (importPaths) {
          if (!Array.isArray(args[0])) throw new Error('Expected file paths.');
          const staged = new Map<string, string>();
          if (drops.length > 0) {
            staging = await mkdtemp(join(root, 'drop-'));
            for (const [index, { key, name, bytes }] of drops.entries()) {
              if (
                typeof key !== 'string' ||
                typeof name !== 'string' ||
                !name ||
                name !== basename(name) ||
                /[/\\:]/.test(name) ||
                name.includes('\0') ||
                name === '.' ||
                name === '..' ||
                !(bytes instanceof Uint8Array)
              )
                throw new Error('Invalid dropped file.');
              const folder = join(staging, String(index));
              await mkdir(folder);
              const path = join(folder, name);
              await writeFile(path, bytes, { flag: 'wx' });
              staged.set(key, path);
            }
          }
          args[0] = await Promise.all(
            args[0].map(async (path: unknown) => {
              if (typeof path === 'string' && staged.has(path))
                return staged.get(path);
              await assertWorkspacePath(path, true);
              return path;
            }),
          );
        }
        const links: string[] = [];
        const before = projectRevision;
        const result = await externalLinks.run(links, () => handler(...args));
        return {
          result,
          links,
          state: before === projectRevision ? undefined : await state(),
        };
      } finally {
        if (staging) await rm(staging, { recursive: true, force: true });
      }
    },
  };
}

type Workspace = Awaited<ReturnType<typeof createWorkspace>>;
const sessionTimeout = 30_000;

class HarnessSession {
  private stream?: ServerResponse;
  private expiration?: ReturnType<typeof setTimeout>;
  private workspace?: Workspace;
  private readonly inFlight = new Set<Promise<unknown>>();
  private transition: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(private readonly expire: () => void) {
    this.scheduleExpiry();
  }

  private scheduleExpiry() {
    this.expiration = setTimeout(this.expire, sessionTimeout);
    this.expiration.unref();
  }

  attach(response: ServerResponse) {
    clearTimeout(this.expiration);
    this.stream?.end();
    this.stream = response;
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    });
    response.on('error', () => response.destroy());
    response.write('event: ready\ndata: {}\n\n');
    response.on('close', () => {
      if (this.stream !== response) return;
      this.stream = undefined;
      if (!this.closed) this.scheduleExpiry();
    });
  }

  load(scenario: HarnessScenarioName) {
    const loading = this.transition.then(async () => {
      await Promise.allSettled(this.inFlight);
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'ziegel-ui-harness-')),
      );
      let workspace: Workspace | undefined;
      try {
        workspace = await createWorkspace(root, scenario, (event) => {
          if (!this.closed && workspace && this.workspace === workspace)
            this.stream?.write(`data: ${encodeMessage(event)}\n\n`);
        });
        const state = await workspace.state();
        const previous = this.workspace;
        this.workspace = undefined;
        await previous?.dispose();
        this.workspace = workspace;
        return state;
      } catch (error) {
        if (workspace) await workspace.dispose();
        else await rm(root, { recursive: true, force: true });
        throw error;
      }
    });
    this.transition = loading.catch(() => undefined);
    return loading;
  }

  async invoke(
    channel: RequestChannel,
    args: unknown[],
    latency: number,
    drops: HarnessDrop[],
  ) {
    await this.transition;
    const workspace = this.workspace;
    if (this.closed || !workspace)
      throw new Error('Harness session is unavailable.');
    const call = (async () => {
      if (latency > 0) await delay(latency);
      return workspace.invoke(channel, args, drops);
    })();
    this.inFlight.add(call);
    try {
      return await call;
    } finally {
      this.inFlight.delete(call);
    }
  }

  async state() {
    await this.transition;
    if (!this.workspace) throw new Error('Harness session is unavailable.');
    return this.workspace.state();
  }

  async close() {
    this.closed = true;
    clearTimeout(this.expiration);
    const stream = this.stream;
    this.stream = undefined;
    stream?.end();
    await this.transition;
    await Promise.allSettled(this.inFlight);
    await this.workspace?.dispose();
  }
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function body<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 48 * 1024 * 1024)
      throw new HttpError(413, 'Harness request is too large.');
    chunks.push(chunk);
  }
  try {
    return decodeMessage(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid harness request.');
  }
}

export function createHarnessMiddleware() {
  const sessions = new Map<string, HarnessSession>();
  const closing = new Set<Promise<void>>();
  let closed = false;

  function remove(id: string) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    const cleanup = session.close();
    closing.add(cleanup);
    void cleanup.then(
      () => closing.delete(cleanup),
      () => closing.delete(cleanup),
    );
    return cleanup;
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const id = url.searchParams.get('id');
    if (closed) throw new HttpError(503, 'Harness server is shutting down.');
    // The local dev server may be embedded by other pages. Browser commands
    // require a same-origin custom header, and the stream requires its token.
    const host = new URL(`http://${req.headers.host ?? 'invalid'}`);
    if (
      !['localhost', '127.0.0.1', '[::1]'].includes(host.hostname) ||
      req.headers['sec-fetch-site'] === 'cross-site' ||
      (req.headers.origin && new URL(req.headers.origin).host !== host.host)
    )
      throw new HttpError(403, 'Untrusted harness origin.');

    if (req.method === 'GET' && url.pathname === '/events') {
      const session = id && sessions.get(id);
      if (!session) throw new HttpError(404, 'Unknown harness session.');
      session.attach(res);
      return;
    }
    if (req.headers[HARNESS_HEADER] !== '1')
      throw new HttpError(403, 'Missing harness request header.');
    if (req.method === 'POST' && url.pathname === '/session') {
      const { scenario } = await body<{ scenario: HarnessScenarioName }>(req);
      if (!isHarnessScenarioName(scenario))
        throw new HttpError(400, 'Unknown harness scenario.');
      if (closed) throw new HttpError(503, 'Harness server is shutting down.');
      if (sessions.size >= 24)
        throw new HttpError(503, 'Too many harness sessions.');
      const sessionId = randomUUID();
      const session = new HarnessSession(
        () => void remove(sessionId)?.catch(console.warn),
      );
      sessions.set(sessionId, session);
      try {
        return { id: sessionId, state: await session.load(scenario) };
      } catch (error) {
        await remove(sessionId);
        throw error;
      }
    }
    const session = id && sessions.get(id);
    if (!id || !session) throw new HttpError(404, 'Unknown harness session.');
    if (req.method === 'DELETE' && url.pathname === '/session') {
      await remove(id);
      return {};
    }
    if (req.method === 'POST' && url.pathname === '/state')
      return session.state();
    if (req.method === 'POST' && url.pathname === '/scenario') {
      const { scenario } = await body<{ scenario: HarnessScenarioName }>(req);
      if (!isHarnessScenarioName(scenario))
        throw new HttpError(400, 'Unknown harness scenario.');
      return session.load(scenario);
    }
    if (req.method === 'POST' && url.pathname === '/command') {
      const {
        channel,
        args,
        latency,
        drops = [],
      } = await body<{
        channel: RequestChannel;
        args: unknown[];
        latency: number;
        drops?: HarnessDrop[];
      }>(req);
      if (!Array.isArray(args) || !Array.isArray(drops))
        throw new HttpError(400, 'Expected command arguments.');
      return session.invoke(
        channel,
        args,
        Math.min(5000, Math.max(0, Number(latency) || 0)),
        drops,
      );
    }
    throw new HttpError(404, 'Unknown harness route.');
  }

  return {
    middleware(req: IncomingMessage, res: ServerResponse) {
      const send = (status: number, payload: unknown) => {
        if (res.destroyed) return;
        res
          .writeHead(status, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          })
          .end(encodeMessage(payload));
      };
      void handle(req, res).then(
        (result) => {
          if (!res.headersSent) send(200, result);
        },
        (error) => {
          if (res.headersSent) res.destroy();
          else
            send(error instanceof HttpError ? error.status : 400, {
              error: error instanceof Error ? error.message : String(error),
            });
        },
      );
    },
    async dispose() {
      closed = true;
      for (const id of sessions.keys()) void remove(id);
      await Promise.all([...closing]);
    },
  };
}
