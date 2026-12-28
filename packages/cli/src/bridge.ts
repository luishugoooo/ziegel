import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  Collection,
  NoteSummary,
  SourceHighlight,
  SourceItem,
} from '@ziegel/shared/cli';
import { isPidAlive } from '@ziegel/shared/workspace-files';
import {
  type BridgeConfig,
  type BridgeRuntimeDescriptor,
  type BridgeWorkspaceSnapshot,
  CliError,
  type CliHighlightInput,
  type CliHighlightUpdateFields,
  type CliLibraryAction,
  type CliSourceUpdateFields,
} from './types';

export const DEFAULT_BRIDGE_PORT = 24816;
const PROBE_TIMEOUT_MS = 600;
const REQUEST_TIMEOUT_MS = 10_000;

export function candidateUserDataDirs(
  env: Record<string, string | undefined>,
  platform = process.platform,
): string[] {
  const dirs: string[] = [];
  const custom = env.ZIEGEL_USER_DATA?.trim();
  if (custom) dirs.push(custom);

  const home = env.HOME?.trim() || homedir();
  if (platform === 'darwin') {
    dirs.push(
      join(home, 'Library', 'Application Support', 'Ziegel'),
      join(home, 'Library', 'Application Support', '@ziegel', 'desktop'),
    );
  } else if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || join(home, 'AppData', 'Roaming');
    dirs.push(join(appData, 'Ziegel'), join(appData, '@ziegel', 'desktop'));
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, '.config');
    dirs.push(join(xdgConfig, 'Ziegel'), join(xdgConfig, '@ziegel', 'desktop'));
  }
  return [...new Set(dirs)];
}

async function readJsonFile<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export async function discoverBridgeCandidates(options: {
  bridgeUrl?: string;
  bridgeToken?: string;
  env: Record<string, string | undefined>;
}): Promise<BridgeConfig[]> {
  const explicitUrl =
    options.bridgeUrl?.trim() || options.env.ZIEGEL_BRIDGE_URL?.trim();
  const explicitToken =
    options.bridgeToken?.trim() || options.env.ZIEGEL_BRIDGE_TOKEN?.trim();
  if (explicitUrl) {
    let url: URL;
    try {
      url = new URL(explicitUrl);
    } catch {
      throw new CliError('Invalid bridge URL.', 2);
    }
    if (
      url.protocol !== 'http:' ||
      !['localhost', '127.0.0.1'].includes(url.hostname) ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    )
      throw new CliError(
        'Use a local bridge URL such as http://127.0.0.1:24816.',
        2,
        'INVALID_BRIDGE_URL',
      );
  }
  const candidates: BridgeConfig[] = [];

  if (explicitUrl && explicitToken) {
    candidates.push({
      url: explicitUrl.replace(/\/+$/, ''),
      token: explicitToken,
      source: options.bridgeUrl || options.bridgeToken ? 'flag' : 'env',
    });
    return candidates;
  }

  for (const dir of candidateUserDataDirs(options.env)) {
    const runtime = await readJsonFile<BridgeRuntimeDescriptor>(
      join(dir, 'cli-bridge.json'),
    );
    if (!runtime) continue;
    if (
      !Number.isInteger(runtime.port) ||
      runtime.port < 1 ||
      runtime.port > 65535
    ) {
      if (explicitUrl || explicitToken) {
        throw new CliError('Invalid desktop bridge port.', 1, 'BRIDGE_ERROR');
      }
      continue;
    }
    if (
      !explicitUrl &&
      !explicitToken &&
      typeof runtime.pid === 'number' &&
      !isPidAlive(runtime.pid)
    ) {
      continue;
    }
    const token = explicitToken || runtime.token?.trim();
    if (!token) continue;
    const url = explicitUrl
      ? explicitUrl.replace(/\/+$/, '')
      : `http://127.0.0.1:${runtime.port}`;
    candidates.push({
      url,
      token,
      source: explicitUrl || explicitToken ? 'env' : 'userData',
      userDataDir: dir,
    });
  }

  if (candidates.length === 0 && explicitToken) {
    candidates.push({
      url: (explicitUrl ?? `http://127.0.0.1:${DEFAULT_BRIDGE_PORT}`).replace(
        /\/+$/,
        '',
      ),
      token: explicitToken,
      source: options.bridgeToken || options.bridgeUrl ? 'flag' : 'env',
    });
  }

  return candidates;
}

export interface BridgeProbeResult {
  config: BridgeConfig;
  activeWorkspace: BridgeWorkspaceSnapshot | null;
}

class BridgeHttpError extends CliError {
  constructor(
    message: string,
    readonly status: number,
    readonly isZiegelConnector: boolean,
    code?: string,
  ) {
    super(message, 1, code);
  }
}

