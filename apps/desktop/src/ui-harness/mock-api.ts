import type {
  SemanticPdfIndex,
  SourceItem,
  TypstDiagnostic,
} from '@ziegel/shared';
import type {
  EmbeddingsAvailability,
  ImportProgressEvent,
  ProjectSnapshot,
  ToolchainProgressEvent,
  TypstPreviewStatusEvent,
  ZiegelApi,
} from '../shared/ipc';
import * as IPC from '../shared/ipc';
import {
  bindEvents,
  bindRequests,
  ipcDescriptor,
} from '../shared/ipc-descriptor';
import type { ScenarioLayoutSeed } from './fixtures';
import {
  decodeMessage,
  encodeMessage,
  HARNESS_ENDPOINT,
  HARNESS_HEADER,
  type HarnessDrop,
  type HarnessPush,
  type HarnessScenarioName,
  isHarnessScenarioName,
  type ScenarioState,
} from './transport';

export interface SavedLogEntry {
  kind: 'note' | 'typst';
  path: string;
  content: string;
  at: number;
}

export interface ExternalLinkEntry {
  url: string;
  at: number;
}

export interface LspCallEntry {
  method: string;
  path: string;
  args?: unknown;
  at: number;
}

export interface FailureRule {
  message: string;
  once: boolean;
}

export interface ZiegelHarnessController {
  readonly scenario: HarnessScenarioName;
  loadScenario(name: HarnessScenarioName): Promise<void>;
  setLatency(ms: number): void;
  fail(
    operation: string,
    messageOrDisable: string | false,
    options?: { once?: boolean },
  ): void;
  clearFailures(): void;
  emit: {
    diagnostics(path: string, diagnostics: TypstDiagnostic[]): void;
    previewStatus(
      path: string,
      status: TypstPreviewStatusEvent['status'],
      message?: string,
    ): void;
    showDocument(path: string, line: number, column?: number): void;
    projectUpdated(snapshot?: ProjectSnapshot | null): void;
    noteUpdated(path: string, content: string | null): Promise<void>;
    toolchainProgress(event: ToolchainProgressEvent): void;
    semanticIndexUpdated(
      sourceId: string,
      index: SemanticPdfIndex | null,
    ): void;
    embeddingsStatusUpdated(status: EmbeddingsAvailability): void;
    sourceUpgraded(source: SourceItem, provider?: string): void;
    importProgress(event: ImportProgressEvent): void;
  };
  logs: {
    savedLog: SavedLogEntry[];
    externalLinks: ExternalLinkEntry[];
    lspCalls: LspCallEntry[];
    clear(): void;
  };
  getState(): {
    scenario: HarnessScenarioName;
    latencyMs: number;
    activeProjectId: string | null;
    snapshot: ProjectSnapshot | null;
    notes: Record<string, string>;
    typst: Record<string, string>;
    failures: Record<string, FailureRule>;
  };
}

declare global {
  interface Window {
    __ziegelHarness?: ZiegelHarnessController;
  }
}

