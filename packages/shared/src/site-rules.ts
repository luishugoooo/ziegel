import { extractArxivId, extractDoi, httpUrl } from './identifiers.js';
import type { SourceType } from './types.js';
export function looksLikePdfUrl(raw: string | undefined): string | undefined {
  const parsed = httpUrl(raw);
  if (!parsed) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (host === 'doi.org' || host === 'dx.doi.org') return undefined;
  if (
    /\.pdf$/i.test(parsed.pathname) ||
    /\/(?:pdf|pdfdirect|bitstream)\//i.test(parsed.pathname) ||
    /\/article\/download\/\d+\/\d+/i.test(parsed.pathname)
  ) {
    return parsed.href;
  }
  return undefined;
}

export function aclAnthologyPdfUrl(
  doi?: string,
  url?: string,
): string | undefined {
  const doiMatch = doi?.match(/^10\.18653\/v1\/(.+)$/i);
  if (doiMatch) return `https://aclanthology.org/${doiMatch[1]}.pdf`;
  const urlMatch = url?.match(
    /^https?:\/\/(?:www\.)?(?:aclweb\.org\/anthology|aclanthology\.org)\/([^/?#]+?)(?:\.pdf)?\/?$/i,
  );
  if (urlMatch) return `https://aclanthology.org/${urlMatch[1]}.pdf`;
  return undefined;
}

interface SiteRule {
  host: RegExp;
  path: RegExp;
  type: SourceType;
  pdf: (path: RegExpMatchArray, url: URL) => string | string[] | undefined;
}

const siteRules: SiteRule[] = [
  {
    host: /^(?:www\.)?nber\.org$/,
    path: /^\/papers\/(w\d+)\/?$/i,
    type: 'techreport',
    pdf: ([, id]) =>
      `https://www.nber.org/system/files/working_papers/${id}/${id}.pdf`,
  },
  {
    host: /^(?:www\.)?nber\.org$/,
    path: /^\/chapters\/(c\d+)\/?$/i,
    type: 'incollection',
    pdf: ([, id]) =>
      `https://www.nber.org/system/files/chapters/${id}/${id}.pdf`,
  },
  {
    host: /^proceedings\.mlr\.press$/,
    path: /^\/(v\d+)\/([^/]+)\.html$/i,
    type: 'inproceedings',
    pdf: ([, volume, id]) =>
      `https://proceedings.mlr.press/${volume}/${id}/${id}.pdf`,
  },
  {
    host: /^(?:proceedings\.neurips\.cc|papers\.nips\.cc)$/,
    path: /^\/paper(?:_files)?\/paper\/(\d{4})\/hash\/([a-f0-9]+)-Abstract\.html$/i,
    type: 'inproceedings',
    pdf: ([, year, id]) =>
      `https://proceedings.neurips.cc/paper_files/paper/${year}/file/${id}-Paper.pdf`,
  },
  {
    host: /^openreview\.net$/,
    path: /^\/(?:forum|pdf)$/,
    type: 'inproceedings',
    pdf: (_, url) => {
      const id = url.searchParams.get('id');
      return id
        ? `https://openreview.net/pdf?id=${encodeURIComponent(id)}`
        : undefined;
    },
  },
  {
    host: /(?:^|\.)(?:hal\.science|archives-ouvertes\.fr)$/,
    path: /^\/((?:hal|tel|cea|inria|inserm|halshs|pasteur)-[a-z0-9-]+)(?:\/|$)/i,
    type: 'preprint',
    pdf: ([, id]) => `https://hal.science/${id}/document`,
  },
  {
    host: /^eprint\.iacr\.org$/,
    path: /^\/(\d{4}\/\d+)\/?$/,
    type: 'preprint',
    pdf: ([, id]) => `https://eprint.iacr.org/${id}.pdf`,
  },
  {
    host: /(?:^|\.)(?:onlinelibrary\.wiley\.com|dl\.acm\.org|tandfonline\.com|journals\.sagepub\.com|journals\.uchicago\.edu|science\.org|pnas\.org|pubs\.acs\.org|nejm\.org|annualreviews\.org)$/,
    path: /^\/doi\//,
    type: 'article',
    pdf: (_, url) => {
      const doi = extractDoi(url.href);
      if (!doi) return;
      const endpoint = `/doi/pdf/${doi}`;
      const primary = url.hostname.endsWith('onlinelibrary.wiley.com')
        ? `/doi/pdfdirect/${doi}?download=true`
        : url.hostname.endsWith('tandfonline.com')
          ? `${endpoint}?needAccess=true`
          : url.hostname.endsWith('journals.sagepub.com') ||
              url.hostname.endsWith('journals.uchicago.edu')
            ? `${endpoint}?download=true`
            : endpoint;
      return [primary, endpoint];
    },
  },
  {
    host: /(?:^|\.)mdpi\.com$/,
    path: /^\/[\dX-]+\/\d+\/\d+\/\d+/i,
    type: 'article',
    pdf: (_, url) =>
      `${url.pathname.replace(/\/(?:pdf|htm)\/?$|\/$/i, '')}/pdf`,
  },
  {
    host: /(?:^|\.)frontiersin\.org$/,
    path: /\/articles\/10\./,
    type: 'article',
    pdf: (_, url) =>
      `${url.pathname.replace(/\/(?:full|abstract|pdf)\/?$|\/$/i, '')}/pdf`,
  },
  {
    host: /(?:^|\.)peerj\.com$/,
    path: /^\/articles\/([\w-]+)/,
    type: 'article',
    pdf: ([, id]) => `/articles/${id}.pdf`,
  },
  {
    host: /(?:^|\.)aps\.org$/,
    path: /\/(?:abstract|pdf|fulltext)\//,
    type: 'article',
    pdf: (_, url) => {
      const doi = extractDoi(url.href);
      return doi
        ? [
            `https://link.aps.org/pdf/${doi}`,
            url.pathname.replace(/\/(?:abstract|fulltext)\//, '/pdf/'),
          ]
        : undefined;
    },
  },
  {
    host: /(?:^|\.)iop\.org$/,
    path: /^\/article\//,
    type: 'article',
    pdf: (_, url) => {
      const doi = extractDoi(url.href);
      return doi ? `/article/${doi}/pdf` : undefined;
    },
  },
  {
    host: /(?:^|\.)rsc\.org$/,
    path: /\/article(?:landing|html|pdf)\//i,
    type: 'article',
    pdf: (_, url) =>
      url.pathname.replace(/\/article(?:landing|html)\//i, '/articlepdf/'),
  },
  {
    host: /(?:^|\.)(?:cell\.com|thelancet\.com)$/,
    path: /./,
    type: 'article',
    pdf: (_, url) => {
      const pii =
        /\b(?:PII)?(S\d{4}-\d{3}[\dX]\(\d{2}\)\d{4}[\dX]-[\dX])/i.exec(
          url.pathname,
        )?.[1] ?? url.searchParams.get('pii');
      return pii ? `/action/showPdf?pii=${encodeURIComponent(pii)}` : undefined;
    },
  },
  {
    host: /(?:^|\.)bmj\.com$/,
    path: /^\/content\/\d/,
    type: 'article',
    pdf: (_, url) =>
      `${url.pathname.replace(/\.(?:full(?:\.pdf)?|abstract)$|\/$/, '')}.full.pdf`,
  },
  {
    host: /^muse\.jhu\.edu$/,
    path: /^\/article\/(\d+)/,
    type: 'article',
    pdf: ([, id]) => `/article/${id}/pdf`,
  },
  {
    host: /^muse\.jhu\.edu$/,
    path: /^\/book\/(\d+)/,
    type: 'book',
    pdf: ([, id]) => `/book/${id}/pdf`,
  },
];

export function matchAcademicSite(
  url: URL,
):
  | { type: SourceType; pdfUrl: string; pdfFallbackUrls?: string[] }
  | undefined {
  const arxiv = extractArxivId(url.href);
  if (arxiv)
    return { type: 'preprint', pdfUrl: `https://arxiv.org/pdf/${arxiv}.pdf` };
  const acl =
    /^\/(?:anthology\/)?(?:[a-z]\d{2}-\d+|\d{4}\.[^/]+)(?:\/|$)/i.test(
      url.pathname,
    )
      ? aclAnthologyPdfUrl(undefined, url.href)
      : undefined;
  if (acl) return { type: 'inproceedings', pdfUrl: acl };
  for (const rule of siteRules) {
    if (!rule.host.test(url.hostname)) continue;
    const match = url.pathname.match(rule.path);
    if (!match) continue;
    const pdf = rule.pdf(match, url);
    if (!pdf) continue;
    const [pdfUrl, ...pdfFallbackUrls] = [
      ...new Set(
        (Array.isArray(pdf) ? pdf : [pdf]).flatMap((raw) => {
          const candidate = httpUrl(raw, url.href);
          return candidate ? [candidate.href] : [];
        }),
      ),
    ];
    if (pdfUrl) return { type: rule.type, pdfUrl, pdfFallbackUrls };
  }
}

export function repositoryPdfUrlFromLandingPage(
  raw: string | undefined,
): string | undefined {
  const url = httpUrl(raw);
  return url
    ? (matchAcademicSite(url)?.pdfUrl ?? looksLikePdfUrl(raw))
    : undefined;
}
