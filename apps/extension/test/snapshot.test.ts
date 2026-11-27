import { describe, expect, test } from 'bun:test';
import { parseHTML } from 'linkedom';
import { parseSrcset, pickBestSrcsetUrl } from '../src/article-extract';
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

const PNG_MAGIC = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG_MAGIC = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

function pngBytes(size = PNG_MAGIC.length): Uint8Array {
  const bytes = new Uint8Array(Math.max(size, PNG_MAGIC.length));
  bytes.set(PNG_MAGIC);
  return bytes;
}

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

describe('srcset parsing', () => {
  test('preserves commas inside CDN URLs and selects a high-resolution candidate', () => {
    const srcset =
      'https://img.example.org/f_auto,q_80,w_400/hero.jpg 400w, https://img.example.org/f_auto,q_80,w_1200/hero.jpg 1200w, https://img.example.org/f_auto,q_80,w_3200/hero.jpg 3200w';
    expect(parseSrcset(srcset)).toEqual([
      { url: 'https://img.example.org/f_auto,q_80,w_400/hero.jpg', width: 400 },
      {
        url: 'https://img.example.org/f_auto,q_80,w_1200/hero.jpg',
        width: 1200,
      },
      {
        url: 'https://img.example.org/f_auto,q_80,w_3200/hero.jpg',
        width: 3200,
      },
    ]);
    expect(pickBestSrcsetUrl(srcset)).toBe(
      'https://img.example.org/f_auto,q_80,w_1200/hero.jpg',
    );
  });
});

