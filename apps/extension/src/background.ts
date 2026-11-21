import type {
  ConnectorImportPayload,
  ConnectorImportResponse,
  ConnectorPdfUploadResponse,
  ConnectorStatusResponse,
} from '@maple/shared';
import { extensionApi } from './browser';
import { isPdfUrl } from './extractor-fallback';
import {
  type ImportResponse,
  messageType,
  pdfChunkBytes,
  type StatusResponse,
} from './messages';
import { fetchPdfBytes, hasPdfMagic } from './pdf-fetch';
import { connectorOrigin, readSettings } from './settings';

const ext = extensionApi();
const offline = { connected: false } as const;

async function connectorRequest(
  path: '/api/status' | '/api/import' | '/api/pdf-uploads',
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

async function fetchPagePdf(
  tabId: number,
  pageUrl: string,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const info = await ext.tabs.sendMessage<{ id: string; size: number } | null>(
    tabId,
    { type: 'MAPLE_FETCH_PAGE_PDF', pageUrl },
    { frameId: 0 },
  );
  if (
    !info ||
    !Number.isInteger(info.size) ||
    info.size <= 0 ||
    info.size > 100 * 1024 * 1024
  )
    return;
  const bytes = new Uint8Array(info.size);
  for (let offset = 0; offset < bytes.length; offset += pdfChunkBytes) {
    const encoded = await ext.tabs.sendMessage<string>(
      tabId,
      { type: 'MAPLE_READ_PDF_CHUNK', id: info.id, offset },
      { frameId: 0 },
    );
    const chunk = atob(encoded);
    if (chunk.length !== Math.min(pdfChunkBytes, bytes.length - offset)) return;
    for (let i = 0; i < chunk.length; i++)
      bytes[offset + i] = chunk.charCodeAt(i);
  }
  return hasPdfMagic(bytes) ? bytes : undefined;
}

async function uploadPdf(
  payload: ConnectorImportPayload,
  tabId?: number,
): Promise<string | undefined> {
  const candidates = [
    payload.pdfUrl,
    ...(payload.pdfFallbackUrls ?? []),
  ].filter((url): url is string => Boolean(url));
  if (!candidates.length) return;
  const result = await fetchPdfBytes(candidates);
  const bytes = result.ok
    ? result.bytes
    : tabId !== undefined && payload.pageUrl
      ? await fetchPagePdf(tabId, payload.pageUrl).catch(() => undefined)
      : undefined;
  if (!bytes) return;
  const response = await connectorRequest('/api/pdf-uploads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/pdf' },
    body: bytes,
  });
  if (!response.ok) return;
  const body = (await response.json()) as ConnectorPdfUploadResponse;
  return body.ok && typeof body.uploadId === 'string'
    ? body.uploadId
    : undefined;
}

async function importSource(
  payload: ConnectorImportPayload,
  tabId?: number,
): Promise<ImportResponse> {
  try {
    const pdfUploadId = await uploadPdf(payload, tabId).catch(() => undefined);
    const response = await connectorRequest('/api/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, pdfUploadId }),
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
    if (body && typeof body === 'object' && 'ok' in body && body.ok === true)
      return body as ConnectorImportResponse;
    return { ok: false, error: 'Maple returned an invalid save response.' };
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
        url && ['http:', 'https:'].includes(url.protocol) && isPdfUrl(url),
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
    typeof message.detectedAcademic === 'boolean' &&
    'pageUrl' in message &&
    message.pageUrl === sender.tab.url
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
    void importSource(
      message.payload as ConnectorImportPayload,
      'tabId' in message && typeof message.tabId === 'number'
        ? message.tabId
        : undefined,
    ).then(sendResponse);
    return true;
  }
  return undefined;
});
