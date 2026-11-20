import type {
  ConnectorImportPayload,
  ConnectorStatusResponse,
} from '@maple/shared';

export interface PageDetection {
  source: ConnectorImportPayload['source'];
  detectedAcademic: boolean;
  pdfUrl?: string;
  hostname: string;
}

export type StatusResponse = ConnectorStatusResponse | { connected: false };
export type ImportResponse = { ok: true } | { ok: false; error: string };

type PopupMessage =
  | { type: 'MAPLE_GET_STATUS' }
  | { type: 'MAPLE_IMPORT_SOURCE'; payload: ConnectorImportPayload };

export function messageType(message: unknown): unknown {
  if (typeof message === 'object' && message && 'type' in message) {
    return message.type;
  }
}

export function sendPopupMessage<T extends PopupMessage>(
  message: T,
): Promise<
  T extends { type: 'MAPLE_GET_STATUS' } ? StatusResponse : ImportResponse
> {
  return chrome.runtime.sendMessage(message);
}
