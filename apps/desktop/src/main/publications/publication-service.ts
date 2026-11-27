import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import type {
  ReaderManifest,
  ReaderSearchHit,
  ReaderSectionContent,
} from '../../shared/ipc.js';
import {
  type EpubPublication,
  parseEpub,
  renderEpubSection,
  searchEpubSections,
} from './epub-parser.js';
import {
  type SanitizedHtmlResult,
  sanitizeSnapshotHtml,
} from './html-sanitizer.js';
import { MAX_SNAPSHOT_BYTES } from './limits.js';

const SANITIZER_VERSION = 1;
const MAX_SEARCH_HITS = 200;
const sha256Pattern = /^[a-f0-9]{64}$/;
type PublicationKind = ReaderManifest['kind'];
type SnapshotOptions = Parameters<typeof sanitizeSnapshotHtml>[1];

interface FileSignature {
  size: number;
  mtimeMs: number;
  ino: number;
}

async function readFileSignature(filePath: string): Promise<FileSignature> {
  const info = await stat(filePath);
  return { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino };
}

function sameSignature(a: FileSignature, b: FileSignature): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;
}

async function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function decodeSnapshot(
  bytes: Uint8Array,
  options?: SnapshotOptions,
): SanitizedHtmlResult {
  if (bytes.length > MAX_SNAPSHOT_BYTES)
    throw new Error('Snapshot exceeds 30 MiB');
  const html = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  // ASCII controls other than HTML whitespace are evidence of binary content.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject binary content.
  if (!html.trim() || /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u.test(html)) {
    throw new Error('Snapshot must be a UTF-8 HTML document');
  }
  if (!/<(?:!doctype\s+html\b|[a-z][\w:-]*(?:\s|\/?>))/i.test(html)) {
    throw new Error('Snapshot must contain HTML markup');
  }
  return sanitizeSnapshotHtml(html, options);
}

export function validateAndSanitizeSnapshotBytes(
  bytes: Uint8Array,
  options?: { title?: string; sourceUrl?: string },
): { bytes: Uint8Array; title?: string; canonicalText: string } {
  const result = decodeSnapshot(bytes, options);
  const encoded = new TextEncoder().encode(result.html);
  if (encoded.length > MAX_SNAPSHOT_BYTES)
    throw new Error('Sanitized snapshot exceeds 30 MiB');
  return {
    bytes: encoded,
    title: result.title,
    canonicalText: result.canonicalText,
  };
}

export async function readBoundedSnapshotBytes(
  filePath: string,
): Promise<Uint8Array> {
  const file = await open(filePath, 'r');
  try {
    const { size } = await file.stat();
    if (size > MAX_SNAPSHOT_BYTES) throw new Error('Snapshot exceeds 30 MiB');
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error('Snapshot changed while reading');
    return new Uint8Array(bytes.subarray(0, offset));
  } finally {
    await file.close();
  }
}

async function readSnapshot(
  filePath: string,
  expectedSha256?: string,
): Promise<SanitizedHtmlResult> {
  const bytes = await readBoundedSnapshotBytes(filePath);
  if (expectedSha256 && sha256Pattern.test(expectedSha256)) {
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== expectedSha256)
      throw new Error('Snapshot changed while reading');
  }
  return decodeSnapshot(bytes);
}

