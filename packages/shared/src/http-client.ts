export class OpenAlexRateLimitError extends Error {
  readonly kind: 'throttled' | 'daily_budget';
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    kind: 'throttled' | 'daily_budget',
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'OpenAlexRateLimitError';
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('Aborted', 'AbortError'),
    );
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const timestamp = Date.parse(header);
  if (Number.isFinite(timestamp)) return Math.max(0, timestamp - Date.now());
  return undefined;
}

const userAgent =
  'Ziegel/0.1 (+https://github.com/luishugoooo/ziegel; mailto:support@ziegel.app)';

export async function fetchWithRetry(
  url: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  accept = 'application/json',
  signal?: AbortSignal,
  apiKey?: string,
): Promise<Response> {
  const host = new URL(url).hostname;
  const openAlex = host === 'api.openalex.org';
  const crossref = host === 'api.crossref.org';
  const headers = {
    Accept: accept,
    ...(openAlex || crossref ? { 'User-Agent': userAgent } : {}),
    ...(openAlex && apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(openAlex ? 10_000 : 8000);
    const response = await fetchImpl(url, {
      headers,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.ok) return response;
    const status = response.status;
    const retryAfter = parseRetryAfterMs(response.headers.get('Retry-After'));
    const body = openAlex ? await response.text().catch(() => '') : '';
    if (
      openAlex &&
      status === 429 &&
      ((retryAfter ?? 0) > 10_000 ||
        /\b(daily|budget|quota|limit exceeded)\b/i.test(body))
    ) {
      throw new OpenAlexRateLimitError(
        'OpenAlex daily request limit reached. Try again later.',
        'daily_budget',
        retryAfter,
      );
    }
    const retry =
      status === 429
        ? attempt < (openAlex || crossref ? 2 : 1)
        : status === 503 && attempt === 0;
    if (retry) {
      if (!openAlex) await response.body?.cancel().catch(() => undefined);
      const delay =
        retryAfter ??
        (openAlex ? 300 * (attempt + 1) : crossref ? 100 * (attempt + 1) : 250);
      await abortableSleep(
        Math.min(delay, openAlex ? 10_000 : crossref ? 1500 : 3000),
        signal,
      );
      continue;
    }
    if (openAlex && status === 429) {
      throw new OpenAlexRateLimitError(
        'OpenAlex is temporarily rate-limiting requests. Try again shortly.',
        'throttled',
        retryAfter,
      );
    }
    if (!openAlex) await response.body?.cancel().catch(() => undefined);
    throw Object.assign(
      new Error(`Metadata request failed (HTTP ${status}) for ${url}`),
      {
        status,
        url,
        body: body.slice(0, 500),
      },
    );
  }
}
