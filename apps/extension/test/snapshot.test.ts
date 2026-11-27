import { describe, expect, test } from 'bun:test';
import { parseHTML } from 'linkedom';
import {
  captureDocumentSnapshot,
  type DocumentSnapshot,
  inlineSnapshotAssets,
  publicAssetUrl,
  snapshotAssetLimit,
  snapshotHtmlLimit,
} from '../src/snapshot';

const pageUrl = 'https://articles.example.org/paper/index.html';
const signal = new AbortController().signal;

function documentFrom(html: string): Document {
  const { document } = parseHTML(html);
  Object.defineProperty(document, 'styleSheets', {
    value: [],
    configurable: true,
  });
  return document;
}

function fetchWith(
  handler: (url: string, options?: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  return ((url: string, options?: RequestInit) =>
    Promise.resolve(handler(url, options))) as typeof fetch;
}

describe('snapshot DOM capture', () => {
  test('clones the page, sanitizes active content and removes form values', () => {
    const doc = documentFrom(`<html onload="run()"><head>
      <base href="https://bad.example/"><meta http-equiv="Refresh" content="0; url=https://bad.example">
      <script>run()</script><link rel="modulepreload" href="module.js">
      </head><body>
        <h1>Research</h1><p onclick="run()">Results</p><pre><code>n=2</code></pre>
        <ul><li>Summary</li></ul><table><caption>Data</caption><tr><td>2</td></tr></table>
        <figure><picture><source srcset="./figure.png 1x"><img alt="A figure"></picture>
        <figcaption>Sample</figcaption></figure><img src="figure.png" alt="Same image">
        <iframe srcdoc="<script>run()</script>"></iframe><object data="movie"></object>
        <input type="password" value="secret"><input type="hidden" value="secret">
        <input type="text" value="draft" formaction="./submit"><textarea value="draft">draft</textarea>
        <a href="java&#9;script:run()">unsafe</a><a href="../other">related</a>
      </body></html>`);
    const original = doc.documentElement.outerHTML;
    const snapshot = captureDocumentSnapshot(doc, pageUrl);
    const copy = parseHTML(snapshot.html).document;
    expect(doc.documentElement.outerHTML).toBe(original);
    expect(
      copy.querySelector(
        'script, iframe, object, base, link, [onload], [onclick], [srcdoc], [formaction], input[type=password], input[type=hidden], [value]',
      ),
    ).toBeNull();
    expect(copy.querySelector('textarea')?.textContent).toBe('');
    expect(copy.querySelector('h1 + p')?.textContent).toBe('Results');
    expect(copy.querySelector('pre > code')?.textContent).toBe('n=2');
    expect(copy.querySelector('ul > li')?.textContent).toBe('Summary');
    expect(copy.querySelector('table caption')?.textContent).toBe('Data');
    expect(copy.querySelector('table td')?.textContent).toBe('2');
    expect(copy.querySelector('figcaption')?.textContent).toBe('Sample');
    expect(copy.querySelector('img')?.getAttribute('alt')).toBe('A figure');
    expect(copy.querySelector('a')?.hasAttribute('href')).toBe(false);
    expect(copy.querySelector('a + a')?.getAttribute('href')).toBe(
      'https://articles.example.org/other',
    );
    expect(snapshot.assets).toEqual([
      {
        kind: 'resource',
        token: 'ZIEGEL_SNAPSHOT_0_0_END',
        url: 'https://articles.example.org/paper/figure.png',
      },
    ]);
    expect(captureDocumentSnapshot(doc, pageUrl)).toEqual(snapshot);
  });

  test('captures readable canvases and preserves fallback text on tainted canvases', () => {
    const doc = documentFrom(
      '<html><body><canvas aria-label="Plot"></canvas><canvas>Chart</canvas></body></html>',
    );
    const [readable, tainted] = doc.querySelectorAll('canvas');
    if (!readable || !tainted) throw new Error('Missing canvas fixtures');
    readable.toDataURL = () => 'data:image/png;base64,AAAA';
    tainted.toDataURL = () => {
      throw new DOMException('Tainted', 'SecurityError');
    };
    const copy = parseHTML(captureDocumentSnapshot(doc, pageUrl).html).document;
    const images = copy.querySelectorAll('img');
    expect(images[0]?.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    expect(images[0]?.getAttribute('alt')).toBe('Plot');
    expect(images[1]?.hasAttribute('src')).toBe(false);
    expect(images[1]?.getAttribute('alt')).toBe('Chart');
  });

  test('preserves stylesheet order, resolves CSS URLs and substitutes repeated asset tokens', async () => {
    const doc = documentFrom(`<html><head>
      <link rel="stylesheet" href="../styles/first.css">
      <style>.inline { background: url(../styles/icon.png) }</style>
      <link rel="stylesheet" href="../styles/third.css" media="screen">
      </head><body><img src="../styles/icon.png" alt="Icon"></body></html>`);
    const [first, , third] = doc.querySelectorAll('link, style');
    Object.defineProperty(doc, 'styleSheets', {
      value: [
        {
          ownerNode: first,
          href: 'https://articles.example.org/styles/first.css',
          cssRules: [
            { cssText: '.first { background: url("icon.png") }' },
            { cssText: '@import "ignored.css";' },
          ],
        },
        {
          ownerNode: third,
          get cssRules() {
            throw new DOMException('Blocked', 'SecurityError');
          },
        },
      ],
    });
    const calls: string[] = [];
    const fetchAsset = fetchWith((url, options) => {
      calls.push(url);
      expect(options?.credentials).toBe('omit');
      expect(options?.redirect).toBe('error');
      if (url.endsWith('.css')) {
        return new Response(
          '.third { background: url(icon.png), url(new.png); content: "url(ignored.png)" }',
          { headers: { 'Content-Type': 'text/css' } },
        );
      }
      return new Response(url.endsWith('/new.png') ? 'NEW' : 'PNG', {
        headers: { 'Content-Type': 'image/png' },
      });
    });
    const snapshot = captureDocumentSnapshot(doc, pageUrl);
    expect(snapshot.assets).toHaveLength(2);
    const html = new TextDecoder().decode(
      await inlineSnapshotAssets(snapshot, signal, fetchAsset),
    );
    expect(calls).toEqual([
      'https://articles.example.org/styles/third.css',
      'https://articles.example.org/styles/icon.png',
      'https://articles.example.org/styles/new.png',
    ]);
    expect(html.match(/data:image\/png;base64,UE5H/g)).toHaveLength(4);
    expect(html).toContain('url("data:image/png;base64,TkVX")');
    expect(html).not.toContain('ZIEGEL_SNAPSHOT_');
    expect(html).not.toContain('@import');
    expect(html.indexOf('.first')).toBeLessThan(html.indexOf('.inline'));
    expect(html.indexOf('.inline')).toBeLessThan(html.indexOf('.third'));
    expect(html).toContain('<style media="screen">.third');
    expect(html).toContain('content: "url(ignored.png)"');
  });

  test('isolates fetched stylesheet text that collides with snapshot token names', async () => {
    const doc = documentFrom(`<html><head>
      <link rel="stylesheet" href="../styles/tricky.css">
      </head><body><img src="../styles/icon.png" alt="Icon"></body></html>`);
    const link = doc.querySelector('link');
    Object.defineProperty(doc, 'styleSheets', {
      value: [
        {
          ownerNode: link,
          get cssRules() {
            throw new DOMException('Blocked', 'SecurityError');
          },
        },
      ],
    });
    const snapshot = captureDocumentSnapshot(doc, pageUrl);
    const tokenInDoc = snapshot.assets.find(
      (a) => a.kind === 'resource',
    )?.token;
    expect(tokenInDoc).toBeDefined();
    const fetchAsset = fetchWith((url) =>
      url.endsWith('.css')
        ? new Response(
            `.literal { content: "${tokenInDoc}"; background: url(icon.png); }`,
            { headers: { 'Content-Type': 'text/css' } },
          )
        : new Response('PNG', { headers: { 'Content-Type': 'image/png' } }),
    );
    const html = new TextDecoder().decode(
      await inlineSnapshotAssets(snapshot, signal, fetchAsset),
    );
    expect(html).toContain(`content: "${tokenInDoc}"`);
    expect(html).toContain('background: url("data:image/png;base64,UE5H")');
  });
});

describe('snapshot asset limits', () => {
  test('rejects private and local URLs, even when IPv4 uses alternate notation', () => {
    for (const host of [
      'localhost',
      'localhost.',
      'site.local',
      '127.0.0.1',
      '127.1',
      '0x7f000001',
      '10.2.0.1',
      '192.168.1.2',
      '172.16.0.1',
      '172.31.2.1',
      '169.254.169.254',
      '0.0.0.0',
      '[::1]',
      '[::ffff:7f00:1]',
      '[fe80::1]',
    ])
      expect(publicAssetUrl(`https://${host}/img`)).toBeUndefined();
    expect(publicAssetUrl('file:///image.png')).toBeUndefined();
    expect(
      publicAssetUrl('https://user:pass@example.org/image.png'),
    ).toBeUndefined();
    expect(publicAssetUrl('https://172.32.0.1/img#part')?.href).toBe(
      'https://172.32.0.1/img',
    );
    expect(publicAssetUrl('../pic.png', pageUrl)?.href).toBe(
      'https://articles.example.org/pic.png',
    );
  });

  test('rejects oversized asset headers and streamed bodies, keeping alt text', async () => {
    const snapshot = captureDocumentSnapshot(
      documentFrom(
        '<html><body><img src="/header.png" alt="Header"><img src="/stream.png" alt="Stream"></body></html>',
      ),
      pageUrl,
    );
    const fetchAsset = fetchWith((url) =>
      url.endsWith('header.png')
        ? new Response('small', {
            headers: {
              'Content-Type': 'image/png',
              'Content-Length': String(snapshotAssetLimit + 1),
            },
          })
        : new Response(new Uint8Array(snapshotAssetLimit + 1), {
            headers: { 'Content-Type': 'image/png' },
          }),
    );
    const html = new TextDecoder().decode(
      await inlineSnapshotAssets(snapshot, signal, fetchAsset),
    );
    const images = [...parseHTML(html).document.querySelectorAll('img')];
    expect(images.map((img) => img.getAttribute('alt'))).toEqual([
      'Header',
      'Stream',
    ]);
    expect(images.map((img) => img.getAttribute('src'))).toEqual([
      'data:,',
      'data:,',
    ]);
  });

  test('charges the final UTF-8 size including base64 expansion for every reference', async () => {
    const snapshot = captureDocumentSnapshot(
      documentFrom(`<html><head><style>p { color: red }</style></head><body>
      ${Array.from({ length: 4 }, (_, index) => `<img src="/${index}.png" alt="Image ${index}">`).join('')}
      </body></html>`),
      pageUrl,
    );
    let active = 0;
    let maxActive = 0;
    const fetchAsset = fetchWith(async () => {
      maxActive = Math.max(maxActive, ++active);
      await Promise.resolve();
      active--;
      return new Response(new Uint8Array(snapshotAssetLimit), {
        headers: { 'Content-Type': 'image/png' },
      });
    });
    const result = await inlineSnapshotAssets(snapshot, signal, fetchAsset);
    const html = new TextDecoder().decode(result);
    expect(maxActive).toBe(4);
    expect(result.length).toBeLessThanOrEqual(snapshotHtmlLimit);
    expect(html.match(/data:image\/png;base64,/g)).toHaveLength(3);
    expect(html.match(/alt="Image /g)).toHaveLength(4);
    expect(html).toContain('p { color: red }');

    const oversized: DocumentSnapshot = {
      html: 'é'.repeat(snapshotHtmlLimit / 2 + 1),
      assets: [],
    };
    await expect(
      inlineSnapshotAssets(oversized, signal, fetchAsset),
    ).rejects.toThrow('25 MiB');
  });
});