class Lru<T> {
  private readonly values = new Map<
    string,
    { promise: Promise<T>; weight: number }
  >();
  private weight = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxWeight = Infinity,
  ) {}

  private delete(key: string) {
    const entry = this.values.get(key);
    if (!entry) return;
    this.weight -= entry.weight;
    this.values.delete(key);
  }

  peek(key: string): Promise<T> | undefined {
    return this.values.get(key)?.promise;
  }

  setValue(key: string, value: T, weight: number): void {
    this.delete(key);
    this.values.set(key, { promise: Promise.resolve(value), weight });
    this.weight += weight;
    this.trim();
  }

  get(
    key: string,
    load: () => Promise<T>,
    weigh: (value: T) => number = () => 0,
  ): Promise<T> {
    const cached = this.values.get(key);
    if (cached) {
      this.values.delete(key);
      this.values.set(key, cached);
      return cached.promise;
    }
    const entry = { promise: load(), weight: 0 };
    this.values.set(key, entry);
    this.trim();
    void entry.promise.then(
      (value) => {
        if (this.values.get(key) !== entry) return;
        entry.weight = weigh(value);
        this.weight += entry.weight;
        this.trim();
      },
      () => {
        if (this.values.get(key) === entry) this.delete(key);
      },
    );
    return entry.promise;
  }

  private trim() {
    for (const key of this.values.keys()) {
      if (this.values.size <= this.maxEntries && this.weight <= this.maxWeight)
        break;
      this.delete(key);
    }
  }

  clear(prefix?: string) {
    for (const key of this.values.keys()) {
      if (prefix === undefined || key.startsWith(prefix)) this.delete(key);
    }
  }
}

interface Publication {
  manifest: ReaderManifest;
  epub?: EpubPublication;
  filePath: string;
  signature?: FileSignature;
}

interface SectionText {
  title?: string;
  canonicalText: string;
}

function prefix(sha256: string): string {
  return `${SANITIZER_VERSION}:${JSON.stringify(sha256)}:`;
}

export class PublicationService {
  private readonly publications = new Lru<Publication>(24);
  private readonly sections = new Lru<
    ReaderSectionContent & { toc?: ReaderManifest['toc'] }
  >(64, 96 * 1024 * 1024);
  private readonly sectionTexts = new Lru<SectionText>(256, 32 * 1024 * 1024);

  private getPublication(
    filePath: string,
    kind: PublicationKind,
    sha256: string,
  ): Promise<Publication> {
    const key = prefix(sha256) + kind;
    return this.publications.get(key, async () => {
      if (kind === 'epub') {
        const before = await readFileSignature(filePath);
        if (
          sha256Pattern.test(sha256) &&
          (await hashFileSha256(filePath)) !== sha256
        ) {
          throw new Error('EPUB attachment changed while reading');
        }
        const epub = await parseEpub(filePath);
        const after = await readFileSignature(filePath);
        if (!sameSignature(before, after)) {
          throw new Error('EPUB attachment changed while reading');
        }
        const sections = epub.spine.map(({ index, href, title }) => ({
          index,
          href,
          title,
        }));
        return {
          epub,
          filePath,
          signature: after,
          manifest: {
            kind,
            attachmentSha256: sha256,
            title: epub.metadata.title,
            sectionCount: sections.length,
            sections,
            toc: epub.toc,
          },
        };
      }
      const snapshot = await this.sections.get(
        `${key}:0`,
        async () => {
          const result = await readSnapshot(filePath, sha256);
          return {
            attachmentSha256: sha256,
            sectionIndex: 0,
            href: '',
            title: result.title,
            html: result.html,
            canonicalText: result.canonicalText,
            toc: result.toc,
          };
        },
        sectionWeight,
      );
      // The snapshot manifest and initial section share one read without retaining HTML in the manifest cache.
      const toc = snapshot.toc ?? [];
      return {
        filePath,
        manifest: {
          kind,
          attachmentSha256: sha256,
          title: snapshot.title,
          sectionCount: 1,
          sections: [{ index: 0, href: '', title: snapshot.title }],
          toc,
        },
      };
    });
  }

  private async assertStableEpub(
    filePath: string,
    publication: Publication,
    sha256: string,
  ): Promise<void> {
    if (!publication.signature) return;
    const current = await readFileSignature(filePath);
    if (
      publication.filePath === filePath &&
      sameSignature(publication.signature, current)
    )
      return;
    if (
      sha256Pattern.test(sha256) &&
      (await hashFileSha256(filePath)) !== sha256
    ) {
      throw new Error('EPUB attachment changed while reading');
    }
  }

