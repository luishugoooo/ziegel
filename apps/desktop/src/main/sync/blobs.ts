import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import {
  type MetaCrdtDoc,
  type PdfIndexPointer,
  projectMetadata,
  type WorkspaceProjection,
} from '@ziegel/sync-core';
import { computeFileSha256, fileInfo, sibling } from '../workspace-files';
import { readIndex } from '../workspace-index-service';
import type { HttpBlobTransferAdapter } from './http-client';
import { syncFileKind } from './projector';
import type { DiskSyncStorage } from './storage';

const compress = promisify(gzip);

export function manifestBlobs(source: MetaCrdtDoc | WorkspaceProjection) {
  const projection = 'entries' in source ? source : projectMetadata(source);
  return projection.entries
    .filter((entry) => entry.kind === 'blob')
    .filter((entry) => syncFileKind(entry.path) === 'blob');
}

export class WorkspaceBlobs {
  private readonly verified = new Set<string>();
  private readonly downloads = new Map<string, Promise<void>>();

  constructor(
    private readonly storage: DiskSyncStorage,
    private readonly remoteId: string,
    private readonly transfer: HttpBlobTransferAdapter,
    private readonly signal: AbortSignal,
  ) {}

  // An optional index must never hold up the workspace outbox. Upload it
  // before making the pointer a dependency of any subsequent CRDT changes.
  async uploadPdfIndex(
    hash: string,
    previous?: string,
  ): Promise<PdfIndexPointer | undefined> {
    const index = await readIndex(this.storage.root, hash);
    if (index?.engine !== 'nosco' || index.extractionStatus === 'failed')
      return;
    this.signal.throwIfAborted();
    const bytes = await compress(JSON.stringify(index));
    const blobId = createHash('sha256').update(bytes).digest('hex');
    if (blobId === previous) return;
    if (!(await this.transfer.head(this.remoteId, blobId, this.signal))) {
      await this.transfer.upload(
        this.remoteId,
        { blobId, sizeBytes: bytes.length },
        new Blob([bytes]).stream(),
        this.signal,
      );
    }
    return {
      blobId,
      schemaVersion: index.version,
      ...(index.noscoVersion ? { noscoVersion: index.noscoVersion } : {}),
    };
  }

  async upload(
    blobIds: readonly string[],
    signal: AbortSignal,
    generation: string,
    onRemaining?: (count: number) => void,
  ) {
    for (const [index, blobId] of blobIds.entries()) {
      onRemaining?.(blobIds.length - index);
      if (await this.storage.hasUploaded(this.remoteId, generation, blobId))
        continue;
      if (!(await this.transfer.head(this.remoteId, blobId, signal))) {
        const path = await this.storage.blobPath(blobId);
        const file = await fileInfo(path);
        if (!file?.isFile())
          throw new Error('A referenced sync blob is unavailable.');
        const body = Readable.toWeb(
          createReadStream(path),
        ) as ReadableStream<Uint8Array>;
        await this.transfer.upload(
          this.remoteId,
          { blobId, sizeBytes: file.size },
          body,
          signal,
        );
      }
      signal.throwIfAborted();
      await this.storage.confirmUpload(this.remoteId, generation, blobId);
    }
    onRemaining?.(0);
  }

  get downloading() {
    return this.downloads.size > 0;
  }

  download(blobId: string) {
    let pending = this.downloads.get(blobId);
    if (!pending) {
      pending = this.cache(blobId)
        .then(() => this.storage.blobAvailable(blobId))
        .finally(() => this.downloads.delete(blobId));
      this.downloads.set(blobId, pending);
    }
    return pending;
  }

  async drain() {
    await Promise.allSettled(this.downloads.values());
  }

  private async cache(blobId: string) {
    const path = await this.storage.blobPath(blobId);
    const info = await fileInfo(path);
    if (info?.isFile()) {
      if (this.verified.has(blobId)) return;
      if ((await computeFileSha256(path)) === blobId) {
        this.verified.add(blobId);
        return;
      }
    }
    await mkdir(dirname(path), { recursive: true });
    const temporary = sibling(path);
    try {
      const body = await this.transfer.download(
        this.remoteId,
        blobId,
        this.signal,
      );
      await pipeline(
        Readable.fromWeb(body),
        createWriteStream(temporary, { flags: 'wx' }),
        { signal: this.signal },
      );
      if ((await computeFileSha256(temporary)) !== blobId)
        throw new Error('Downloaded sync blob failed its SHA-256 check.');
      await rename(temporary, await this.storage.blobPath(blobId));
      this.verified.add(blobId);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
