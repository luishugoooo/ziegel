import { hasPdfMagic } from '@ziegel/shared/identifiers';
import { readBoundedBytes } from './read-bounded-bytes';
import { httpUrl, plainText } from './sites';

const maxPdfBytes = 100 * 1024 * 1024;
const timeout = 25_000;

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
        const bytes = await readBoundedBytes(response, maxBytes);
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
