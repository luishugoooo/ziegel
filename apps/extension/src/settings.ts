import { extensionApi } from './browser';

export const DEFAULT_PORT = 24816;

export interface Settings {
  port: number;
  autoClose: boolean;
  token?: string;
}

export function isConnectorPort(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 65535
  );
}

export async function readSettings(): Promise<Settings> {
  const { port, autoClose, token } = await extensionApi().storage.local.get([
    'port',
    'autoClose',
    'token',
  ]);
  return {
    port: isConnectorPort(port) ? port : DEFAULT_PORT,
    autoClose: autoClose === true,
    token: typeof token === 'string' && token.trim() ? token.trim() : undefined,
  };
}

export function connectorOrigin(port: number): string {
  return `http://127.0.0.1:${port}`;
}

export function connectorPermissionOrigin(
  port: number,
  firefox: boolean,
): string {
  // Firefox rejects port numbers in match patterns; omit the port to match any port.
  return firefox ? 'http://127.0.0.1/*' : `${connectorOrigin(port)}/*`;
}
