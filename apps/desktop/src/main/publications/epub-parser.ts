import { stat } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import {
  extractDoi,
  extractIsbn,
  parseSourceAuthor,
  type SourceAuthor,
} from '@ziegel/shared';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { type DefaultTreeAdapterTypes, parse } from 'parse5';
import { type Entry, openPromise, type ZipFile } from 'yauzl';
import type {
  ReaderSearchHit,
  ReaderSectionSummary,
  ReaderTocItem,
} from '../../shared/ipc.js';
import { cssResourceReferences } from './css-sanitizer.js';
import {
  attr,
  elements,
  extractPublicationCanonicalText,
  sanitizePublicationHtml,
  sanitizeSnapshotHtml,
  textContent,
} from './html-sanitizer.js';
import {
  MAX_EPUB_ASSET_BYTES,
  MAX_EPUB_BYTES,
  MAX_EPUB_ENTRY_BYTES,
  MAX_EPUB_SECTION_ASSET_BYTES,
  MAX_EPUB_SECTION_BYTES,
} from './limits.js';

export interface ExtractedEpubMetadata {
  title?: string;
  authors: SourceAuthor[];
  year?: string;
  publisher?: string;
  isbn?: string;
  doi?: string;
  abstract?: string;
  type: 'book';
}

interface ManifestItem {
  href: string;
  mediaType: string;
  properties: string[];
}

interface SpineItem extends ReaderSectionSummary {
  idref: string;
}

interface Archive {
  zip: ZipFile;
  entries: Map<string, Entry>;
}

export interface EpubPublication {
  entries: Map<string, Entry>;
  metadata: ExtractedEpubMetadata;
  spine: SpineItem[];
  toc: ReaderTocItem[];
  spineIndexes: Map<string, number>;
  mediaTypes: Map<string, string>;
  obfuscatedFonts: Set<string>;
}

function archivePath(name: string): string {
  if (
    !name ||
    name.startsWith('/') ||
    /^[a-z]:/i.test(name) ||
    name.includes('\\') ||
    name.includes('\0') ||
    name.split('/').includes('..')
  ) {
    throw new Error(`Unsafe EPUB entry path: ${name}`);
  }
  const normalized = name
    .split('/')
    .filter((part) => part && part !== '.')
    .join('/');
  if (!normalized) throw new Error('Empty EPUB entry path');
  return normalized;
}

function resolveHref(
  from: string,
  href: string,
): { href: string; fragment?: string } | undefined {
  const [reference, ...fragmentParts] = href.trim().split('#');
  if (
    reference.startsWith('/') ||
    /^[a-z][\w+.-]*:/i.test(reference) ||
    reference.includes('?')
  )
    return;
  try {
    const path = reference ? from.split('/').slice(0, -1) : from.split('/');
    if (reference) {
      for (const encoded of reference.split('/')) {
        const part = decodeURIComponent(encoded);
        if (/[/\\]/.test(part) || part.includes('\0')) return;
        if (part === '..') {
          if (!path.length) return;
          path.pop();
        } else if (part && part !== '.') path.push(part);
      }
    }
    if (path.length)
      return {
        href: path.join('/'),
        fragment: decodeURIComponent(fragmentParts.join('#')) || undefined,
      };
  } catch {
    // Malformed percent escapes do not name an archive resource.
  }
}

async function openZip(filePath: string): Promise<ZipFile> {
  const info = await stat(filePath);
  if (!info.isFile() || info.size > MAX_EPUB_BYTES)
    throw new Error('Invalid EPUB file or EPUB exceeds 150 MiB');
  const zip = await openPromise(filePath, {
    lazyEntries: true,
    autoClose: false,
    strictFileNames: true,
    validateEntrySizes: true,
  });
  if (zip.fileSize > MAX_EPUB_BYTES || zip.entryCount > 4000) {
    zip.close();
    throw new Error('EPUB exceeds archive size or entry count limit');
  }
  return zip;
}

