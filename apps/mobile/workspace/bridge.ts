import { toByteArray } from 'base64-js';
import type { BlobKind, Device, RequestMessage } from '../src/api';

declare global {
  interface Window {
    ReactNativeWebView: { postMessage(message: string): void };
    ziegelReply(reply: { id: number; error?: string; value?: unknown }): void;
  }
}
let next = 0;
const waiting = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>();
window.ziegelReply = ({ id, error, value }) => {
  const callback = waiting.get(id);
  waiting.delete(id);
  if (error) callback?.reject(new Error(error));
  else callback?.resolve(value);
};
export const device = new Proxy({} as Device, {
  get:
    (_, method: keyof Device) =>
    (...args: unknown[]) =>
      new Promise((resolve, reject) => {
        const id = ++next;
        waiting.set(id, { resolve, reject });
        window.ReactNativeWebView.postMessage(
          JSON.stringify({ id, method, args } satisfies RequestMessage),
        );
      }),
});
export async function readBlob(
  workspace: string,
  hash: string,
  signal: AbortSignal,
  kind: BlobKind,
) {
  const size = await device.ensure(workspace, hash, kind);
  signal.throwIfAborted();
  const data = new Uint8Array(size);
  for (let offset = 0; offset < size; ) {
    signal.throwIfAborted();
    const chunk = toByteArray(await device.chunk(hash, offset, kind));
    if (!chunk.length) throw new Error('Incomplete file.');
    data.set(chunk, offset);
    offset += chunk.length;
  }
  return data;
}