describe('snapshot DOM capture', () => {
  test('clones the page without mutating it, strips active content/forms, and keeps semantic blocks', () => {
    const doc = documentFrom(`<html onload="run()"><head>
      <base href="https://bad.example/"><meta http-equiv="Refresh" content="0; url=https://bad.example">
      <script>run()</script><link rel="modulepreload" href="module.js">
      <style>body { background: #000; color: #fff; }</style>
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
        'script, style, iframe, object, base, link, input, textarea, [onload], [onclick], [srcdoc], [formaction], [value]',
      ),
    ).toBeNull();
    expect(copy.body.getAttribute('class')).toBe('ziegel-article');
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

  test('extracts a clean news article without dark-mode site chrome, promos, or comment widgets', () => {
    const doc = documentFrom(`<html lang="de"><head>
      <title>EU-Gipfel wird vorzeitig beendet | DIE ZEIT</title>
      <meta property="og:site_name" content="DIE ZEIT">
      <meta property="article:published_time" content="2026-11-27T00:29:00Z">
      <style>.dark-shell { background: #111; color: #fff; }</style>
      </head><body>
        <header role="banner"><nav><a href="/menu">Menü</a><a href="/account">Konto</a></nav></header>
        <div class="dark-shell">
          <article>
            <header class="article-header">
              <h1>
                <span class="article-heading__kicker">Brüssel</span>
                <span class="article-heading__title">EU-Gipfel wird vorzeitig beendet</span>
              </h1>
              <p class="article-heading__subtitle">Die Staats- und Regierungschefs der EU haben ihren Gipfel ohne Einigung auf einen neuen Haushalt abgebrochen.</p>
              <div class="byline">Quelle: DIE ZEIT, dpa, AFP, Reuters</div>
              <div class="comment-count"><a href="#comments">153</a></div>
              <div class="promo-box">Sie können sich Artikel der ZEIT in der Google-Suche nun bevorzugt anzeigen lassen. <a href="/google">Jetzt aktivieren</a> <a href="/more">Mehr erfahren</a></div>
              <figure class="article__media">
                <picture>
                  <source srcset="https://img.example.org/f_auto,w_600/summit.jpg 600w, https://img.example.org/f_auto,w_1200/summit.jpg 1200w" type="image/jpeg">
                  <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" alt="Gipfel in Brüssel">
                </picture>
                <figcaption>Der Gipfel endete ohne Ergebnis.</figcaption>
              </figure>
            </header>
            <div class="article-body">
              <p style="color: #fff; background: #111;">Nach stundenlangen Verhandlungen über den mehrjährigen Finanzrahmen haben die Staats- und Regierungschefs der Europäischen Union ihre Beratungen in Brüssel ohne Beschluss vertagt.</p>
              <p>Mehrere Mitgliedstaaten forderten eine deutliche Kürzung der geplanten Ausgaben, während andere Länder auf zusätzlichen Mitteln für Verteidigung und Industriepolitik bestanden.</p>
              <p>Beim Folgegipfel im Dezember wird nun eine politische Grundsatzentscheidung erwartet, da der aktuelle Finanzrahmen ansonsten ohne rechtzeitige Anschlussregelung ausläuft.</p>
            </div>
          </article>
        </div>
        <footer><p>Impressum · Datenschutz</p></footer>
      </body></html>`);

    const snapshot = captureDocumentSnapshot(
      doc,
      'https://news.example.de/politik/eu-gipfel',
    );
    const copy = parseHTML(snapshot.html).document;

    expect(copy.querySelector('style')).toBeNull();
    expect(copy.querySelector('nav, footer')).toBeNull();
    expect(copy.querySelector('.ziegel-article-kicker')?.textContent).toBe(
      'DIE ZEIT · Brüssel',
    );
    expect(
      copy.querySelector('.ziegel-article-header h1')?.textContent,
    ).toContain('EU-Gipfel wird vorzeitig beendet');
    expect(copy.querySelector('.ziegel-article-dek')?.textContent).toContain(
      'Die Staats- und Regierungschefs der EU',
    );
    expect(copy.querySelector('.ziegel-article-meta')?.textContent).toContain(
      'Quelle: DIE ZEIT, dpa, AFP, Reuters',
    );
    expect(copy.body.textContent).toContain('Nach stundenlangen Verhandlungen');
    expect(copy.body.textContent).not.toContain('Menü');
    expect(copy.body.textContent).not.toContain('Google-Suche');
    expect(copy.body.textContent).not.toContain('Impressum');
    expect(copy.querySelector('[style]')).toBeNull();
    expect(snapshot.assets).toEqual([
      {
        kind: 'resource',
        token: 'ZIEGEL_SNAPSHOT_0_0_END',
        url: 'https://img.example.org/f_auto,w_1200/summit.jpg',
      },
    ]);
  });

  test('extracts a clean Wikipedia/MediaWiki article with MathML equations and zero chrome', () => {
    const doc = documentFrom(`<html lang="de"><head>
      <title>Riemannsche Vermutung – Wikipedia</title>
      <meta name="generator" content="MediaWiki 1.43">
      <meta property="og:site_name" content="Wikipedia">
      </head><body>
        <div class="vector-header-container">
          <a href="/">Hauptmenü</a>
          <img src="/static/images/wikipedia.svg" alt="Wikipedia">
          <a href="/donate">Jetzt spenden</a>
          <a href="/login">Anmelden</a>
        </div>
        <div class="vector-column-start">Inhaltsverzeichnis umschalten</div>
        <main id="content">
          <header class="mw-body-header">
            <h1 id="firstHeading">Riemannsche Vermutung</h1>
            <div class="vector-dropdown">59 weitere Sprachen</div>
          </header>
          <div class="vector-page-toolbar">Artikel Diskussion Lesen Bearbeiten Quelltext bearbeiten Versionsgeschichte Werkzeuge</div>
          <div id="mw-content-text">
            <div class="mw-parser-output">
              <div class="hatnote">Dieser Artikel behandelt die mathematische Vermutung.</div>
              <figure>
                <a href="/wiki/Datei:Riemann.jpg">
                  <img src="//upload.wikimedia.org/riemann-220px.jpg" srcset="//upload.wikimedia.org/riemann-440px.jpg 2x" alt="Bernhard Riemann">
                </a>
                <figcaption>Bernhard Riemann (1863)</figcaption>
              </figure>
              <p>Die <b>Riemannsche Vermutung</b> betrifft die Nullstellen der Zetafunktion
                <span class="mwe-math-element">
                  <span class="mwe-math-mathml-inline" style="display: none;">
                    <math xmlns="http://www.w3.org/1998/Math/MathML">
                      <semantics>
                        <mrow><mi>ζ</mi><mo>(</mo><mi>s</mi><mo>)</mo></mrow>
                        <annotation encoding="application/x-tex">\\zeta(s)</annotation>
                      </semantics>
                    </math>
                  </span>
                  <img class="mwe-math-fallback-image-inline" src="https://wikimedia.org/api/rest_v1/media/math/render/svg/abc">
                </span>.
              </p>
              <div class="mw-heading mw-heading2">
                <h2 id="Definition">Definition</h2>
                <span class="mw-editsection">[<a href="/edit">Bearbeiten</a> | <a href="/edit-src">Quelltext bearbeiten</a>]</span>
              </div>
              <p>Alle nichttrivialen Nullstellen haben den Realteil ein Halb.</p>
              <div class="navbox">Navigation zu anderen Artikeln</div>
            </div>
          </div>
        </main>
      </body></html>`);

    const snapshot = captureDocumentSnapshot(
      doc,
      'https://de.wikipedia.org/wiki/Riemannsche_Vermutung',
    );
    const copy = parseHTML(snapshot.html).document;

    expect(copy.querySelector('.ziegel-article-header h1')?.textContent).toBe(
      'Riemannsche Vermutung',
    );
    expect(copy.querySelector('h2#Definition')?.textContent).toBe('Definition');
    expect(copy.querySelector('math mi')?.textContent).toBe('ζ');
    expect(copy.querySelector('annotation')).toBeNull();
    expect(copy.querySelector('.mwe-math-fallback-image-inline')).toBeNull();
    expect(copy.body.textContent).not.toContain('Hauptmenü');
    expect(copy.body.textContent).not.toContain('Jetzt spenden');
    expect(copy.body.textContent).not.toContain(
      'Inhaltsverzeichnis umschalten',
    );
    expect(copy.body.textContent).not.toContain('Quelltext bearbeiten');
    expect(copy.body.textContent).not.toContain(
      'Navigation zu anderen Artikeln',
    );
    expect(copy.querySelector('figcaption')?.textContent).toBe(
      'Bernhard Riemann (1863)',
    );
    expect(snapshot.assets).toEqual([
      {
        kind: 'resource',
        token: 'ZIEGEL_SNAPSHOT_0_0_END',
        url: 'https://upload.wikimedia.org/riemann-440px.jpg',
      },
    ]);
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

  test('resolves lazy-loaded images and strips 1x1 tracking pixels', () => {
    const doc = documentFrom(`<html><body>
      <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" data-src="/lazy-photo.jpg" alt="Lazy">
      <img src="/pixel.gif" width="1" height="1" alt="">
    </body></html>`);
    const snapshot = captureDocumentSnapshot(doc, pageUrl);
    const copy = parseHTML(snapshot.html).document;
    const imgs = copy.querySelectorAll('img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute('alt')).toBe('Lazy');
    expect(snapshot.assets).toEqual([
      {
        kind: 'resource',
        token: 'ZIEGEL_SNAPSHOT_0_0_END',
        url: 'https://articles.example.org/lazy-photo.jpg',
      },
    ]);
  });

  test('isolates fetched stylesheet text that collides with snapshot token names and sniffs raster magic bytes', async () => {
    const snapshot: DocumentSnapshot = {
      html: '<!doctype html><html><head><style>ZIEGEL_SNAPSHOT_0_0_END</style></head><body><img src="ZIEGEL_SNAPSHOT_0_1_END" alt="Icon"></body></html>',
      assets: [
        {
          kind: 'stylesheet',
          token: 'ZIEGEL_SNAPSHOT_0_0_END',
          url: 'https://articles.example.org/styles/tricky.css',
        },
        {
          kind: 'resource',
          token: 'ZIEGEL_SNAPSHOT_0_1_END',
          url: 'https://articles.example.org/styles/icon.png',
        },
      ],
    };
    const fetchAsset = fetchWith((url) =>
      url.endsWith('.css')
        ? new Response(
            '.literal { content: "ZIEGEL_SNAPSHOT_0_1_END"; background: url(icon.png); }',
            { headers: { 'Content-Type': 'text/css' } },
          )
        : new Response(JPEG_MAGIC, {
            // Even with generic octet-stream, valid JPEG magic bytes are detected.
            headers: { 'Content-Type': 'application/octet-stream' },
          }),
    );
    const html = new TextDecoder().decode(
      await inlineSnapshotAssets(snapshot, signal, fetchAsset),
    );
    expect(html).toContain('content: "ZIEGEL_SNAPSHOT_0_1_END"');
    expect(html).toContain('background: url("data:image/jpeg;base64,');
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

  test('rejects redirects to private hosts and fake image bytes', async () => {
    const snapshot = captureDocumentSnapshot(
      documentFrom(
        '<html><body><img src="/redirect.png" alt="Redirected"><img src="/fake.png" alt="Fake"></body></html>',
      ),
      pageUrl,
    );
    const fetchAsset = fetchWith((url) => {
      if (url.endsWith('redirect.png')) {
        const res = new Response(pngBytes(), {
          headers: { 'Content-Type': 'image/png' },
        });
        Object.defineProperty(res, 'url', {
          value: 'http://127.0.0.1:24816/secret.png',
        });
        return res;
      }
      return new Response('<html>not a png</html>', {
        headers: { 'Content-Type': 'image/png' },
      });
    });
    const html = new TextDecoder().decode(
      await inlineSnapshotAssets(snapshot, signal, fetchAsset),
    );
    const images = [...parseHTML(html).document.querySelectorAll('img')];
    expect(images.map((img) => img.getAttribute('src'))).toEqual([
      'data:,',
      'data:,',
    ]);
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
        ? new Response(pngBytes(), {
            headers: {
              'Content-Type': 'image/png',
              'Content-Length': String(snapshotAssetLimit + 1),
            },
          })
        : new Response(pngBytes(snapshotAssetLimit + 1), {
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
      documentFrom(`<html><body>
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
      return new Response(pngBytes(snapshotAssetLimit), {
        headers: { 'Content-Type': 'image/png' },
      });
    });
    const result = await inlineSnapshotAssets(snapshot, signal, fetchAsset);
    const html = new TextDecoder().decode(result);
    expect(maxActive).toBe(4);
    expect(result.length).toBeLessThanOrEqual(snapshotHtmlLimit);
    expect(html.match(/data:image\/png;base64,/g)).toHaveLength(3);
    expect(html.match(/alt="Image /g)).toHaveLength(4);

    const oversized: DocumentSnapshot = {
      html: 'é'.repeat(snapshotHtmlLimit / 2 + 1),
      assets: [],
    };
    await expect(
      inlineSnapshotAssets(oversized, signal, fetchAsset),
    ).rejects.toThrow('25 MiB');
  });
});
