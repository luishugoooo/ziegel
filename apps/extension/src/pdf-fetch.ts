import { httpUrl, plainText } from './sites';

const maxPdfBytes = 100 * 1024 * 1024;
const timeout = 25_000;

export function hasPdfMagic(bytes: Uint8Array): boolean {
  const signature = [0x25, 0x50, 0x44, 0x46, 0x2d];
  for (
    let offset = 0;
    offset <= Math.min(bytes.length, 1024) - signature.length;
    offset++
  ) {
    if (signature.every((byte, index) => bytes[offset + index] === byte))
      return true;
  }
  return false;
}

export function extractEmbeddedPdfUrl(
  html: string,
  baseUrl: string,
): string | undefined {
  const pdfPath =
    /\.pdf(?:$|[?#])|\/stampPDF\/getPDF\.jsp|\/doi\/pdf(?:direct)?\/|\/pdfft(?:$|[?#])|\/pdf(?:$|[?#/])/i;
  const resolve = (value?: string) =>
    httpUrl(
      plainText(value)?.replaceAll('\\/', '/').replaceAll('\\u0026', '&'),
      baseUrl,
    )?.href;
  for (const [, name, raw] of html.matchAll(
    /<(iframe|frame|embed|object|meta|a)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi,
  )) {
    const attributes = Object.fromEntries(
      Array.from(
        raw.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g),
        ([, name, double, single, bare]) => [
          name.toLowerCase(),
          double ?? single ?? bare,
        ],
      ),
    );
    const candidate = attributes.src ?? attributes.data ?? attributes.href;
    if (
      name.toLowerCase() === 'meta' &&
      attributes['http-equiv']?.toLowerCase() === 'refresh'
    ) {
      const target = resolve(
        attributes.content
          ?.match(/;\s*url\s*=\s*(.+)$/i)?.[1]
          .trim()
          .replace(/^['"]|['"]$/g, ''),
      );
      if (target) return target;
    }
    if (
      (name.toLowerCase() !== 'a' &&
        candidate &&
        (pdfPath.test(candidate) || attributes.type === 'application/pdf')) ||
      (name.toLowerCase() === 'a' &&
        candidate &&
        httpUrl(plainText(candidate), baseUrl)?.hostname.toLowerCase() ===
          'pdf.sciencedirectassets.com')
    ) {
      const target = resolve(candidate);
      if (target) return target;
    }
  }
  for (const [, value] of html.matchAll(
    /(?:data-pdf-url\s*=|["']?\bpdfUrl["']?\s*[:=]|window\.location(?:\.href)?\s*=|window\.location\.(?:replace|assign)\()\s*["']([^"']+)["']/gi,
  )) {
    const target = resolve(value);
    if (target) return target;
  }
}

async function readBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (!response.body) return;
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body.cancel();
    return;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

type PdfFetchResult =
  | { ok: true; bytes: Uint8Array<ArrayBuffer>; finalUrl: string }
  | { ok: false };

export async function fetchPdfBytes(
  candidates: string[],
  options: {
    fetchImpl?: typeof fetch;
    maxDepth?: number;
    maxBytes?: number;
    origin?: string;
  } = {},
): Promise<PdfFetchResult> {
  const {
    fetchImpl = fetch,
    maxDepth = 2,
    maxBytes = maxPdfBytes,
    origin,
  } = options;
  const visited = new Set<string>();
  const signal = AbortSignal.timeout(timeout);
  for (const candidate of candidates) {
    let url = httpUrl(candidate);
    for (let depth = 0; url && depth <= maxDepth && !signal.aborted; depth++) {
      url.hash = '';
      if (visited.has(url.href) || (origin && url.origin !== origin)) break;
      visited.add(url.href);
      try {
        const response = await fetchImpl(url.href, {
          credentials: 'include',
          redirect: 'follow',
          headers: { Accept: 'application/pdf,*/*;q=0.8' },
          signal,
        });
        if (!response.ok) {
          await response.body?.cancel();
          break;
        }
        const finalUrl = response.url || url.href;
        if (origin && httpUrl(finalUrl)?.origin !== origin) {
          await response.body?.cancel();
          break;
        }
        const bytes = await readBytes(response, maxBytes);
        if (!bytes) break;
        if (hasPdfMagic(bytes)) return { ok: true, bytes, finalUrl };
        if (
          !/^(text\/html|application\/xhtml\+xml)\b/i.test(
            response.headers.get('content-type') ?? '',
          )
        )
          break;
        url = httpUrl(
          extractEmbeddedPdfUrl(new TextDecoder().decode(bytes), finalUrl),
        );
      } catch {
        break;
      }
    }
  }
  return { ok: false };
}
