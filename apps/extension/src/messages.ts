import type {
  ConnectorImportPayload,
  ConnectorImportResponse,
  ConnectorMatchRequest,
  ConnectorMatchResponse,
  ConnectorStatusResponse,
} from '@ziegel/shared';
import { extensionApi } from './browser';

export interface PageDetection {
  source: ConnectorImportPayload['source'];
  detectedAcademic: boolean;
  pdfUrl?: string;
  pdfFallbackUrls?: string[];
  pageUrl: string;
  isDirectPdf?: boolean;
  hostname: string;
}

export type StatusResponse = ConnectorStatusResponse | { connected: false };
export type MatchResponse =
  | ConnectorMatchResponse
  | { ok: false; error: string };
export type ImportResponse =
  | ConnectorImportResponse
  | { ok: false; error: string };

type PopupMessage =
  | { type: 'ZIEGEL_GET_STATUS' }
  | { type: 'ZIEGEL_MATCH_SOURCE'; payload: ConnectorMatchRequest }
  | {
      type: 'ZIEGEL_IMPORT_SOURCE';
      payload: ConnectorImportPayload;
      tabId?: number;
      captureSnapshot?: boolean;
    };

export function messageType(message: unknown): unknown {
  if (typeof message === 'object' && message && 'type' in message) {
    return message.type;
  }
}

export function sendPopupMessage<T extends PopupMessage>(
  message: T,
): Promise<
  T extends { type: 'ZIEGEL_GET_STATUS' }
    ? StatusResponse
    : T extends { type: 'ZIEGEL_MATCH_SOURCE' }
      ? MatchResponse
      : ImportResponse
> {
  return extensionApi().runtime.sendMessage(message);
}

export const pdfChunkBytes = 256 * 1024;

export const snapshotChunkBytes = pdfChunkBytes;

export interface SnapshotTransfer {
  id: string;
  size: number;
}
