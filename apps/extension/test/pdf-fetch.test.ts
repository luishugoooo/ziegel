import { expect, test } from 'bun:test';
import { hasPdfMagic } from '@ziegel/shared/identifiers';
import { extractEmbeddedPdfUrl, fetchPdfBytes } from '../src/pdf-fetch';

const base = 'https://publisher.example';
const encode = (text: string) => new TextEncoder().encode(text);
const html = (text: string) =>
  new Response(text, {
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });

test('finds PDF magic only within the first 1024 bytes', () => {
  expect(hasPdfMagic(encode('%PDF-1.7'))).toBe(true);
  expect(hasPdfMagic(encode(`${' '.repeat(1019)}%PDF-`))).toBe(true);
  expect(hasPdfMagic(encode(`${' '.repeat(1020)}%PDF-`))).toBe(false);
  expect(hasPdfMagic(encode('<html>Preparing to download…</html>'))).toBe(
    false,
  );
});

test.each([
  [
    '<iframe src="/stampPDF/getPDF.jsp?tp=&amp;arnumber=123">',
    '/stampPDF/getPDF.jsp?tp=&arnumber=123',
  ],
  [
    '<iframe src="/doi/pdfdirect/10.1234/example">',
    '/doi/pdfdirect/10.1234/example',
  ],
  ['<div data-pdf-url="/reader/download"></div>', '/reader/download'],
  ['<script>viewer = {"pdfUrl":"\\/paper.pdf"};</script>', '/paper.pdf'],
  [
    '<iframe src="/content/10.1101/example.full.pdf">',
    '/content/10.1101/example.full.pdf',
  ],
  [
    '<meta content="0; URL=/redirect?token=1&amp;download=true" http-equiv="refresh">',
    '/redirect?token=1&download=true',
  ],
  [
    '<script>window.location.replace("/reader/download");</script>',
    '/reader/download',
  ],
  ['<object data="/download" type="application/pdf"></object>', '/download'],
  ['<embed src=paper.pdf>', '/paper.pdf'],
])('extracts viewer target from %s', (markup, expected) => {
  expect(extractEmbeddedPdfUrl(markup, `${base}/viewer`)).toBe(base + expected);
});

test('handles explicit ScienceDirect CDN links and ignores generic cited links', () => {
  expect(
    extractEmbeddedPdfUrl(
      '<a href="https://pdf.sciencedirectassets.com/signed">PDF</a>',
      base,
    ),
  ).toBe('https://pdf.sciencedirectassets.com/signed');
  expect(
    extractEmbeddedPdfUrl('<a href="/citation.pdf">A cited paper</a>', base),
  ).toBeUndefined();
});

test('skips duplicate candidates and interstitials and accepts verified bytes with a wrong MIME type', async () => {
  const seen: string[] = [];
  const fetchImpl = (async (input, init) => {
    const url = String(input);
    seen.push(url);
    expect(init?.credentials).toBe('include');
    expect(init?.redirect).toBe('follow');
    if (url.endsWith('/interstitial'))
      return html('<title>Preparing to download…</title>');
    if (url.endsWith('/viewer')) return html('<iframe src="/paper.pdf">');
    return new Response(encode('%PDF-1.7'), {
      headers: { 'Content-Type': 'pb' },
    });
  }) as typeof fetch;
  const result = await fetchPdfBytes(
    [`${base}/interstitial`, `${base}/interstitial`, `${base}/viewer`],
    { fetchImpl },
  );
  expect(result).toEqual({
    ok: true,
    bytes: encode('%PDF-1.7'),
    finalUrl: `${base}/paper.pdf`,
  });
  expect(seen).toEqual(
    ['/interstitial', '/viewer', '/paper.pdf'].map((path) => base + path),
  );
});

test('rejects HTML mislabeled as PDF, oversized bodies, and disallowed wrapper hops', async () => {
  const fetchImpl = (async () =>
    new Response('<html>paywalled</html>', {
      headers: { 'Content-Type': 'application/pdf' },
    })) as typeof fetch;
  expect(await fetchPdfBytes([base], { fetchImpl })).toEqual({ ok: false });
  const pdf = (async () => new Response(encode('%PDF-1.7'))) as typeof fetch;
  expect(await fetchPdfBytes([base], { fetchImpl: pdf, maxBytes: 5 })).toEqual({
    ok: false,
  });
  const wrapper = (async () =>
    html('<iframe src="https://cdn.example/file.pdf">')) as typeof fetch;
  expect(
    await fetchPdfBytes([base], { fetchImpl: wrapper, maxDepth: 0 }),
  ).toEqual({ ok: false });
  expect(
    await fetchPdfBytes([base], { fetchImpl: wrapper, origin: base }),
  ).toEqual({ ok: false });
});