  async getManifest(
    filePath: string,
    kind: PublicationKind,
    sha256: string,
  ): Promise<ReaderManifest> {
    return (await this.getPublication(filePath, kind, sha256)).manifest;
  }

  async readSection(
    filePath: string,
    kind: PublicationKind,
    sha256: string,
    sectionIndex: number,
  ): Promise<ReaderSectionContent | null> {
    if (
      !Number.isInteger(sectionIndex) ||
      sectionIndex < 0 ||
      (kind === 'snapshot' && sectionIndex !== 0)
    )
      return null;
    const publication = await this.getPublication(filePath, kind, sha256);
    const section = publication.manifest.sections[sectionIndex];
    if (!section) return null;
    const content = await this.sections.get(
      `${prefix(sha256)}${kind}:${sectionIndex}`,
      async () => {
        const epub = publication.epub;
        let result: SanitizedHtmlResult;
        if (epub) {
          await this.assertStableEpub(filePath, publication, sha256);
          result = await renderEpubSection(
            filePath,
            epub,
            epub.spine[sectionIndex],
          );
          await this.assertStableEpub(filePath, publication, sha256);
        } else {
          result = await readSnapshot(filePath, sha256);
        }
        return {
          attachmentSha256: sha256,
          sectionIndex,
          href: section.href,
          title: result.title,
          html: result.html,
          canonicalText: result.canonicalText,
        };
      },
      sectionWeight,
    );
    const { attachmentSha256, href, title, html, canonicalText } = content;
    return { attachmentSha256, sectionIndex, href, title, html, canonicalText };
  }

  async searchDocument(
    filePath: string,
    kind: PublicationKind,
    sha256: string,
    query: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReaderSearchHit[]> {
    const term = query.trim();
    if (!term || options?.signal?.aborted) return [];
    const pattern = new RegExp(
      term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      'giu',
    );
    const publication = await this.getPublication(filePath, kind, sha256);
    if (options?.signal?.aborted) return [];
    if (publication.epub) {
      await this.assertStableEpub(filePath, publication, sha256);
      const baseKey = `${prefix(sha256)}${kind}:`;
      const hits = await searchEpubSections(
        filePath,
        publication.epub,
        pattern,
        MAX_SEARCH_HITS,
        {
          signal: options?.signal,
          getCachedText: async (sectionIndex) => {
            const rendered = this.sections.peek(`${baseKey}${sectionIndex}`);
            if (rendered) {
              const section = await rendered.catch(() => undefined);
              if (section)
                return {
                  title: section.title,
                  canonicalText: section.canonicalText,
                };
            }
            const cached = this.sectionTexts.peek(`${baseKey}${sectionIndex}`);
            return cached ? cached.catch(() => undefined) : undefined;
          },
          onSectionText: (sectionIndex, value) => {
            this.sectionTexts.setValue(
              `${baseKey}${sectionIndex}`,
              value,
              value.canonicalText.length * 2,
            );
          },
        },
      );
      if (options?.signal?.aborted) return [];
      await this.assertStableEpub(filePath, publication, sha256);
      return hits;
    }
    const section = await this.readSection(filePath, kind, sha256, 0);
    if (!section || options?.signal?.aborted) return [];
    const hits: ReaderSearchHit[] = [];
    for (const match of section.canonicalText.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      hits.push({
        sectionIndex: 0,
        sectionTitle: section.title,
        start,
        end,
        excerpt: section.canonicalText.slice(Math.max(0, start - 60), end + 60),
      });
      if (hits.length === MAX_SEARCH_HITS) return hits;
    }
    return hits;
  }

  clearCache(sha256?: string): void {
    const key = sha256 === undefined ? undefined : prefix(sha256);
    this.publications.clear(key);
    this.sections.clear(key);
    this.sectionTexts.clear(key);
  }
}

function sectionWeight(section: ReaderSectionContent): number {
  return (section.html.length + section.canonicalText.length) * 2;
}
