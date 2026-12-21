import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  Collection,
  ConnectorStatusResponse,
  NoteSummary,
  SourceHighlight,
  SourceItem,
} from '@ziegel/shared/cli';
import {
  type BridgeConfig,
  type BridgeProjectSnapshot,
  type BridgeRuntimeDescriptor,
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
    const settings = await readJsonFile<{ connectorToken?: string }>(
      join(dir, 'settings.json'),
    );
    const token = explicitToken || settings?.connectorToken?.trim();
    if (!token) continue;
    const runtime = await readJsonFile<BridgeRuntimeDescriptor>(
      join(dir, 'cli-bridge.json'),
    );
    const url = explicitUrl
      ? explicitUrl.replace(/\/+$/, '')
      : `http://127.0.0.1:${runtime?.port ?? DEFAULT_BRIDGE_PORT}`;
    candidates.push({
      url,
      token,
      source: explicitUrl || explicitToken ? 'env' : 'userData',
      userDataDir: dir,
    });
  }

  return candidates;
}

export interface BridgeProbeResult {
  config: BridgeConfig;
  status: ConnectorStatusResponse;
  activeProject: BridgeProjectSnapshot | null;
}

async function fetchJson<T>(
  config: BridgeConfig,
  path: string,
  init: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    init.timeoutMs ?? REQUEST_TIMEOUT_MS,
  );
  try {
    const response = await fetch(`${config.url}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...(init.body !== undefined
          ? { 'Content-Type': 'application/json' }
          : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });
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
      throw new CliError(
        errorMessage,
        1,
        response.status === 409 ? 'BRIDGE_CONFLICT' : 'BRIDGE_ERROR',
      );
    }
    return parsed as T;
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
  for (const config of candidates) {
    try {
      const status = await fetchJson<ConnectorStatusResponse>(
        config,
        '/api/status',
        { timeoutMs: PROBE_TIMEOUT_MS },
      );
      if (!status?.ok || !status.authenticated) continue;
      const projectResponse = await fetchJson<{
        ok: true;
        project: BridgeProjectSnapshot | null;
      }>(config, '/api/cli/project', { timeoutMs: PROBE_TIMEOUT_MS });
      return {
        config,
        status,
        activeProject: projectResponse.project ?? null,
      };
    } catch {
      // Try next candidate or fall back to standalone mode.
    }
  }
  return undefined;
}

export class BridgeClient {
  constructor(
    readonly config: BridgeConfig,
    readonly projectId: string,
  ) {}

  async getProject(): Promise<BridgeProjectSnapshot | null> {
    const response = await fetchJson<{
      ok: true;
      project: BridgeProjectSnapshot | null;
    }>(this.config, '/api/cli/project');
    return response.project ?? null;
  }

  async updateSource(
    sourceId: string,
    changes?: CliSourceUpdateFields,
    read?: boolean,
  ): Promise<SourceItem> {
    const response = await fetchJson<{ ok: true; source: SourceItem }>(
      this.config,
      '/api/cli/sources/update',
      {
        method: 'POST',
        body: { projectId: this.projectId, sourceId, changes, read },
      },
    );
    return response.source;
  }

  async bulkSources(
    action: CliLibraryAction,
    reader?: string,
  ): Promise<number> {
    const response = await fetchJson<{ ok: true; updated: number }>(
      this.config,
      '/api/cli/sources/bulk',
      {
        method: 'POST',
        body: { projectId: this.projectId, action, reader },
      },
    );
    return response.updated;
  }

  async addHighlight(
    sourceId: string,
    input: CliHighlightInput,
  ): Promise<SourceHighlight> {
    const response = await fetchJson<{ ok: true; highlight: SourceHighlight }>(
      this.config,
      '/api/cli/highlights/add',
      {
        method: 'POST',
        body: { projectId: this.projectId, sourceId, input },
      },
    );
    return response.highlight;
  }

  async updateHighlight(
    sourceId: string,
    highlightId: string,
    changes: CliHighlightUpdateFields,
  ): Promise<SourceHighlight> {
    const response = await fetchJson<{ ok: true; highlight: SourceHighlight }>(
      this.config,
      '/api/cli/highlights/update',
      {
        method: 'POST',
        body: { projectId: this.projectId, sourceId, highlightId, changes },
      },
    );
    return response.highlight;
  }

  async deleteHighlight(sourceId: string, highlightId: string): Promise<void> {
    await fetchJson<{ ok: true }>(this.config, '/api/cli/highlights/delete', {
      method: 'POST',
      body: { projectId: this.projectId, sourceId, highlightId },
    });
  }

  async createCollection(
    name: string,
    parentId?: string | null,
  ): Promise<Collection> {
    const response = await fetchJson<{ ok: true; collection: Collection }>(
      this.config,
      '/api/cli/collections/create',
      {
        method: 'POST',
        body: { projectId: this.projectId, name, parentId },
      },
    );
    return response.collection;
  }

  async readNote(path: string): Promise<string> {
    const response = await fetchJson<{
      ok: true;
      path: string;
      content: string;
    }>(this.config, '/api/cli/notes/read', {
      method: 'POST',
      body: { projectId: this.projectId, path },
    });
    return response.content;
  }

  async createNote(
    path: string,
    content: string,
    collectionId?: string,
  ): Promise<NoteSummary> {
    const response = await fetchJson<{ ok: true; note: NoteSummary }>(
      this.config,
      '/api/cli/notes/create',
      {
        method: 'POST',
        body: { projectId: this.projectId, path, content, collectionId },
      },
    );
    return response.note;
  }

  async writeNote(path: string, content: string): Promise<NoteSummary> {
    const response = await fetchJson<{ ok: true; note: NoteSummary }>(
      this.config,
      '/api/cli/notes/write',
      {
        method: 'POST',
        body: { projectId: this.projectId, path, content },
      },
    );
    return response.note;
  }

  async regenerateBib(): Promise<string> {
    const response = await fetchJson<{ ok: true; bibtex: string }>(
      this.config,
      '/api/cli/bib',
      {
        method: 'POST',
        body: { projectId: this.projectId },
      },
    );
    return response.bibtex;
  }
}