function seedLayoutStorage(
  projectId: string | null,
  layout: ScenarioLayoutSeed | undefined,
  force: boolean,
): void {
  if (!projectId || !layout) return;
  try {
    const key = `ziegel:workspace:v2:${projectId}`;
    if (!force && localStorage.getItem(key)) return;
    localStorage.setItem(key, JSON.stringify(layout));
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
}

export interface InstallHarnessOptions {
  scenario?: HarnessScenarioName;
  latencyMs?: number;
  forceLayout?: boolean;
}

export interface HarnessTransport {
  origin: string;
  post<T>(route: string, body?: unknown): Promise<T>;
  connect(
    id: string,
    onPush: (push: HarnessPush) => void,
    onReconnect: () => void,
  ): Promise<void>;
  typstSaved?(path: string): void;
}

function browserTransport(): HarnessTransport {
  async function send<T>(
    route: string,
    method: 'POST' | 'DELETE',
    body?: unknown,
    keepalive?: boolean,
  ): Promise<T> {
    const response = await fetch(`${HARNESS_ENDPOINT}/${route}`, {
      method,
      headers: { [HARNESS_HEADER]: '1', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : encodeMessage(body),
      keepalive,
    });
    const result = decodeMessage<T & { error?: string }>(await response.text());
    if (!response.ok)
      throw new Error(result.error ?? 'Harness request failed.');
    return result;
  }

  return {
    origin: location.origin,
    post: (route, body) => send(route, 'POST', body),
    async connect(id, onPush, onReconnect) {
      const query = new URLSearchParams({ id });
      const stream = new EventSource(`${HARNESS_ENDPOINT}/events?${query}`);
      stream.onmessage = ({ data }: MessageEvent<string>) =>
        onPush(decodeMessage<HarnessPush>(data));
      const dispose = () => {
        stream.close();
        void send(`session?${query}`, 'DELETE', undefined, true).catch(
          () => undefined,
        );
      };
      window.addEventListener('pagehide', dispose, { once: true });
      await new Promise<void>((ready, reject) => {
        stream.addEventListener('ready', () => ready(), { once: true });
        stream.addEventListener(
          'error',
          () => reject(new Error('Harness event stream is unavailable.')),
          { once: true },
        );
      }).catch((error) => {
        window.removeEventListener('pagehide', dispose);
        dispose();
        throw error;
      });
      stream.addEventListener('ready', onReconnect);
    },
    typstSaved: (path) =>
      window.dispatchEvent(
        new CustomEvent('ziegel-harness:typst-saved', { detail: { path } }),
      ),
  };
}

const suggestions: Record<string, string[]> = {
  teh: ['the', 'ten', 'tea'],
  recieve: ['receive', 'relieve'],
  occured: ['occurred'],
  seperate: ['separate'],
  definately: ['definitely'],
  accomodate: ['accommodate'],
  speling: ['spelling', 'spilling'],
  writting: ['writing'],
};

export async function createZiegelHarness(
  options: InstallHarnessOptions = {},
  transport: HarnessTransport = browserTransport(),
): Promise<{
  api: ZiegelApi;
  controller: ZiegelHarnessController;
}> {
  const { post } = transport;
  const session = await post<{ id: string; state: ScenarioState }>('session', {
    scenario: options.scenario ?? 'default',
  });
  const route = (name: string) =>
    `${name}?id=${encodeURIComponent(session.id)}`;
  let state = session.state;
  let latencyMs = options.latencyMs ?? 20;
  let transition: Promise<unknown> = Promise.resolve();
  let activeProjectId = state.activeProjectId;
  const failures = new Map<string, FailureRule>();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const savedLog: SavedLogEntry[] = [];
  const externalLinks: ExternalLinkEntry[] = [];
  const lspCalls: LspCallEntry[] = [];
  const droppedFiles = new Map<string, File>();

  function updateState(next: ScenarioState, forceLayout?: boolean) {
    state = next;
    activeProjectId = next.activeProjectId;
    if (forceLayout !== undefined)
      seedLayoutStorage(activeProjectId, state.initialLayout, forceLayout);
  }
  updateState(state, options.forceLayout ?? false);

  function publish(channel: string, payload: unknown) {
    if (channel === IPC.PROJECT_UPDATED) {
      const projectEvent = payload as
        | IPC.ProjectChangeEvent
        | IPC.ProjectUpdatedEvent;
      activeProjectId = projectEvent.activeProjectId;
    }
    for (const listener of listeners.get(channel) ?? []) listener(payload);
  }

  function subscribe<T>(channel: string, listener: (event: T) => void) {
    const callback = (payload: unknown) => listener(payload as T);
    let subscriptions = listeners.get(channel);
    if (!subscriptions) {
      subscriptions = new Set();
      listeners.set(channel, subscriptions);
    }
    subscriptions.add(callback);
    return () => {
      subscriptions.delete(callback);
    };
  }

  await transport.connect(
    session.id,
    ({ channel, payload }) => publish(channel, payload),
    () => {
      // The stream may have missed deltas while reconnecting.
      void post<ScenarioState>(route('state'))
        .then((current) => {
          updateState(current);
          emitProject();
        })
        .catch(console.warn);
    },
  );

  function logCall(operation: string, args: unknown[], result: unknown) {
    const [path, value, extra] = args;
    if (typeof path !== 'string') return;
    const at = Date.now();
    if (
      (operation === 'notes.write' || operation === 'typst.write') &&
      typeof value === 'string'
    ) {
      savedLog.push({
        kind: operation === 'notes.write' ? 'note' : 'typst',
        path,
        content: value,
        at,
      });
      if (operation === 'typst.write') transport.typstSaved?.(path);
    }
    if (!/^typst\.(lsp|preview|exportPdf)/.test(operation)) return;
    const method = operation.slice('typst.'.length);
    const details =
      method === 'lspOpen' || method === 'lspChange'
        ? { version: extra, length: String(value).length }
        : method === 'lspSave'
          ? { length: typeof value === 'string' ? value.length : undefined }
          : method === 'previewStart'
            ? { taskId: (result as IPC.TypstPreviewStartResult).taskId }
            : method === 'previewScroll'
              ? { position: value, previewPath: extra }
              : value === undefined
                ? undefined
                : { position: value, triggerCharacter: extra };
    lspCalls.push({ method, path, args: details, at });
  }

  const requests = bindRequests(async (channel, ...args) => {
    await transition;
    const operation = channel.slice('ziegel:'.length).replace(':', '.');
    const failure = failures.get(operation);
    if (failure) {
      if (failure.once) failures.delete(operation);
      if (latencyMs)
        await new Promise((resolve) => setTimeout(resolve, latencyMs));
      throw new Error(failure.message);
    }
    const drops: HarnessDrop[] = [];
    if (
      (channel === ipcDescriptor.requests.sources.attachPaths ||
        channel === ipcDescriptor.requests.sources.importFilePaths ||
        channel === ipcDescriptor.requests.typst.importPaths) &&
      Array.isArray(args[0])
    ) {
      for (const key of new Set(args[0])) {
        const file = droppedFiles.get(key);
        if (file)
          drops.push({
            key,
            name: file.name,
            bytes: new Uint8Array(await file.arrayBuffer()),
          });
      }
    }
    const reply = await post<{
      result: unknown;
      links: string[];
      state?: ScenarioState;
    }>(route('command'), {
      channel,
      args,
      latency: latencyMs,
      drops,
    });
    for (const { key } of drops) droppedFiles.delete(key);
    if (reply.state) updateState(reply.state);
    for (const url of reply.links) externalLinks.push({ url, at: Date.now() });
    logCall(operation, args, reply.result);
    if (channel === ipcDescriptor.requests.typst.previewStart) {
      const result = reply.result as IPC.TypstPreviewStartResult;
      return { ...result, url: new URL(result.url, transport.origin).href };
    }
    return reply.result;
  });
  const api: ZiegelApi = {
    ...requests,
    files: {
      ...requests.files,
      canStartDrag: false,
      getPath(file) {
        const key = `/harness/dropped/${crypto.randomUUID()}/${file.name}`;
        droppedFiles.set(key, file);
        return key;
      },
    },
    spellcheck: {
      ...requests.spellcheck,
      isWordMisspelled: (word) =>
        Object.hasOwn(suggestions, word.toLowerCase()),
      getWordSuggestions: (word) => suggestions[word.toLowerCase()] ?? [],
    },
    toolchains: {
      ...requests.toolchains,
      onProgress: (listener) =>
        subscribe(ipcDescriptor.toolchainProgress, listener),
    },
    events: bindEvents(subscribe),
  };

  function emitProject(snapshot = state.snapshot) {
    const projectId = snapshot?.project.meta.id ?? null;
    publish(IPC.PROJECT_UPDATED, {
      projectId,
      activeProjectId: projectId,
      snapshot,
    });
  }
  function emitActive(channel: string, payload: object) {
    if (activeProjectId)
      publish(channel, { projectId: activeProjectId, ...payload });
  }

  return {
    api,
    controller: {
      get scenario() {
        return state.scenario;
      },
      loadScenario(scenario) {
        const loading = transition.then(async () => {
          updateState(
            await post<ScenarioState>(route('scenario'), { scenario }),
            true,
          );
          emitProject();
        });
        transition = loading.catch(console.warn);
        return loading;
      },
      setLatency(ms) {
        latencyMs = Math.min(5000, Math.max(0, Number(ms) || 0));
      },
      fail(operation, messageOrDisable, failOptions) {
        if (messageOrDisable === false) failures.delete(operation);
        else
          failures.set(operation, {
            message: messageOrDisable,
            once: failOptions?.once ?? false,
          });
      },
      clearFailures() {
        failures.clear();
      },
      emit: {
        diagnostics: (path, diagnostics) =>
          emitActive(IPC.TYPST_DIAGNOSTICS, { path, diagnostics }),
        previewStatus: (path, status, message) =>
          emitActive(IPC.TYPST_PREVIEW_STATUS, { path, status, message }),
        showDocument: (path, line, column = 1) =>
          emitActive(IPC.TYPST_SHOW_DOCUMENT, { path, line, column }),
        projectUpdated: emitProject,
        async noteUpdated(path, content) {
          if (!activeProjectId) return;
          if (content === null) {
            emitActive(IPC.NOTE_UPDATED, { path, content });
            return;
          }
          await transition;
          const { state: next } = await post<{ state?: ScenarioState }>(
            route('command'),
            {
              channel: ipcDescriptor.requests.notes.write,
              args: [path, content],
              latency: 0,
            },
          );
          if (next) updateState(next);
        },
        toolchainProgress: (event) => publish(IPC.TOOLCHAIN_PROGRESS, event),
        semanticIndexUpdated: (sourceId, index) =>
          emitActive(IPC.SEMANTIC_INDEX_UPDATED, { sourceId, index }),
        embeddingsStatusUpdated: (status) =>
          publish(IPC.EMBEDDINGS_STATUS_UPDATED, status),
        sourceUpgraded: (source, provider = 'crossref') =>
          emitActive(IPC.SOURCE_UPGRADED, { source, provider }),
        importProgress: (event) => publish(IPC.IMPORT_PROGRESS, event),
      },
      logs: {
        savedLog,
        externalLinks,
        lspCalls,
        clear() {
          savedLog.length = externalLinks.length = lspCalls.length = 0;
        },
      },
      getState() {
        const { snapshot, scenario, notes, typst } = state;
        return structuredClone({
          snapshot,
          scenario,
          notes,
          typst,
          activeProjectId,
          latencyMs,
          failures: Object.fromEntries(failures),
        });
      },
    },
  };
}

export async function installZiegelHarness(): Promise<ZiegelHarnessController> {
  const params = new URLSearchParams(location.search);
  const rawScenario = params.get('scenario');
  const scenario = isHarnessScenarioName(rawScenario) ? rawScenario : 'default';
  const rawLatency = params.get('latency');
  const latencyMs =
    rawLatency !== null && Number.isFinite(Number(rawLatency))
      ? Math.max(0, Number(rawLatency))
      : 20;

  const theme = params.get('theme');
  if (theme === 'light' || theme === 'dark' || theme === 'system') {
    try {
      localStorage.setItem('ziegel.theme', theme);
      const raw = localStorage.getItem('ziegel:v1:prefs');
      const parsed = raw ? (JSON.parse(raw) as unknown) : {};
      const next =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? { ...(parsed as Record<string, unknown>), theme }
          : { theme };
      localStorage.setItem('ziegel:v1:prefs', JSON.stringify(next));
    } catch {
      /* Storage is optional. */
    }
  }

  const { api, controller } = await createZiegelHarness({
    scenario,
    latencyMs,
    forceLayout: rawScenario !== null || params.get('reset') === '1',
  });
  window.ziegel = api;
  window.__ziegelHarness = controller;
  return controller;
}
