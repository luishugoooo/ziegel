import { extractCleanSnapshotDocument } from './article-extract';
import { readBoundedBytes } from './read-bounded-bytes';

export const snapshotAssetLimit = 5 * 1024 * 1024;
export const snapshotHtmlLimit = 25 * 1024 * 1024;

export interface SnapshotAsset {
  url: string;
  token: string;
}

export interface DocumentSnapshot {
  html: string;
  assets: SnapshotAsset[];
}

const encoder = new TextEncoder();
const missingResource = 'data:,';

export function publicAssetUrl(
  value: string,
  baseUrl?: string,
): URL | undefined {
  const url = URL.parse(value, baseUrl);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    return;
  const host = url.hostname.replace(/\.$/, '');
  if (
    host.startsWith('[') ||
    !host.includes('.') ||
    host.endsWith('.home.arpa') ||
    /(?:^|\.)(?:localhost|local)$/.test(host) ||
    /^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168)\./.test(host) ||
    /^(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|22[4-9]|23\d|24\d|25[0-5])\./.test(
      host,
    )
  )
    return;
  url.hash = '';
  return url;
}

function assetRegistry(assets: SnapshotAsset[], prefix: string) {
  const tokens = new Map(assets.map((asset) => [asset.url, asset.token]));
  return (url: URL): string => {
    const key = url.href;
    const existing = tokens.get(key);
    if (existing) return existing;
    const token = `${prefix}${assets.length}_END`;
    assets.push({ url: url.href, token });
    tokens.set(key, token);
    return token;
  };
}

function resourceUrl(
  value: string,
  baseUrl: string,
  register: ReturnType<typeof assetRegistry>,
): string | null {
  if (
    value.startsWith('#') ||
    /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,/i.test(value)
  )
    return value;
  const url = publicAssetUrl(value, baseUrl);
  return url ? register(url) : null;
}

export function detectRasterMime(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70 &&
    bytes[8] === 0x61 &&
    bytes[9] === 0x76 &&
    bytes[10] === 0x69 &&
    (bytes[11] === 0x66 || bytes[11] === 0x73)
  ) {
    return 'image/avif';
  }
  return undefined;
}

export function captureDocumentSnapshot(
  doc: Document,
  baseUrl: string,
): DocumentSnapshot {
  const prefix = `ZIEGEL_SNAPSHOT_${crypto.randomUUID()}_`;
  const assets: SnapshotAsset[] = [];
  const register = assetRegistry(assets, prefix);

  const extracted = extractCleanSnapshotDocument(doc, baseUrl, (value) =>
    resourceUrl(value, baseUrl, register),
  );
  return { html: extracted.html, assets };
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

async function runPool<T>(
  items: T[],
  run: (item: T) => Promise<void>,
): Promise<void> {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      for (const item of queue) await run(item);
    }),
  );
}

const rasterHeader =
  /^(?:image\/(?:png|jpe?g|gif|webp|avif)|application\/octet-stream|binary\/octet-stream|)$/;

export async function inlineSnapshotAssets(
  snapshot: DocumentSnapshot,
  signal: AbortSignal,
  fetchAsset: typeof fetch = fetch,
): Promise<Uint8Array<ArrayBuffer>> {
  const tokens = new Map(snapshot.assets.map(({ token, url }) => [token, url]));
  const pattern = /ZIEGEL_SNAPSHOT_[a-f0-9-]+_\d+_END/g;
  const counts = new Map<string, number>();
  let size = encoder.encode(
    snapshot.html.replace(pattern, (token) => {
      const url = tokens.get(token);
      if (!url) return token;
      counts.set(url, (counts.get(url) ?? 0) + 1);
      return missingResource;
    }),
  ).length;
  if (size > snapshotHtmlLimit)
    throw new Error('This webpage exceeds the 25 MiB snapshot limit.');

  const images = new Map<string, string>();
  await runPool([...counts], async ([value, count]) => {
    signal.throwIfAborted();
    const url = publicAssetUrl(value);
    if (!url) return;
    try {
      const response = await fetchAsset(url.href, {
        credentials: 'omit',
        redirect: 'follow',
        signal,
        referrerPolicy: 'no-referrer',
      });
      const mimeHint =
        response.headers
          .get('content-type')
          ?.split(';')[0]
          .trim()
          .toLowerCase() ?? '';
      if (
        !response.ok ||
        !rasterHeader.test(mimeHint) ||
        (response.url && !publicAssetUrl(response.url))
      ) {
        await response.body?.cancel();
        return;
      }
      const bytes = await readBoundedBytes(response, snapshotAssetLimit);
      const mime = bytes && detectRasterMime(bytes);
      if (!mime || !bytes) return;
      const header = `data:${mime};base64,`;
      const cost =
        (header.length +
          4 * Math.ceil(bytes.length / 3) -
          missingResource.length) *
        count;
      if (size + cost > snapshotHtmlLimit) return;
      size += cost;
      images.set(value, header + bytesToBase64(bytes));
    } catch {
      signal.throwIfAborted();
    }
  });

  signal.throwIfAborted();
  return encoder.encode(
    snapshot.html.replace(pattern, (token) => {
      const url = tokens.get(token);
      return url ? (images.get(url) ?? missingResource) : token;
    }),
  );
}
