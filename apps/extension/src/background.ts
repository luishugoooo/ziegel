import type {
  ConnectorImportPayload,
  ConnectorStatusResponse,
} from '@maple/shared';
import { extensionApi } from './browser';
import {
  type ImportResponse,
  messageType,
  type StatusResponse,
} from './messages';
import { connectorOrigin, readSettings } from './settings';

const ext = extensionApi();
const offline = { connected: false } as const;

async function connectorRequest(
  path: '/api/status' | '/api/import',
  init?: RequestInit,
): Promise<Response> {
  const { port } = await readSettings();
  return fetch(connectorOrigin(port) + path, {
    ...init,
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(path === '/api/status' ? 5000 : 45_000),
  });
}

async function getStatus(): Promise<StatusResponse> {
  try {
    const response = await connectorRequest('/api/status');
    if (!response.ok) return offline;
    const status = (await response.json()) as ConnectorStatusResponse;
    return status?.ok === true &&
      status.app === 'maple' &&
      Array.isArray(status.projects)
      ? status
      : offline;
  } catch {
    return offline;
  }
}

async function importSource(
  payload: ConnectorImportPayload,
): Promise<ImportResponse> {
  try {
    const response = await connectorRequest('/api/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body: unknown = await response.json().catch(() => null);
    if (
      !response.ok ||
      (body && typeof body === 'object' && 'ok' in body && body.ok === false)
    ) {
      const error =
        body && typeof body === 'object' && 'error' in body && body.error;
      return {
        ok: false,
        error:
          typeof error === 'string' && error
            ? error
            : `Maple couldn't save this source (HTTP ${response.status}).`,
      };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      error: 'Could not reach Maple. Check the desktop app and try again.',
    };
  }
}

function setToolbarIcon(detected: boolean, tabId?: number): void {
  const leaf = detected ? 'maple' : 'maple-dim';
  void ext.action
    .setIcon({
      ...(tabId !== undefined ? { tabId } : {}),
      path: Object.fromEntries(
        [16, 32, 48, 128].map((size) => [size, `icons/${leaf}-${size}.png`]),
      ),
    })
    .catch(() => {
      // The tab may have closed while the icon was being updated.
    });
}

ext.runtime.onInstalled.addListener(() => setToolbarIcon(false));
ext.runtime.onStartup.addListener(() => setToolbarIcon(false));
ext.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status === 'loading' || change.url !== undefined) {
    const url = URL.parse(change.url ?? tab.url ?? '');
    setToolbarIcon(
      Boolean(
        url &&
          ['http:', 'https:'].includes(url.protocol) &&
          /\.pdf$/i.test(url.pathname),
      ),
      tabId,
    );
  }
});

ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = messageType(message);
  if (
    type === 'MAPLE_PAGE_DETECTION' &&
    sender.tab?.id !== undefined &&
    sender.frameId === 0 &&
    typeof message === 'object' &&
    message &&
    'detectedAcademic' in message &&
    typeof message.detectedAcademic === 'boolean'
  ) {
    setToolbarIcon(message.detectedAcademic, sender.tab.id);
    return undefined;
  }

  if (sender.url !== ext.runtime.getURL('popup.html')) return undefined;

  if (type === 'MAPLE_GET_STATUS') {
    void getStatus().then(sendResponse);
    return true;
  }
  if (
    type === 'MAPLE_IMPORT_SOURCE' &&
    typeof message === 'object' &&
    message &&
    'payload' in message
  ) {
    void importSource(message.payload as ConnectorImportPayload).then(
      sendResponse,
    );
    return true;
  }
  return undefined;
});
