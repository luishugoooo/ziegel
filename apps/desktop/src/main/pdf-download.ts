import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type DnsLookup = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: DnsLookup = (hostname) => lookup(hostname, { all: true });

function parseIpv4(address: string): number[] | undefined {
  const parts = address.split('.');
  if (parts.length !== 4) return undefined;
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return undefined;
  return nums;
}

export function isPrivateIpAddress(raw: string): boolean {
  const address = raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  const version = isIP(address);
  if (version === 4) {
    const octets = parseIpv4(address);
    if (!octets) return true;
    const [a, b] = octets;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && octets[2] === 0) ||
      (a === 192 &&
        (b === 168 ||
          (b === 88 && octets[2] === 99) ||
          (b === 0 && octets[2] === 2))) ||
      (a === 198 && b === 51 && octets[2] === 100) ||
      (a === 203 && b === 0 && octets[2] === 113) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (version === 6) {
    // Only native global unicast addresses. Exclude transition mechanisms
    // whose embedded destination can route outside the global address space.
    const [first, second] = address
      .split(':')
      .map((part) => Number.parseInt(part || '0', 16));
    return (
      (first & 0xe000) !== 0x2000 ||
      first === 0x2002 ||
      (first === 0x2001 && (second < 0x200 || second === 0xdb8))
    );
  }
  return true;
}

export async function assertSafeRemoteUrl(
  input: string | URL,
  options: {
    allowPrivateHosts?: boolean;
    lookupImpl?: DnsLookup;
    skipDnsLookup?: boolean;
  } = {},
): Promise<URL> {
  const url = input instanceof URL ? input : new URL(input);
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new Error('A PDF URL must use HTTP or HTTPS.');
  if (url.username || url.password)
    throw new Error('PDF URLs with embedded credentials are not allowed.');
  if (options.allowPrivateHosts) return url;

  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new Error('Private or local PDF download hosts are not allowed.');
  }
  if (isIP(hostname)) {
    if (isPrivateIpAddress(hostname))
      throw new Error(
        'Private or local PDF download addresses are not allowed.',
      );
    return url;
  }
  if (options.skipDnsLookup) return url;
  const records = await (options.lookupImpl ?? defaultLookup)(hostname).catch(
    () => [],
  );
  if (!records.length || records.some((r) => isPrivateIpAddress(r.address))) {
    throw new Error('PDF download host resolved to a non-public address.');
  }
  return url;
}

export async function fetchSafeRemotePdf(
  initialUrl: string,
  options: {
    fetchImpl?: typeof fetch;
    pageUrl?: string;
    allowPrivateHosts?: boolean;
    lookupImpl?: DnsLookup;
    signal?: AbortSignal;
    maxRedirects?: number;
  } = {},
): Promise<{ response: Response; finalUrl: string }> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const skipDnsLookup =
    options.fetchImpl !== undefined && options.lookupImpl === undefined;
  const urlCheckOptions = {
    allowPrivateHosts: options.allowPrivateHosts,
    lookupImpl: options.lookupImpl,
    skipDnsLookup,
  };
  const maxRedirects = options.maxRedirects ?? 5;
  const timeout = AbortSignal.timeout(30_000);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;

  let current = await assertSafeRemoteUrl(initialUrl, urlCheckOptions);
  const visited = new Set<string>();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    visited.add(current.href);
    const headers: Record<string, string> = {
      Accept: 'application/pdf,*/*;q=0.8',
    };
    const page =
      hop === 0 && options.pageUrl ? URL.parse(options.pageUrl) : null;
    if (
      page &&
      ['https:', 'http:'].includes(page.protocol) &&
      !page.username &&
      !page.password &&
      !(page.protocol === 'https:' && current.protocol === 'http:')
    ) {
      page.hash = '';
      headers.Referer =
        page.origin === current.origin ? page.href : `${page.origin}/`;
    }
    const response = await fetchImpl(current, {
      headers,
      credentials: 'omit',
      redirect: 'manual',
      signal,
    });
    if (
      response.status >= 300 &&
      response.status < 400 &&
      response.headers.get('location')
    ) {
      const location = response.headers.get('location') ?? '';
      await response.body?.cancel().catch(() => undefined);
      const next = await assertSafeRemoteUrl(
        new URL(location, current),
        urlCheckOptions,
      );
      if (visited.has(next.href))
        throw new Error('PDF download encountered a redirect loop.');
      current = next;
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`PDF download failed (${response.status}).`);
    }
    return { response, finalUrl: current.href };
  }
  throw new Error('PDF download exceeded the maximum number of redirects.');
}