async function indexEntries(zip: ZipFile): Promise<Map<string, Entry>> {
  const entries = new Map<string, Entry>();
  const names = new Set<string>();
  for await (const entry of zip.eachEntry()) {
    const name = archivePath(entry.fileName);
    if (names.has(name)) throw new Error(`Duplicate EPUB entry: ${name}`);
    names.add(name);
    if (entry.isEncrypted())
      throw new Error('Encrypted ZIP entries are unsupported');
    if (entry.uncompressedSize > MAX_EPUB_ENTRY_BYTES)
      throw new Error(`EPUB entry exceeds 20 MiB: ${name}`);
    if (!entry.fileName.endsWith('/')) entries.set(name, entry);
  }
  return entries;
}

async function readBytes(
  { zip, entries }: Archive,
  href: string,
): Promise<Buffer> {
  const entry = entries.get(href);
  if (!entry) throw new Error(`Missing EPUB entry: ${href}`);
  const stream = await zip.openReadStreamPromise(entry);
  const chunks: Buffer[] = [];
  let length = 0;
  let checksum = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > entry.uncompressedSize || length > MAX_EPUB_ENTRY_BYTES)
      throw new Error(`Invalid inflated EPUB entry size: ${href}`);
    checksum = crc32(chunk, checksum);
    chunks.push(chunk);
  }
  if (length !== entry.uncompressedSize || checksum !== entry.crc32)
    throw new Error(`Corrupt EPUB entry: ${href}`);
  return Buffer.concat(chunks, length);
}

async function readText(archive: Archive, href: string): Promise<string> {
  const bytes = await readBytes(archive, href);
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? 'utf-16be'
        : 'utf-8';
  return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

type Xml = Record<string, unknown>;
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  processEntities: false,
  parseTagValue: false,
  removeNSPrefix: true,
  maxNestedTags: 128,
  stopNodes: ['*.description'],
});

function object(value: unknown): Xml {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Xml)
    : {};
}

function list(value: unknown): unknown[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

function xmlString(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (entity) => {
      const named: Record<string, string> = {
        '&amp;': '&',
        '&lt;': '<',
        '&gt;': '>',
        '&quot;': '"',
        '&apos;': "'",
      };
      const hex = entity.startsWith('&#x');
      const point = Number.parseInt(
        entity.slice(hex ? 3 : 2, -1),
        hex ? 16 : 10,
      );
      return (
        named[entity] ??
        (point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
          ? String.fromCodePoint(point)
          : entity)
      );
    })
    .trim();
}

function xmlText(value: unknown): string {
  return xmlString(typeof value === 'string' ? value : object(value)['#text']);
}

function xmlAttr(value: unknown, name: string): string {
  return xmlString(object(value)[`@_${name}`]);
}

async function readXml(archive: Archive, href: string): Promise<Xml> {
  const text = await readText(archive, href);
  if (XMLValidator.validate(text) !== true)
    throw new Error(`Malformed EPUB XML: ${href}`);
  return object(xmlParser.parse(text));
}

function metadataFrom(metadata: Xml): ExtractedEpubMetadata {
  const refinements = new Map<string, string[]>();
  for (const meta of list(metadata.meta)) {
    const target = xmlAttr(meta, 'refines');
    if (!target.startsWith('#') || xmlAttr(meta, 'property') !== 'role')
      continue;
    const roles = refinements.get(target.slice(1)) ?? [];
    roles.push(xmlText(meta).toLowerCase());
    refinements.set(target.slice(1), roles);
  }
  const authors: SourceAuthor[] = [];
  for (const creator of list(metadata.creator)) {
    const role = xmlAttr(creator, 'role').toLowerCase();
    const roles =
      refinements.get(xmlAttr(creator, 'id')) ?? (role ? [role] : []);
    if (
      roles.length &&
      !roles.some((value) => value === 'aut' || value.endsWith('/aut'))
    )
      continue;
    const name = parseSourceAuthor(xmlText(creator));
    if (name) authors.push(name);
  }
  const identifiers = list(metadata.identifier).map(xmlText);
  const description = list(metadata.description)
    .map(xmlText)
    .find(Boolean)
    ?.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1');
  return {
    type: 'book',
    title: list(metadata.title).map(xmlText).find(Boolean),
    authors,
    publisher: list(metadata.publisher).map(xmlText).find(Boolean),
    year: list(metadata.date)
      .map(xmlText)
      .join(' ')
      .match(/\b\d{4}\b/)?.[0],
    abstract: description
      ? sanitizeSnapshotHtml(description).canonicalText || undefined
      : undefined,
    isbn: identifiers.map(extractIsbn).find(Boolean) ?? undefined,
    doi: identifiers.map(extractDoi).find(Boolean) ?? undefined,
  };
}

