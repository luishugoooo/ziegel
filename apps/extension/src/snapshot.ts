export const snapshotAssetLimit = 5 * 1024 * 1024;
export const snapshotHtmlLimit = 25 * 1024 * 1024;

export interface SnapshotAsset {
  url: string;
  token: string;
  kind: 'resource' | 'stylesheet';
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
  const tokens = new Map(
    assets.map((asset) => [`${asset.kind} ${asset.url}`, asset.token]),
  );
  return (url: URL, kind: SnapshotAsset['kind'] = 'resource'): string => {
    const key = `${kind} ${url.href}`;
    const existing = tokens.get(key);
    if (existing) return existing;
    const token = `${prefix}${assets.length}_END`;
    assets.push({ url: url.href, kind, token });
    tokens.set(key, token);
    return token;
  };
}

function resourceUrl(
  value: string,
  baseUrl: string,
  register: ReturnType<typeof assetRegistry>,
): string {
  if (value.startsWith('#') || /^data:(?:image\/|font\/)/i.test(value))
    return value;
  const url = publicAssetUrl(value, baseUrl);
  return url ? register(url) : missingResource;
}

// Match comments and strings as units so CSS content and comments stay intact.
const cssTokens =
  /\/\*[\s\S]*?\*\/|@import\b(?:[^;"'()]|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\([^)]*\))*(?:;|$)|\burl\(\s*(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|((?:\\[\s\S]|[^)\\])*))\s*\)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/gi;

function decodeCssUrl(value: string): string {
  return value
    .trim()
    .replace(
      /\\(?:([0-9a-f]{1,6})(?:\r\n|\s)?|(\r\n|[\s\S]))/gi,
      (_, hex, escaped) => {
        if (!hex) return /[\r\n\f]/.test(escaped) ? '' : escaped;
        const point = Number.parseInt(hex, 16);
        return String.fromCodePoint(
          point > 0 && point <= 0x10ffff ? point : 0xfffd,
        );
      },
    );
}

function rewriteCss(
  css: string,
  baseUrl: string,
  register: ReturnType<typeof assetRegistry>,
): string {
  return css.replace(cssTokens, (token, doubleQuoted, singleQuoted, bare) => {
    if (/^@import/i.test(token)) return '';
    const value = doubleQuoted ?? singleQuoted ?? bare;
    if (value === undefined) return token;
    const url = resourceUrl(decodeCssUrl(value), baseUrl, register);
    return `url("${url.replace(/["\\\r\n\f]/g, (char) => `\\${char.charCodeAt(0).toString(16)} `)}")`;
  });
}

function safeStyleText(css: string): string {
  return css.replace(/<(?=\/style)/gi, '\\3c ');
}

function imageSource(image: HTMLImageElement): string | null {
  return (
    image.currentSrc ||
    image.getAttribute('src') ||
    image.parentElement
      ?.querySelector('source[srcset]')
      ?.getAttribute('srcset')
      ?.trim()
      .split(/[\s,]+/, 1)[0] ||
    null
  );
}

export function captureDocumentSnapshot(
  doc: Document,
  baseUrl: string,
): DocumentSnapshot {
  const root = doc.documentElement.cloneNode(true) as HTMLElement;
  const originalMarkup = root.outerHTML;
  const sheets = new Map(
    Array.from(doc.styleSheets, (sheet) => [sheet.ownerNode, sheet]),
  );
  const cssomRules = new Map<CSSStyleSheet, string>();
  for (const sheet of sheets.values()) {
    try {
      cssomRules.set(
        sheet,
        Array.from(sheet.cssRules, (rule) => rule.cssText).join('\n'),
      );
    } catch {
      // Cross-origin stylesheets are read by the background worker.
    }
  }
  const existingText = [originalMarkup, ...cssomRules.values()];
  let index = 0;
  while (
    existingText.some((text) => text.includes(`ZIEGEL_SNAPSHOT_${index}_`))
  )
    index++;
  const prefix = `ZIEGEL_SNAPSHOT_${index}_`;
  const assets: SnapshotAsset[] = [];
  const register = assetRegistry(assets, prefix);
  const originals = [
    doc.documentElement,
    ...doc.documentElement.querySelectorAll('*'),
  ];
  const clones = [root, ...root.querySelectorAll('*')];
  const strip = new Set([
    'script',
    'iframe',
    'frame',
    'frameset',
    'object',
    'embed',
    'applet',
    'base',
    'template',
    'select',
    'button',
    'noscript',
    'audio',
    'video',
    'track',
    'source',
    'animate',
    'set',
    'animatemotion',
    'animatetransform',
    'foreignobject',
  ]);

  for (const [i, element] of clones.entries()) {
    if (!root.contains(element)) continue;
    const original = originals[i];
    if (!original) continue;
    const tag = element.localName.toLowerCase();
    const inputType = element.getAttribute('type')?.toLowerCase();
    if (
      strip.has(tag) ||
      (tag === 'input' &&
        ['password', 'hidden', 'file', 'image'].includes(inputType ?? '')) ||
      (tag === 'meta' &&
        (element.hasAttribute('http-equiv') || element.hasAttribute('charset')))
    ) {
      element.remove();
      continue;
    }
    if (element.hasAttribute('contenteditable')) {
      element.removeAttribute('contenteditable');
      element.textContent = '';
    }
    if (tag === 'textarea') element.textContent = '';
    if (tag === 'input' || tag === 'textarea') {
      element.removeAttribute('value');
      element.removeAttribute('checked');
      element.setAttribute('disabled', '');
    }

    for (const { name, value } of Array.from(element.attributes)) {
      if (
        /^(?:on|data-)/i.test(name) ||
        /^(?:srcdoc|formaction|action|ping|nonce|srcset|imagesrcset|poster|background)$/i.test(
          name,
        ) ||
        /^(?:javascript|vbscript):$/.test(URL.parse(value)?.protocol ?? '') ||
        ((name === 'src' || name.endsWith('href')) && tag !== 'a')
      ) {
        element.removeAttribute(name);
      } else if (name === 'style') {
        element.setAttribute(name, rewriteCss(value, baseUrl, register));
      } else if (tag === 'a' && (name === 'href' || name === 'xlink:href')) {
        const url = URL.parse(value, baseUrl);
        if (value.startsWith('#')) continue;
        if (url && ['https:', 'http:', 'mailto:'].includes(url.protocol))
          element.setAttribute(name, url.href);
        else element.removeAttribute(name);
      }
    }

    if (tag === 'img') {
      const source = imageSource(original as HTMLImageElement);
      if (source)
        element.setAttribute('src', resourceUrl(source, baseUrl, register));
    } else if (tag === 'canvas') {
      const image = doc.createElement('img');
      for (const { name, value } of Array.from(element.attributes))
        image.setAttribute(name, value);
      image.alt =
        element.getAttribute('alt') ??
        element.getAttribute('aria-label') ??
        element.textContent ??
        '';
      try {
        image.src = (original as HTMLCanvasElement).toDataURL('image/png');
      } catch {
        // Cross-origin pixels can taint the canvas. Preserve its text fallback.
      }
      element.replaceWith(image);
    } else if (tag === 'style' || tag === 'link') {
      const isStylesheet = element
        .getAttribute('rel')
        ?.toLowerCase()
        .split(/\s+/)
        .includes('stylesheet');
      if (tag === 'link' && !isStylesheet) {
        element.remove();
        continue;
      }
      const sheet = sheets.get(original);
      if (sheet?.disabled || element.hasAttribute('disabled')) {
        element.remove();
        continue;
      }
      const href = original.getAttribute('href');
      const sheetUrl = href ? publicAssetUrl(href, baseUrl) : undefined;
      const css = sheet ? cssomRules.get(sheet) : undefined;
      const style = doc.createElement('style');
      const media = element.getAttribute('media');
      if (media) style.setAttribute('media', media);
      style.textContent =
        css !== undefined || tag === 'style'
          ? safeStyleText(
              rewriteCss(
                css ?? element.textContent ?? '',
                sheet?.href ?? baseUrl,
                register,
              ),
            )
          : sheetUrl
            ? register(sheetUrl, 'stylesheet')
            : '';
      element.replaceWith(style);
    }
  }

  const head =
    root.querySelector('head') ??
    root.insertBefore(doc.createElement('head'), root.firstChild);
  const charset = doc.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  const policy = doc.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content =
    "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
  head.prepend(charset, policy);
  return { html: `<!doctype html>\n${root.outerHTML}`, assets };
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

async function readAsset(response: Response): Promise<Uint8Array | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (Number(response.headers.get('content-length')) > snapshotAssetLimit)
      return;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > snapshotAssetLimit) return;
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  } finally {
    // Cancellation stops oversized responses without waiting for the server.
    void reader.cancel().catch(() => undefined);
  }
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

export async function inlineSnapshotAssets(
  snapshot: DocumentSnapshot,
  signal: AbortSignal,
  fetchAsset: typeof fetch = fetch,
): Promise<Uint8Array<ArrayBuffer>> {
  const assets = [...snapshot.assets];
  const byToken = new Map(assets.map((asset) => [asset.token, asset]));
  const prefix =
    assets[0]?.token.replace(/\d+_END$/, '') ?? 'ZIEGEL_SNAPSHOT_0_';
  const styles = new Map<
    string,
    { css: string; prefix: string; tokenToUrl: Map<string, string> }
  >();
  const resourceUrls = new Set<string>(
    assets
      .filter((asset) => asset.kind === 'resource')
      .map((asset) => asset.url),
  );
  const attempted = new Set<string>();
  let nextSheetPrefixIndex = 0;
  function allocateUniquePrefix(text: string): string {
    for (;;) {
      const candidate = `ZIEGEL_SNAPSHOT_CSS_${nextSheetPrefixIndex++}_`;
      if (!text.includes(candidate)) return candidate;
    }
  }
  async function load(
    asset: SnapshotAsset,
    allowedType: RegExp,
    consume: (bytes: Uint8Array, mime: string) => void,
  ) {
    signal.throwIfAborted();
    const url = publicAssetUrl(asset.url);
    if (!url || attempted.has(url.href)) return;
    attempted.add(url.href);
    try {
      // Reject redirects before a redirected request can reach a private host.
      const response = await fetchAsset(url.href, {
        credentials: 'omit',
        redirect: 'error',
        signal,
        referrerPolicy: 'no-referrer',
      });
      const mime =
        response.headers
          .get('content-type')
          ?.split(';')[0]
          ?.trim()
          .toLowerCase() ?? '';
      if (!response.ok || !allowedType.test(mime)) {
        await response.body?.cancel();
        return;
      }
      const bytes = await readAsset(response);
      if (bytes) consume(bytes, mime);
    } catch {
      signal.throwIfAborted();
    }
  }

  function replaceExactPrefix(
    input: string,
    targetPrefix: string,
    resolveToken: (token: string) => string,
  ): string {
    return input.replace(
      new RegExp(`${targetPrefix}\\d+_END`, 'g'),
      resolveToken,
    );
  }

  function fallback(html: string, targetPrefix = prefix): string {
    return replaceExactPrefix(html, targetPrefix, () => missingResource);
  }

  const styleTokens = new Set(
    assets
      .filter((asset) => asset.kind === 'stylesheet')
      .map((asset) => asset.token),
  );
  const styleReferences = new Map<string, number>();
  replaceExactPrefix(snapshot.html, prefix, (token) => {
    if (styleTokens.has(token))
      styleReferences.set(token, (styleReferences.get(token) ?? 0) + 1);
    return token;
  });
  let size = encoder.encode(
    fallback(
      replaceExactPrefix(snapshot.html, prefix, (token) =>
        styleTokens.has(token) ? '' : token,
      ),
    ),
  ).length;
  if (size > snapshotHtmlLimit)
    throw new Error('This webpage exceeds the 25 MiB snapshot limit.');

  await runPool(
    assets.filter((asset) => asset.kind === 'stylesheet'),
    async (asset) => {
      const count = styleReferences.get(asset.token);
      if (!count || size >= snapshotHtmlLimit) return;
      await load(asset, /^text\/css$/, (bytes) => {
        const rawCss = new TextDecoder().decode(bytes);
        const sheetPrefix = allocateUniquePrefix(rawCss);
        const sheetAssets: SnapshotAsset[] = [];
        const sheetRegister = assetRegistry(sheetAssets, sheetPrefix);
        const css = safeStyleText(rewriteCss(rawCss, asset.url, sheetRegister));
        const cost = encoder.encode(fallback(css, sheetPrefix)).length * count;
        if (size + cost > snapshotHtmlLimit) return;
        size += cost;
        const tokenToUrl = new Map<string, string>();
        for (const sub of sheetAssets) {
          tokenToUrl.set(sub.token, sub.url);
          resourceUrls.add(sub.url);
        }
        styles.set(asset.token, { css, prefix: sheetPrefix, tokenToUrl });
      });
    },
  );

  // Count how many times each resource URL will appear in the final output
  // without ever scanning fetched CSS for document-level tokens.
  const urlCounts = new Map<string, number>();
  replaceExactPrefix(snapshot.html, prefix, (token) => {
    const asset = byToken.get(token);
    if (asset?.kind === 'resource') {
      urlCounts.set(asset.url, (urlCounts.get(asset.url) ?? 0) + 1);
    }
    return token;
  });
  for (const [styleToken, sheet] of styles) {
    const styleCount = styleReferences.get(styleToken) ?? 0;
    if (!styleCount) continue;
    replaceExactPrefix(sheet.css, sheet.prefix, (subToken) => {
      const url = sheet.tokenToUrl.get(subToken);
      if (url) urlCounts.set(url, (urlCounts.get(url) ?? 0) + styleCount);
      return subToken;
    });
  }

  const dataByUrl = new Map<string, string>();
  await runPool([...resourceUrls], async (url) => {
    const count = urlCounts.get(url);
    if (!count || size >= snapshotHtmlLimit) return;
    await load(
      { url, token: '', kind: 'resource' },
      /^(?:image\/[\w.+-]+|font\/[\w.+-]+|application\/(?:font-woff2?|vnd\.ms-fontobject|x-font-(?:ttf|opentype)))$/,
      (bytes, mime) => {
        const header = `data:${mime};base64,`;
        const cost =
          (header.length +
            4 * Math.ceil(bytes.length / 3) -
            missingResource.length) *
          count;
        if (size + cost > snapshotHtmlLimit) return;
        size += cost;
        dataByUrl.set(url, header + bytesToBase64(bytes));
      },
    );
  });

  signal.throwIfAborted();
  const resolvedStyles = new Map<string, string>();
  for (const [styleToken, sheet] of styles) {
    resolvedStyles.set(
      styleToken,
      replaceExactPrefix(sheet.css, sheet.prefix, (subToken) => {
        const url = sheet.tokenToUrl.get(subToken);
        return (url && dataByUrl.get(url)) ?? missingResource;
      }),
    );
  }
  const bytes = encoder.encode(
    replaceExactPrefix(snapshot.html, prefix, (token) => {
      const asset = byToken.get(token);
      if (!asset) return missingResource;
      if (asset.kind === 'stylesheet') return resolvedStyles.get(token) ?? '';
      return dataByUrl.get(asset.url) ?? missingResource;
    }),
  );
  if (bytes.length > snapshotHtmlLimit)
    throw new Error('This webpage exceeds the 25 MiB snapshot limit.');
  return bytes;
}
