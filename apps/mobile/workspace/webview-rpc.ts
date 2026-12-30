import { toByteArray } from 'base64-js';

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage(message: string): void };
    __ziegelReceive?: (message: unknown) => void;
  }
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

let nextId = 1;
const pending = new Map<number, Pending>();
const listeners = new Set<(message: unknown) => void>();

window.__ziegelReceive = (message: unknown) => {
  if (
    message &&
    typeof message === 'object' &&
    (message as { type?: unknown }).type === 'rpc-result'
  ) {
    const res = message as { id: number; result?: unknown; error?: string };
    const slot = pending.get(res.id);
    if (!slot) return;
    if (res.error) slot.reject(new Error(res.error));
    else slot.resolve(res.result);
    return;
  }
  for (const listener of listeners) listener(message);
};

export function sendToHost(message: Record<string, unknown>): void {
  window.ReactNativeWebView?.postMessage(JSON.stringify(message));
}

export function onHostMessage(
  listener: (message: unknown) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function callHostRpc<T>(
  method: string,
  signal?: AbortSignal,
  ...args: unknown[]
): Promise<T> {
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    signal?.throwIfAborted();
    if (!window.ReactNativeWebView)
      throw new Error('Native bridge unavailable.');
    const abort = () => {
      cleanup();
      reject(new Error('Attachment read cancelled.'));
    };
    const timer =
      method === 'pickNoteImage'
        ? undefined
        : setTimeout(
            () => {
              cleanup();
              reject(new Error('Attachment read timed out.'));
            },
            method === 'ensure' ? 180000 : 30000,
          );
    function cleanup() {
      clearTimeout(timer);
      pending.delete(id);
      signal?.removeEventListener('abort', abort);
    }
    signal?.addEventListener('abort', abort, { once: true });
    pending.set(id, {
      resolve(value) {
        cleanup();
        resolve(value as T);
      },
      reject(error) {
        cleanup();
        reject(error);
      },
    });
    try {
      sendToHost({ type: 'rpc', id, method, args });
    } catch (error) {
      cleanup();
      throw error;
    }
  });
}

export async function readHostBlob(
  workspaceId: string,
  hash: string,
  signal: AbortSignal,
  kind: 'pdf' | 'png' | 'nosco' = 'png',
): Promise<Uint8Array<ArrayBuffer>> {
  const chunkSize = 256 * 1024;
  const size = await callHostRpc<number>(
    'ensure',
    signal,
    workspaceId,
    hash,
    kind,
  );
  signal.throwIfAborted();
  if (kind === 'nosco' && size > 32 * 1024 * 1024)
    throw new Error('PDF index too large.');
  const data = new Uint8Array(size);
  for (let offset = 0; offset < size; ) {
    signal.throwIfAborted();
    const length = Math.min(chunkSize, size - offset);
    const bytes = toByteArray(
      await callHostRpc<string>('chunk', signal, hash, offset, kind, length),
    );
    if (bytes.length !== length) throw new Error('Incomplete attachment read.');
    data.set(bytes, offset);
    offset += length;
  }
  return data;
}