const fontTypes = new Set([
  'font/woff',
  'font/woff2',
  'font/ttf',
  'font/otf',
  'application/font-woff',
  'application/font-sfnt',
  'application/vnd.ms-opentype',
  'application/x-font-ttf',
  'application/x-font-opentype',
]);

async function checkEncryption(
  archive: Archive,
  mediaTypes: Map<string, string>,
): Promise<Set<string>> {
  const encrypted = new Set<string>();
  if (!archive.entries.has('META-INF/encryption.xml')) return encrypted;
  const { encryption } = await readXml(archive, 'META-INF/encryption.xml');
  if (encryption === undefined)
    throw new Error('Invalid EPUB encryption manifest');
  const pending: unknown[] = [encryption];
  while (pending.length) {
    const node = object(pending.pop());
    for (const [key, value] of Object.entries(node)) {
      if (key !== 'EncryptedData') {
        if (!key.startsWith('@')) {
          for (const child of list(value)) pending.push(child);
        }
        continue;
      }
      for (const item of list(value)) {
        const method = xmlAttr(object(item).EncryptionMethod, 'Algorithm');
        const refs = list(object(object(item).CipherData).CipherReference);
        if (
          !refs.length ||
          ![
            'http://www.idpf.org/2008/embedding',
            'http://ns.adobe.com/pdf/enc#RC',
          ].includes(method)
        )
          throw new Error('DRM-encrypted EPUBs are unsupported');
        for (const ref of refs) {
          const target = resolveHref('', xmlAttr(ref, 'URI'))?.href;
          if (!target || !fontTypes.has(mediaTypes.get(target) ?? ''))
            throw new Error('DRM-encrypted EPUBs are unsupported');
          encrypted.add(target);
        }
      }
    }
  }
  return encrypted;
}

function tocBuilder(spineIndexes: Map<string, number>, from: string) {
  let index = 0;
  return (
    href: string,
    label: string,
    level: number,
    children: ReaderTocItem[],
  ): ReaderTocItem[] => {
    const target = href && resolveHref(from, href);
    const sectionIndex = target ? spineIndexes.get(target.href) : undefined;
    if (!target || sectionIndex === undefined || !label) return children;
    return [
      {
        id: `epub-toc-${++index}`,
        label,
        sectionIndex,
        fragment: target.fragment,
        level,
        children: children.length ? children : undefined,
      },
    ];
  };
}

async function navigationToc(
  archive: Archive,
  item: ManifestItem,
  spineIndexes: Map<string, number>,
): Promise<ReaderTocItem[]> {
  const document = parse(await readText(archive, item.href));
  const navigation = Array.from(elements(document)).filter(
    (node) => node.tagName === 'nav',
  );
  const nav =
    navigation.find(
      (node) =>
        attr(node, 'epub:type')?.split(/\s+/).includes('toc') ||
        attr(node, 'role') === 'doc-toc',
    ) ??
    (navigation.length === 1 &&
    !attr(navigation[0], 'epub:type') &&
    !attr(navigation[0], 'role')
      ? navigation[0]
      : undefined);
  const root = nav?.childNodes.find(
    (node) => 'tagName' in node && node.tagName === 'ol',
  );
  if (!root || !('tagName' in root)) return [];
  const entry = tocBuilder(spineIndexes, item.href);
  function readList(
    parent: DefaultTreeAdapterTypes.Element,
    level: number,
  ): ReaderTocItem[] {
    if (level > 128) return [];
    return parent.childNodes.flatMap((li) => {
      if (!('tagName' in li) || li.tagName !== 'li') return [];
      const nested = li.childNodes.find(
        (node) => 'tagName' in node && node.tagName === 'ol',
      );
      const link = li.childNodes.find(
        (node) => 'tagName' in node && node.tagName === 'a',
      );
      const children =
        nested && 'tagName' in nested ? readList(nested, level + 1) : [];
      return link && 'tagName' in link
        ? entry(
            attr(link, 'href') ?? '',
            textContent(link).replace(/\s+/g, ' ').trim(),
            level,
            children,
          )
        : children;
    });
  }
  return readList(root, 1);
}

