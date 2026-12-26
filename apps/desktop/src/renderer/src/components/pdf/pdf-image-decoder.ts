import ccittDecoder from 'pdfjs-dist/wasm/jbig2.wasm?url&inline';
import jpeg2000Decoder from 'pdfjs-dist/wasm/openjpeg.wasm?url&inline';

const decoders = new Map([
  ['jbig2.wasm', ccittDecoder],
  ['openjpeg.wasm', jpeg2000Decoder],
]);

const decodedCache = new Map<string, Uint8Array>();

// Inlined assets work in both the dev server and the packaged file:// renderer.
export class PdfImageDecoder {
  async fetch({ kind, filename }: { kind: string; filename: string }) {
    const asset = kind === 'wasmUrl' && decoders.get(filename);
    if (!asset) throw new Error(`Unsupported PDF.js resource: ${filename}`);
    let decoded = decodedCache.get(filename);
    if (!decoded) {
      decoded = Uint8Array.from(
        atob(asset.slice(asset.indexOf(',') + 1)),
        (byte) => byte.charCodeAt(0),
      );
      decodedCache.set(filename, decoded);
    }
    return decoded.slice();
  }
}
