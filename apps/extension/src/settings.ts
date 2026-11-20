export const DEFAULT_PORT = 24816;

export interface Settings {
  port: number;
  autoClose: boolean;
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
  const { port, autoClose } = await chrome.storage.local.get([
    'port',
    'autoClose',
  ]);
  return {
    port: isConnectorPort(port) ? port : DEFAULT_PORT,
    autoClose: autoClose === true,
  };
}

export function connectorOrigin(port: number): string {
  return `http://127.0.0.1:${port}`;
}