async function ncxToc(
  archive: Archive,
  item: ManifestItem,
  spineIndexes: Map<string, number>,
): Promise<ReaderTocItem[]> {
  const { ncx } = await readXml(archive, item.href);
  const entry = tocBuilder(spineIndexes, item.href);
  function points(parent: unknown, level: number): ReaderTocItem[] {
    return list(object(parent).navPoint).flatMap((point) => {
      const node = object(point);
      return entry(
        xmlAttr(node.content, 'src'),
        xmlText(object(node.navLabel).text),
        level,
        points(node, level + 1),
      );
    });
  }
  return points(object(ncx).navMap, 1);
}

export async function parseEpub(filePath: string): Promise<EpubPublication> {
  const zip = await openZip(filePath);
  try {
    const entries = await indexEntries(zip);
    const archive = { zip, entries };
    const { container } = await readXml(archive, 'META-INF/container.xml');
    const rootfiles = list(object(object(container).rootfiles).rootfile);
    const rootfile =
      rootfiles.find(
        (node) =>
          xmlAttr(node, 'media-type') === 'application/oebps-package+xml',
      ) ?? rootfiles[0];
    const opfPath = resolveHref('', xmlAttr(rootfile, 'full-path'))?.href;
    if (!opfPath) throw new Error('Missing EPUB package path');
    const opf = object((await readXml(archive, opfPath)).package);
    const manifest = new Map<string, ManifestItem>();
    const mediaTypes = new Map<string, string>();
    for (const item of list(object(opf.manifest).item)) {
      const id = xmlAttr(item, 'id');
      const reference = xmlAttr(item, 'href');
      if (/^https?:\/\//i.test(reference)) continue;
      const href: string | undefined = resolveHref(opfPath, reference)?.href;
      const mediaType = xmlAttr(item, 'media-type').toLowerCase();
      if (!id || !href || href === opfPath || manifest.has(id))
        throw new Error('Invalid EPUB manifest item');
      manifest.set(id, {
        href,
        mediaType,
        properties: xmlAttr(item, 'properties').split(/\s+/),
      });
      mediaTypes.set(href, mediaType);
    }
    const obfuscatedFonts = await checkEncryption(archive, mediaTypes);
    const spine = list(object(opf.spine).itemref).map(
      (reference, index): SpineItem => {
        const idref = xmlAttr(reference, 'idref');
        const item = manifest.get(idref);
        if (
          !item ||
          !entries.has(item.href) ||
          !['application/xhtml+xml', 'text/html'].includes(item.mediaType)
        )
          throw new Error(`Invalid EPUB spine item: ${idref}`);
        return { index, idref, href: item.href };
      },
    );
    if (!spine.length) throw new Error('EPUB has no readable spine');
    const spineIndexes = new Map<string, number>();
    for (const item of spine) {
      if (!spineIndexes.has(item.href)) spineIndexes.set(item.href, item.index);
    }
    const nav = Array.from(manifest.values()).find((item) =>
      item.properties.includes('nav'),
    );
    const ncx =
      manifest.get(xmlAttr(opf.spine, 'toc')) ??
      Array.from(manifest.values()).find(
        (item) => item.mediaType === 'application/x-dtbncx+xml',
      );
    let toc =
      nav && entries.has(nav.href)
        ? await navigationToc(archive, nav, spineIndexes)
        : [];
    if (!toc.length && ncx && entries.has(ncx.href))
      toc = await ncxToc(archive, ncx, spineIndexes);
    if (!toc.length)
      toc = spine.map(({ index }) => ({
        id: `epub-section-${index}`,
        label: `Chapter ${index + 1}`,
        sectionIndex: index,
        level: 1,
      }));
    function assignTitles(items: ReaderTocItem[]) {
      for (const item of items) {
        spine[item.sectionIndex].title ??= item.label;
        if (item.children) assignTitles(item.children);
      }
    }
    assignTitles(toc);
    return {
      entries,
      metadata: metadataFrom(object(opf.metadata)),
      spine,
      toc,
      spineIndexes,
      mediaTypes,
      obfuscatedFonts,
    };
  } finally {
    zip.close();
  }
}

export async function extractEpubMetadata(
  filePath: string,
): Promise<ExtractedEpubMetadata> {
  return (await parseEpub(filePath)).metadata;
}

const imageTypes: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
};
const fontExtensions: Record<string, string> = {
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
};

