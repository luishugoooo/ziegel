import { toByteArray } from 'base64-js';
import { PDFDataRangeTransport } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { callHostRpc } from './webview-rpc';

const chunkSize = 256 * 1024;

// Native storage verifies and caches the file. Only requested ranges cross
// the WebView bridge. Each buffer is handed off to the PDF worker once.
export async function pdfSource(
  workspace: string,
  hash: string,
  signal: AbortSignal,
  fail: (reason: unknown) => void,
) {
  const size = await callHostRpc<number>(
    'ensure',
    signal,
    workspace,
    hash,
    'pdf',
  );
  signal.throwIfAborted();
  let stopped = false;
  async function read(begin: number, end: number) {
    const data = new Uint8Array(end - begin);
    for (let offset = begin; offset < end; ) {
      signal.throwIfAborted();
      if (stopped) throw new Error('Reader closed');
      const length = Math.min(chunkSize, end - offset);
      const bytes = toByteArray(
        await callHostRpc<string>('chunk', signal, hash, offset, 'pdf', length),
      );
      if (bytes.length !== length) throw new Error('Incomplete PDF range.');
      data.set(bytes, offset - begin);
      offset += length;
    }
    return data;
  }
  const first = await read(0, Math.min(size, chunkSize));
  signal.throwIfAborted();
  if (first.length === size) return { data: first };
  class NativeRange extends PDFDataRangeTransport {
    override requestDataRange(begin: number, end: number) {
      void read(begin, end)
        .then((data) => {
          if (!stopped && !signal.aborted) this.onDataRange(begin, data);
        })
        .catch((error) => {
          if (stopped || signal.aborted) return;
          stopped = true;
          fail(error);
        });
    }
    override abort() {
      stopped = true;
    }
  }
  return {
    range: new NativeRange(size, first, true),
    rangeChunkSize: chunkSize,
    disableAutoFetch: true,
    disableStream: true,
  };
}