async function fetchJson<T>(
  config: BridgeConfig,
  path: string,
  init: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number } = {},
): Promise<{ data: T; isZiegelConnector: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    init.timeoutMs ?? REQUEST_TIMEOUT_MS,
  );
  try {
    const response = await fetch(`${config.url}${path}`, {
      redirect: 'error',
      method: init.method ?? 'GET',
      headers: {
        ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
        ...(init.body !== undefined
          ? {
              'Content-Type':
                init.body instanceof Uint8Array
                  ? 'application/pdf'
                  : 'application/json',
            }
          : {}),
      },
      body:
        init.body instanceof Uint8Array
          ? new Uint8Array(init.body)
          : init.body !== undefined
            ? JSON.stringify(init.body)
            : undefined,
      signal: controller.signal,
    });
    const isZiegelConnector =
      response.headers.get('x-ziegel-connector') === '1';
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!response.ok) {
      const errorMessage =
        parsed &&
        typeof parsed === 'object' &&
        'error' in parsed &&
        typeof (parsed as { error?: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : `Bridge request failed with HTTP ${response.status}.`;
      throw new BridgeHttpError(
        errorMessage,
        response.status,
        isZiegelConnector,
        response.status === 401
          ? 'BRIDGE_AUTH'
          : response.status === 409
            ? 'BRIDGE_CONFLICT'
            : 'BRIDGE_ERROR',
      );
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !('ok' in parsed) ||
      parsed.ok !== true
    )
      throw new BridgeHttpError(
        'Invalid response from Ziegel Desktop.',
        response.status,
        isZiegelConnector,
        'BRIDGE_ERROR',
      );
    return { data: parsed as T, isZiegelConnector };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeBridge(options: {
  bridgeUrl?: string;
  bridgeToken?: string;
  env: Record<string, string | undefined>;
}): Promise<BridgeProbeResult | undefined> {
  const candidates = await discoverBridgeCandidates(options);
  let failure: unknown;
  const explicit = Boolean(
    options.bridgeUrl ||
      options.bridgeToken ||
      options.env.ZIEGEL_BRIDGE_URL ||
      options.env.ZIEGEL_BRIDGE_TOKEN,
  );
  for (const config of candidates) {
    let recognized = false;
    try {
      if (!explicit) {
        // A stale runtime file may point to a different local service.
        const { data } = await fetchJson<{ app: string }>(
          { ...config, token: '' },
          '/api/status',
          { timeoutMs: PROBE_TIMEOUT_MS },
        );
        if (data.app !== 'ziegel') continue;
        recognized = true;
      }
      const { data: workspaceResponse, isZiegelConnector } = await fetchJson<{
        ok: true;
        app?: string;
        version?: string;
        workspace: BridgeWorkspaceSnapshot | null;
      }>(config, '/api/cli/workspace', { timeoutMs: PROBE_TIMEOUT_MS });
      if (!isZiegelConnector && workspaceResponse.app !== 'ziegel') {
        throw new BridgeHttpError(
          'Endpoint is not a Ziegel Desktop bridge.',
          200,
          false,
          'BRIDGE_ERROR',
        );
      }
      if (
        workspaceResponse.workspace !== null &&
        !workspaceResponse.workspace?.workspace?.meta?.id
      ) {
        throw new BridgeHttpError(
          'Invalid workspace response from Ziegel Desktop.',
          200,
          isZiegelConnector,
          'BRIDGE_ERROR',
        );
      }
      return {
        config,
        activeWorkspace: workspaceResponse.workspace ?? null,
      };
    } catch (error) {
      if (
        explicit ||
        recognized ||
        (error instanceof BridgeHttpError && error.isZiegelConnector)
      ) {
        failure = error;
      }
      // In auto-discovery mode, connection errors, timeouts, or a non-Ziegel
      // service occupying the port fall back cleanly to standalone mode.
    }
  }
  if (failure instanceof CliError) throw failure;
  if (explicit || failure)
    throw new CliError(
      'Could not verify Ziegel Desktop. Check bridge settings and retry.',
      1,
      'BRIDGE_UNAVAILABLE',
    );
  return undefined;
}

export class BridgeClient {
  constructor(
    readonly config: BridgeConfig,
    readonly workspaceId: string,
  ) {}

  private async uploadPdf(bytes: Uint8Array) {
    const { data: uploaded } = await fetchJson<{ uploadId: string }>(
      this.config,
      '/api/cli/attachment-uploads/pdf',
      { method: 'POST', body: bytes, timeoutMs: 60000 },
    );
    return uploaded.uploadId;
  }

  async addSources(sources: SourceItem[], pdf?: Uint8Array) {
    const { data: response } = await fetchJson<{ sources: SourceItem[] }>(
      this.config,
      '/api/cli/sources/add',
      {
        method: 'POST',
        body: {
          workspaceId: this.workspaceId,
          sources,
          pdfName: pdf ? sources[0].attachments[0].name : undefined,
          uploadId: pdf ? await this.uploadPdf(pdf) : undefined,
        },
        timeoutMs: 60000,
      },
    );
    return response.sources;
  }

  async attachPdf(sourceId: string, pdf: Uint8Array, pdfName?: string) {
    const { data: response } = await fetchJson<{ source: SourceItem }>(
      this.config,
      '/api/cli/sources/attach',
      {
        method: 'POST',
        body: {
          workspaceId: this.workspaceId,
          sourceId,
          pdfName,
          uploadId: await this.uploadPdf(pdf),
        },
        timeoutMs: 60000,
      },
    );
    return response.source;
  }

  async updateSource(
    sourceId: string,
    changes?: CliSourceUpdateFields,
    read?: boolean,
  ): Promise<SourceItem> {
    const { data: response } = await fetchJson<{
      ok: true;
      source: SourceItem;
    }>(this.config, '/api/cli/sources/update', {
      method: 'POST',
      body: { workspaceId: this.workspaceId, sourceId, changes, read },
    });
    return response.source;
  }

  async bulkSources(action: CliLibraryAction): Promise<number> {
    const { data: response } = await fetchJson<{ ok: true; updated: number }>(
      this.config,
      '/api/cli/sources/bulk',
      {
        method: 'POST',
        body: { workspaceId: this.workspaceId, action },
      },
    );
    return response.updated;
  }

  async addHighlight(
    sourceId: string,
    input: CliHighlightInput,
  ): Promise<SourceHighlight> {
    const { data: response } = await fetchJson<{
      ok: true;
      highlight: SourceHighlight;
    }>(this.config, '/api/cli/highlights/add', {
      method: 'POST',
      body: { workspaceId: this.workspaceId, sourceId, input },
    });
    return response.highlight;
  }

  async updateHighlight(
    sourceId: string,
    highlightId: string,
    changes: CliHighlightUpdateFields,
  ): Promise<SourceHighlight> {
    const { data: response } = await fetchJson<{
      ok: true;
      highlight: SourceHighlight;
    }>(this.config, '/api/cli/highlights/update', {
      method: 'POST',
      body: {
        workspaceId: this.workspaceId,
        sourceId,
        highlightId,
        changes: {
          ...changes,
          ...(Object.hasOwn(changes, 'annotation') &&
          changes.annotation === undefined
            ? { annotation: null }
            : {}),
        },
      },
    });
    return response.highlight;
  }

  async deleteHighlight(sourceId: string, highlightId: string): Promise<void> {
    await fetchJson<{ ok: true }>(this.config, '/api/cli/highlights/delete', {
      method: 'POST',
      body: { workspaceId: this.workspaceId, sourceId, highlightId },
    });
  }

  async changeCollection(
    action: string,
    notes: boolean,
    changes: Partial<Pick<Collection, 'name' | 'parentId'>>,
    id?: string,
  ) {
    const { data: response } = await fetchJson<{ collection: Collection }>(
      this.config,
      `/api/cli/collections/${action}`,
      {
        method: 'POST',
        body: { workspaceId: this.workspaceId, ...changes, id, notes },
      },
    );
    return response.collection;
  }

  async updateNoteCollections(path: string, collectionIds: string[]) {
    await fetchJson(this.config, '/api/cli/notes/collections', {
      method: 'POST',
      body: { workspaceId: this.workspaceId, path, collectionIds },
    });
  }

  async readNote(path: string): Promise<string> {
    const { data: response } = await fetchJson<{
      ok: true;
      path: string;
      content: string;
    }>(this.config, '/api/cli/notes/read', {
      method: 'POST',
      body: { workspaceId: this.workspaceId, path },
    });
    return response.content;
  }

  async createNote(
    path: string,
    content: string,
    collectionId?: string,
  ): Promise<NoteSummary> {
    const { data: response } = await fetchJson<{
      ok: true;
      note: NoteSummary;
    }>(this.config, '/api/cli/notes/create', {
      method: 'POST',
      body: { workspaceId: this.workspaceId, path, content, collectionId },
    });
    return response.note;
  }

  async writeNote(path: string, content: string): Promise<NoteSummary> {
    const { data: response } = await fetchJson<{
      ok: true;
      note: NoteSummary;
    }>(this.config, '/api/cli/notes/write', {
      method: 'POST',
      body: { workspaceId: this.workspaceId, path, content },
    });
    return response.note;
  }

  async appendNote(path: string, content: string): Promise<NoteSummary> {
    const { data: response } = await fetchJson<{
      ok: true;
      note: NoteSummary;
    }>(this.config, '/api/cli/notes/append', {
      method: 'POST',
      body: { workspaceId: this.workspaceId, path, content },
    });
    return response.note;
  }

  async regenerateBib(): Promise<string> {
    const { data: response } = await fetchJson<{ ok: true; bibtex: string }>(
      this.config,
      '/api/cli/bib',
      {
        method: 'POST',
        body: { workspaceId: this.workspaceId },
      },
    );
    return response.bibtex;
  }
}