export async function renderEpubSection(
  filePath: string,
  publication: EpubPublication,
  section: SpineItem,
) {
  const zip = await openZip(filePath);
  try {
    const archive = { zip, entries: publication.entries };
    const chapterSize =
      archive.entries.get(section.href)?.uncompressedSize ?? 0;
    const chapter = await readText(archive, section.href);
    const assets = new Map<string, string>();
    const visitedAssets = new Set<string>();
    let inflatedAssets = 0;
    let emittedAssetChars = 0;
    const assetBudget = Math.min(
      MAX_EPUB_SECTION_ASSET_BYTES,
      MAX_EPUB_SECTION_BYTES - chapterSize,
    );

    async function readAsset(href: string): Promise<Buffer | undefined> {
      const size = archive.entries.get(href)?.uncompressedSize;
      if (
        size === undefined ||
        size > MAX_EPUB_ASSET_BYTES ||
        inflatedAssets + size > assetBudget
      )
        return;
      if (publication.obfuscatedFonts.has(href)) return;
      inflatedAssets += size;
      return readBytes(archive, href);
    }

    async function collectAsset(from: string, reference: string) {
      const target = resolveHref(from, reference)?.href;
      if (!target || visitedAssets.has(target)) return;
      visitedAssets.add(target);
      const extension = target.split('.').pop()?.toLowerCase() ?? '';
      const type = publication.mediaTypes.get(target) ?? '';
      const inferred =
        (Object.hasOwn(imageTypes, extension)
          ? imageTypes[extension]
          : undefined) ??
        (Object.hasOwn(fontExtensions, extension)
          ? fontExtensions[extension]
          : undefined);
      const mediaType =
        Object.values(imageTypes).includes(type) ||
        [
          'font/woff',
          'font/woff2',
          'font/ttf',
          'font/otf',
          'application/font-woff',
        ].includes(type)
          ? type
          : inferred;
      if (!mediaType) return;
      const data = await readAsset(target);
      if (data)
        assets.set(
          target,
          `data:${mediaType};base64,${data.toString('base64')}`,
        );
    }

    function resolver(from: string) {
      return (reference: string) => {
        const target = resolveHref(from, reference)?.href;
        const data = target && assets.get(target);
        if (
          !data ||
          emittedAssetChars + data.length >
            Math.ceil((MAX_EPUB_SECTION_ASSET_BYTES * 4) / 3) + 1024
        )
          return;
        emittedAssetChars += data.length;
        return data;
      };
    }

    const linkedStyles = new Map<
      string,
      { css: string; resolveResource: ReturnType<typeof resolver> }
    >();
    const stylesheets = new Set<string>();
    for (const node of elements(parse(chapter))) {
      const tag = node.tagName;
      if (
        tag === 'link' &&
        attr(node, 'rel')?.toLowerCase().split(/\s+/).includes('stylesheet')
      ) {
        const target = resolveHref(
          section.href,
          attr(node, 'href') ?? '',
        )?.href;
        if (target && target !== section.href && !stylesheets.has(target)) {
          stylesheets.add(target);
          const bytes = await readAsset(target);
          if (bytes) {
            const css = new TextDecoder().decode(bytes);
            for (const reference of cssResourceReferences(css))
              await collectAsset(target, reference);
            linkedStyles.set(target, {
              css,
              resolveResource: resolver(target),
            });
          }
        }
      }
      if (tag === 'img' || tag === 'image') {
        const reference = attr(node, tag === 'img' ? 'src' : 'href');
        if (reference) await collectAsset(section.href, reference);
      }
      if (tag === 'img' || tag === 'source') {
        const candidate = /^\s*([^\s,]+)/.exec(attr(node, 'srcset') ?? '')?.[1];
        if (candidate) await collectAsset(section.href, candidate);
      }
      const inlineStyle = attr(node, 'style');
      if (inlineStyle) {
        for (const reference of cssResourceReferences(
          inlineStyle,
          'declarationList',
        ))
          await collectAsset(section.href, reference);
      }
      if (tag === 'style') {
        const styleText = textContent(node);
        if (styleText) {
          for (const reference of cssResourceReferences(
            styleText,
            'stylesheet',
          ))
            await collectAsset(section.href, reference);
        }
      }
    }

    const emittedStyles = new Set<string>();
    return sanitizePublicationHtml(
      chapter,
      { title: section.title, resolveResource: resolver(section.href) },
      (href) => {
        const target = resolveHref(section.href, href);
        if (!target) return;
        const sectionIndex =
          target.href === section.href
            ? section.index
            : publication.spineIndexes.get(target.href);
        if (sectionIndex !== undefined)
          return { sectionIndex, fragment: target.fragment };
      },
      (href) => {
        const target = resolveHref(section.href, href);
        if (!target || emittedStyles.has(target.href)) return;
        emittedStyles.add(target.href);
        return linkedStyles.get(target.href);
      },
    );
  } finally {
    zip.close();
  }
}

