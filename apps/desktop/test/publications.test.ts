import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import {
  cssResourceReferences,
  sanitizeInlineStyle,
  sanitizeStylesheet,
} from '../src/main/publications/css-sanitizer.js';
import {
  extractEpubMetadata,
  PublicationService,
  sanitizeSnapshotHtml,
  validateAndSanitizeSnapshotBytes,
} from '../src/main/publications/index.js';

type ZipEntry = [string, string | Buffer];

function makeZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of entries) {
    const path = Buffer.from(name);
    const contents = Buffer.from(value);
    // The EPUB mimetype marker is the first entry and is stored uncompressed.
    const method = name === 'mimetype' ? 0 : 8;
    const compressed = method === 0 ? contents : deflateRawSync(contents);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(contents), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(path.length, 26);
    locals.push(local, path, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    directory.push(central, path);
    offset += local.length + path.length + compressed.length;
  }
  const catalog = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(catalog.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, catalog, end]);
}

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKioAAAAASUVORK5CYII=';
const directories: string[] = [];

async function writeFixture(name: string, bytes: string | Uint8Array) {
  const dir = await mkdtemp(join(tmpdir(), 'ziegel-publications-'));
  directories.push(dir);
  const path = join(dir, name);
  await writeFile(path, bytes);
  return path;
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function epub(version: 2 | 3): ZipEntry[] {
  const navigation =
    version === 3
      ? '<item id="nav" href="toc.xhtml" media-type="application/xhtml+xml" properties="nav" />'
      : '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml" />';
  const spine = version === 2 ? '<spine toc="ncx">' : '<spine>';
  const opf = `
    <package xmlns="http://www.idpf.org/2007/opf" xmlns:opf="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="${version}.0" unique-identifier="isbn">
      <metadata>
        <dc:title>Reader &amp; Book</dc:title>
        <dc:creator id="first">Stone, Ada</dc:creator>
        <dc:creator>Ben Fields</dc:creator>
        ${version === 3 ? '<dc:creator id="editor">Dana Moss</dc:creator><meta refines="#editor" property="role">edt</meta>' : '<dc:creator opf:role="edt">Dana Moss</dc:creator>'}
        <dc:publisher>Library Press</dc:publisher>
        <dc:date>2021-08-12</dc:date>
        <dc:description>&lt;p&gt;One &lt;em&gt;useful&lt;/em&gt; book.&lt;/p&gt;</dc:description>
        <dc:identifier id="isbn">urn:isbn:0-306-40615-2</dc:identifier>
        <dc:identifier>https://doi.org/10.1000/example</dc:identifier>
      </metadata>
      <manifest>
        ${navigation}
        <item id="one" href="text/one.xhtml" media-type="application/xhtml+xml" />
        <item id="two" href="text/two.xhtml" media-type="application/xhtml+xml" />
        <item id="css" href="styles/book.css" media-type="text/css" />
        <item id="picture" href="media/a%20pixel.png" media-type="image/png" />
      </manifest>
      ${spine}<itemref idref="one"/><itemref idref="two"/></spine>
    </package>`;
  const nav = `
    <html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>
      <nav epub:type="landmarks"><ol><li><a href="text/two.xhtml">Landmark</a></li></ol></nav>
      <nav epub:type="toc"><ol><li><a href="text/one.xhtml#start">Opening</a>
        <ol><li><a href="text/two.xhtml#end">Conclusion</a></li></ol>
      </li></ol></nav>
    </body></html>`;
  const ncx = `
    <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap>
      <navPoint id="a" playOrder="1"><navLabel><text>Opening</text></navLabel><content src="text/one.xhtml#start"/>
        <navPoint id="b" playOrder="2"><navLabel><text>Conclusion</text></navLabel><content src="text/two.xhtml#end"/></navPoint>
      </navPoint>
    </navMap></ncx>`;
  return [
    ['mimetype', 'application/epub+zip'],
    [
      'META-INF/container.xml',
      '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ],
    ['OPS/book.opf', opf],
    [
      version === 3 ? 'OPS/toc.xhtml' : 'OPS/toc.ncx',
      version === 3 ? nav : ncx,
    ],
    [
      'OPS/text/one.xhtml',
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="../styles/book.css"/></head><body><h1 id="start">Opening</h1><p style="background-image: url(../media/a%20pixel.png)">A Needle here.</p><img src="../media/a%20pixel.png" alt="One pixel"/><img src="https://example.test/remote.png"/><svg><image xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="../media/a%20pixel.png"/></svg><a href="two.xhtml#end">Next</a><script>removed</script></body></html>',
    ],
    [
      'OPS/text/two.xhtml',
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><h2 id="end">Conclusion</h2><p>Another needle.</p><a href="#end">Top</a></body></html>',
    ],
    [
      'OPS/styles/book.css',
      '.page { background-image: url("../media/a%20pixel.png"); color: red; } @import "https://example.test/remote.css"; p { background: url(https://example.test/a.png); line-height: 1.4; }',
    ],
    ['OPS/media/a pixel.png', Buffer.from(png, 'base64')],
  ];
}

describe('EPUB', () => {
  for (const version of [2, 3] as const) {
    test(`EPUB ${version} metadata and navigation`, async () => {
      const path = await writeFixture('book.epub', makeZip(epub(version)));
      expect(await extractEpubMetadata(path)).toEqual({
        type: 'book',
        title: 'Reader & Book',
        authors: [
          { kind: 'person', first: 'Ada', last: 'Stone' },
          { kind: 'person', first: 'Ben', last: 'Fields' },
        ],
        publisher: 'Library Press',
        year: '2021',
        abstract: 'One useful book.',
        isbn: '9780306406157',
        doi: '10.1000/example',
      });
      const manifest = await new PublicationService().getManifest(
        path,
        'epub',
        'book',
      );
      expect(manifest.sections).toEqual([
        { index: 0, href: 'OPS/text/one.xhtml', title: 'Opening' },
        { index: 1, href: 'OPS/text/two.xhtml', title: 'Conclusion' },
      ]);
      expect(manifest.toc[0]).toMatchObject({
        label: 'Opening',
        sectionIndex: 0,
        fragment: 'start',
        level: 1,
        children: [
          { label: 'Conclusion', sectionIndex: 1, fragment: 'end', level: 2 },
        ],
      });
    });
  }

  test('renders only local resources and searches every chapter', async () => {
    const path = await writeFixture('book.epub', makeZip(epub(3)));
    const service = new PublicationService();
    const first = await service.readSection(path, 'epub', 'book', 0);
    expect(first?.html).toContain(
      '<img alt="One pixel" src="data:image/png;base64,',
    );
    expect(first?.html).toContain('<image href="data:image/png;base64,');
    expect(first?.html).toMatch(
      /background-image:\s*url\(["']?data:image\/png;base64,/,
    );
    expect(first?.html).toMatch(
      /<p style="background-image:url\(["']?data:image\/png;base64,/,
    );
    expect(first?.html).toMatch(/line-height:\s*1\.4/);
    expect(first?.html).toContain(
      'data-ziegel-epub-section="1" data-ziegel-fragment="end"',
    );
    expect(first?.html).not.toMatch(/example\.test|@import|<script/);
    expect(await service.readSection(path, 'epub', 'book', 2)).toBeNull();
    const hits = await service.searchDocument(path, 'epub', 'book', 'NEEDLE');
    expect(
      hits.map(({ sectionIndex, sectionTitle }) => [
        sectionIndex,
        sectionTitle,
      ]),
    ).toEqual([
      [0, 'Opening'],
      [1, 'Conclusion'],
    ]);
    for (const hit of hits) {
      const section = await service.readSection(
        path,
        'epub',
        'book',
        hit.sectionIndex,
      );
      expect(
        section?.canonicalText.slice(hit.start, hit.end).toLowerCase(),
      ).toBe('needle');
    }
  });

  test('rejects malformed, unsafe, duplicate, and DRM-protected archives', async () => {
    const malformed = await writeFixture('malformed.epub', 'this is not a zip');
    await expect(extractEpubMetadata(malformed)).rejects.toThrow();
    const invalidXml = epub(3).map(
      ([name, data]): ZipEntry => [
        name,
        name === 'OPS/book.opf' ? '<package>' : data,
      ],
    );
    const invalid = await writeFixture(
      'malformed-opf.epub',
      makeZip(invalidXml),
    );
    await expect(extractEpubMetadata(invalid)).rejects.toThrow(
      /malformed epub xml/i,
    );
    for (const name of [
      '../escape',
      '/absolute',
      'bad\\path',
      'path\0name',
      'OPS/./book.opf',
    ]) {
      const path = await writeFixture(
        'unsafe.epub',
        makeZip([...epub(3), [name, 'unsafe']]),
      );
      await expect(extractEpubMetadata(path)).rejects.toThrow(
        /entry|fileName|path/i,
      );
    }
    const drm: ZipEntry = [
      'META-INF/encryption.xml',
      '<encryption><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/><CipherData><CipherReference URI="OPS/text/one.xhtml"/></CipherData></EncryptedData></encryption>',
    ];
    const path = await writeFixture('drm.epub', makeZip([...epub(3), drm]));
    await expect(extractEpubMetadata(path)).rejects.toThrow(/DRM/);
  });
});

describe('HTML snapshot', () => {
  test('rebuilds a self-contained reader document with inert links and an outline', () => {
    const input = `<title>Original &amp; saved</title>
      <base href="https://blocked.test/"><script>no script</script>
      <style>@import "https://blocked.test/a.css"; p {color: red; background: url(https://blocked.test/a.png); position:fixed}</style>
      <h1 onclick="go()">First <em>heading</em></h1>
      <p>Hello     world<br>another line</p><p hidden>invisible</p>
      <iframe src="https://blocked.test/frame">frame fallback</iframe>
      <form><p>form contents</p></form><svg><foreignObject><p>foreign text</p></foreignObject><use href="https://blocked.test/external.svg#x"></use></svg>
      <h3 id="target" style="position: sticky; font-size: 2em; width: expression(x)">Details</h3>
      <a href="#target">Jump</a> <a href="https://safe.test/doc">Visit</a> <a href="javascript:go()">Unsafe</a>
      <img src="file:///secret.png" alt="preserved"><img src="data:image/png;base64,PHNjcmlwdD4=" alt="fake">`;
    const result = sanitizeSnapshotHtml(input);
    expect(result.title).toBe('Original & saved');
    expect(result.html).toStartWith(
      '<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"',
    );
    expect(result.html).toContain('<style data-ziegel-theme=""></style>');
    expect(result.html).toContain('data-ziegel-href="#target"');
    expect(result.html).toContain(
      'data-ziegel-external-href="https://safe.test/doc"',
    );
    expect(result.html).toContain('<img alt="preserved">');
    expect(result.html).not.toMatch(
      /<script|onclick|<iframe|@import|blocked\.test|javascript:|<form|foreignObject|file:|position:|expression\(|base64/,
    );
    expect(result.toc).toEqual([
      {
        id: 'ziegel-h-1',
        label: 'First heading',
        level: 1,
        sectionIndex: 0,
        fragment: 'ziegel-h-1',
      },
      {
        id: 'target',
        label: 'Details',
        level: 3,
        sectionIndex: 0,
        fragment: 'target',
      },
    ]);
    expect(result.canonicalText).toBe(
      'First heading\nHello world\nanother line\nDetails\nJump Visit Unsafe',
    );
    const resanitized = sanitizeSnapshotHtml(result.html);
    expect(resanitized.html).toBe(result.html);
    expect(resanitized.canonicalText).toBe(result.canonicalText);
  });

  test('rejects binary and reads validated bytes through the cache', async () => {
    expect(() =>
      validateAndSanitizeSnapshotBytes(Uint8Array.of(60, 112, 62, 0)),
    ).toThrow(/UTF-8 HTML/);
    expect(() =>
      validateAndSanitizeSnapshotBytes(Uint8Array.of(0xff, 0xfe)),
    ).toThrow();
    const result = validateAndSanitizeSnapshotBytes(
      Buffer.from('<h1>First version</h1>'),
    );
    const path = await writeFixture('snapshot.html', result.bytes);
    const service = new PublicationService();
    expect(
      (await service.getManifest(path, 'snapshot', 'snap')).toc[0].label,
    ).toBe('First version');
    await writeFile(path, '<h1>Second version</h1>');
    expect(
      (await service.readSection(path, 'snapshot', 'snap', 0))?.canonicalText,
    ).toBe('First version');
    service.clearCache('snap');
    expect(
      (await service.readSection(path, 'snapshot', 'snap', 0))?.canonicalText,
    ).toBe('Second version');
  });
});

describe('CSS sanitizer (css-tree)', () => {
  test('preserves modern at-rules and nesting while blocking unsafe constructs', () => {
    const css = `
      @import "https://blocked.test/a.css";
      @layer reset, base;
      @layer base {
        article {
          color: #222;
          & p { line-height: 1.5; }
        }
      }
      @media (width < 700px) {
        @supports (display: grid) {
          .grid { display: grid; gap: calc(1rem + 2px); }
        }
      }
      @font-face {
        font-family: "BookFont";
        src: url("fonts/book.woff2") format("woff2");
      }
      .bad {
        --leak: url("https://blocked.test/p.png");
        width: \\65 xpression(1);
        content: "</style><script>alert(1)</script>";
        position: fixed;
        margin: 8px;
      }
    `;
    const out = sanitizeStylesheet(css, (href) =>
      href === 'fonts/book.woff2'
        ? 'data:font/woff2;base64,d09GMg=='
        : undefined,
    );
    expect(out).toContain('@layer reset,base;');
    expect(out).toContain(
      '@layer base{article{color:#222;& p{line-height:1.5}}}',
    );
    expect(out).toContain(
      '@media (width<700px){@supports (display:grid){.grid{display:grid;gap:calc(1rem + 2px)}}}',
    );
    expect(out).toContain(
      '@font-face{font-family:"BookFont";src:url(data:font/woff2;base64,d09GMg==)format("woff2")}',
    );
    expect(out).toContain('.bad{margin:8px}');
    expect(out).not.toMatch(
      /blocked\.test|@import|expression|<\/style|position:|--leak/,
    );
    expect(
      sanitizeInlineStyle(
        'position: relative !important; --bad: url(https://blocked.test/x.png); color: blue',
      ),
    ).toBe('position:relative!important;color:blue');
    expect([
      ...cssResourceReferences(
        '/* url(ignored.png) */ .a { background: url("a.png"); --b: url(b.png); }',
      ),
    ]).toEqual(['a.png', 'b.png']);
    expect([
      ...cssResourceReferences(
        'background-image: url(../media/inline.png); color: red',
        'declarationList',
      ),
    ]).toEqual(['../media/inline.png']);
  });

  test('preserves validated media attributes on styles so print rules do not apply on screen', () => {
    const result = sanitizeSnapshotHtml(
      '<style media="print">article { display: none; }</style><style media="screen and (min-width: 600px)">article { color: navy; }</style><article><p>Readable</p></article>',
    );
    expect(result.html).toContain(
      '<style media="print">article{display:none}</style>',
    );
    expect(result.html).toContain(
      '<style media="screen and (min-width:600px)">article{color:navy}</style>',
    );
    expect(sanitizeSnapshotHtml(result.html).html).toBe(result.html);
  });
});