export async function searchEpubSections(
  filePath: string,
  publication: EpubPublication,
  pattern: RegExp,
  maxHits: number,
  options?: {
    signal?: AbortSignal;
    getCachedText?: (
      sectionIndex: number,
    ) => Promise<{ title?: string; canonicalText: string } | undefined>;
    onSectionText?: (
      sectionIndex: number,
      value: { title?: string; canonicalText: string },
    ) => void;
  },
): Promise<ReaderSearchHit[]> {
  const hits: ReaderSearchHit[] = [];
  let zip: ZipFile | undefined;
  try {
    for (const section of publication.spine) {
      if (options?.signal?.aborted) return [];
      let text = await options?.getCachedText?.(section.index);
      if (!text) {
        if (!zip) zip = await openZip(filePath);
        if (options?.signal?.aborted) return [];
        const chapter = await readText(
          { zip, entries: publication.entries },
          section.href,
        );
        text = extractPublicationCanonicalText(chapter, section.title);
        options?.onSectionText?.(section.index, text);
      }
      for (const match of text.canonicalText.matchAll(pattern)) {
        const start = match.index;
        const end = start + match[0].length;
        hits.push({
          sectionIndex: section.index,
          sectionTitle: text.title,
          start,
          end,
          excerpt: text.canonicalText.slice(Math.max(0, start - 60), end + 60),
        });
        if (hits.length === maxHits) return hits;
      }
    }
    return hits;
  } finally {
    zip?.close();
  }
}

const MAX_EPUB_AGGREGATE_TEXT_BYTES = 32 * 1024 * 1024;

/**
 * Stream canonical text for EPUB spine sections on demand using the reader's
 * bounded, CRC-validated, BOM-aware ZIP extractor. Stops early when `visitor`
 * returns `false` or the aggregate decoded text budget is reached.
 */
export async function forEachEpubSectionText(
  filePath: string,
  visitor: (section: {
    index: number;
    href: string;
    title?: string;
    canonicalText: string;
  }) => boolean | undefined,
  options?: {
    preferredSectionIndices?: ReadonlySet<number>;
    maxTotalChars?: number;
  },
): Promise<void> {
  const publication = await parseEpub(filePath);
  const maxTotalChars = options?.maxTotalChars ?? MAX_EPUB_AGGREGATE_TEXT_BYTES;
  const preferred = options?.preferredSectionIndices;
  const orderedSpine = preferred?.size
    ? [
        ...publication.spine.filter((section) => preferred.has(section.index)),
        ...publication.spine.filter((section) => !preferred.has(section.index)),
      ]
    : publication.spine;
  let zip: ZipFile | undefined;
  let totalChars = 0;
  try {
    zip = await openZip(filePath);
    const archive: Archive = { zip, entries: publication.entries };
    const decodedByHref = new Map<
      string,
      { title?: string; canonicalText: string }
    >();
    for (const section of orderedSpine) {
      let extracted = decodedByHref.get(section.href);
      if (!extracted) {
        const chapter = await readText(archive, section.href);
        totalChars += chapter.length;
        if (totalChars > maxTotalChars) break;
        extracted = extractPublicationCanonicalText(chapter, section.title);
        decodedByHref.set(section.href, extracted);
      }
      const keepGoing = visitor({
        index: section.index,
        href: section.href,
        title: extracted.title,
        canonicalText: extracted.canonicalText,
      });
      if (keepGoing === false) break;
    }
  } finally {
    zip?.close();
  }
}
