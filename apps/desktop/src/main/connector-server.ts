import { randomUUID, timingSafeEqual } from 'node:crypto';
import { renameSync, rmSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ConnectorAttachmentUploadResponse,
  ConnectorImportPayload,
  ConnectorImportResponse,
  ConnectorMatchRequest,
  ConnectorStatusResponse,
} from '@ziegel/shared';
import { hasPdfHeader, maxPdfBytes, pdfHeaderBytes } from './pdf-header';
import type { ProjectManager } from './project-manager';
import { MAX_SNAPSHOT_BYTES } from './publications';

const uploadTtl = 5 * 60 * 1000;
const maxBodyBytes = 512 * 1024;
const allowedOrigin =
  /^(?:(?:chrome|moz)-extension:\/\/[a-z0-9-]+|https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)$/i;
const validTypes = new Set([
  'article',
  'inproceedings',
  'book',
  'incollection',
  'phdthesis',
  'mastersthesis',
  'techreport',
  'preprint',
  'webpage',
  'misc',
]);
const sourceStrings = [
  'year',
  'venue',
  'volume',
  'issue',
  'pages',
  'publisher',
  'doi',
  'arxivId',
  'pmid',
  'pmcid',
  'isbn',
  'url',
  'abstract',
];

class RequestError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalStrings(
  value: Record<string, unknown>,
  keys: string[],
): boolean {
  return keys.every(
    (key) => value[key] === undefined || typeof value[key] === 'string',
  );
}

function validImport(value: unknown): value is ConnectorImportPayload {
  if (
    !record(value) ||
    !record(value.source) ||
    !optionalStrings(value, [
      'projectId',
      'collectionId',
      'targetSourceId',
      'pendingJobId',
      'pdfUrl',
      'attachmentUploadId',
      'pageUrl',
    ]) ||
    (value.attachmentKind !== undefined &&
      value.attachmentKind !== 'pdf' &&
      value.attachmentKind !== 'snapshot') ||
    (value.isDirectPdf !== undefined &&
      typeof value.isDirectPdf !== 'boolean') ||
    (value.pdfFallbackUrls !== undefined &&
      (!Array.isArray(value.pdfFallbackUrls) ||
        value.pdfFallbackUrls.length > 16 ||
        value.pdfFallbackUrls.some((url) => typeof url !== 'string')))
  )
    return false;
  const { source } = value;
  if (
    typeof source.title !== 'string' ||
    !source.title.trim() ||
    !optionalStrings(source, sourceStrings)
  )
    return false;
  if (
    source.type !== undefined &&
    (typeof source.type !== 'string' || !validTypes.has(source.type))
  )
    return false;
  for (const list of [source.tags, source.collectionIds]) {
    if (
      list !== undefined &&
      (!Array.isArray(list) || list.some((entry) => typeof entry !== 'string'))
    )
      return false;
  }
  return (
    source.authors === undefined ||
    (Array.isArray(source.authors) &&
      source.authors.every(
        (author) =>
          record(author) &&
          typeof author.last === 'string' &&
          optionalStrings(author, ['first', 'literal']),
      ))
  );
}

function validMatch(value: unknown): value is ConnectorMatchRequest {
  if (
    !record(value) ||
    !record(value.source) ||
    !optionalStrings(value, ['projectId', 'pageUrl'])
  )
    return false;
  const { source } = value;
  if (
    typeof source.title !== 'string' ||
    !source.title.trim() ||
    !optionalStrings(source, sourceStrings)
  )
    return false;
  return (
    source.authors === undefined ||
    (Array.isArray(source.authors) &&
      source.authors.every(
        (author) =>
          record(author) &&
          typeof author.last === 'string' &&
          optionalStrings(author, ['first', 'literal']),
      ))
  );
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  if (
    request.headers['content-type']?.split(';')[0].trim().toLowerCase() !==
    'application/json'
  ) {
    throw new RequestError(415, 'Send an application/json request.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes)
      throw new RequestError(413, 'Request payload is too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'Invalid JSON.');
  }
}

async function readImport(
  request: IncomingMessage,
): Promise<ConnectorImportPayload> {
  const payload = await readJsonBody(request);
  if (!validImport(payload))
    throw new RequestError(400, 'Invalid import payload.');
  return payload;
}

async function readMatch(
  request: IncomingMessage,
): Promise<ConnectorMatchRequest> {
  const payload = await readJsonBody(request);
  if (!validMatch(payload))
    throw new RequestError(400, 'Invalid match payload.');
  return payload;
}

function tokenMatches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

interface ConnectorServerOptions {
  port?: number;
  version: string;
  authToken: string;
  onError?: (error: Error) => void;
}

export class ConnectorServer {
  private readonly server;
  private starting?: Promise<boolean>;
  private stopping?: Promise<void>;
  private readonly uploads = new Map<
    string,
    {
      path: string;
      kind: 'pdf' | 'snapshot';
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly incomingUploads = new Set<string>();

  constructor(
    private readonly manager: ProjectManager,
    private readonly options: ConnectorServerOptions,
  ) {
    this.server = createServer(
      {
        requestTimeout: 15_000,
        headersTimeout: 10_000,
        keepAliveTimeout: 2000,
      },
      (request, response) => {
        void this.handle(request, response).catch((error: unknown) => {
          request.resume();
          if (!response.headersSent) {
            const status = error instanceof RequestError ? error.status : 500;
            const message =
              error instanceof RequestError
                ? error.message
                : 'Connector request failed.';
            send(response, status, { ok: false, error: message });
            if (status === 500 && error instanceof Error)
              this.options.onError?.(error);
          } else {
            response.destroy();
          }
        });
      },
    );
    this.server.on('error', (error) => this.options.onError?.(error));
  }

  get port(): number | undefined {
    return (this.server.address() as AddressInfo | null)?.port;
  }

  async start(): Promise<boolean> {
    if (this.stopping) await this.stopping;
    if (this.server.listening) return true;
    this.starting ??= new Promise<boolean>((done) => {
      const failed = () => {
        this.server.off('listening', ready);
        done(false);
      };
      const ready = () => {
        this.server.off('error', failed);
        done(true);
      };
      this.server.once('error', failed);
      this.server.once('listening', ready);
      this.server.listen(this.options.port ?? 24816, '127.0.0.1');
    }).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  async stop(): Promise<void> {
    if (this.starting) await this.starting;
    if (this.stopping) return this.stopping;
    if (!this.server.listening) {
      this.clearUploads();
      return;
    }
    this.stopping = new Promise<void>((done, reject) => {
      this.server.close((error) => (error ? reject(error) : done()));
      this.server.closeAllConnections();
      this.clearUploads();
    }).finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  closeNow(): void {
    if (this.server.listening) {
      this.server.close();
      this.server.closeAllConnections();
    }
    this.clearUploads();
  }

  private clearUploads() {
    for (const { path, timer } of this.uploads.values()) {
      clearTimeout(timer);
      this.incomingUploads.add(path);
    }
    this.uploads.clear();
    for (const path of this.incomingUploads) {
      try {
        rmSync(path, { force: true });
      } catch (error) {
        (this.options.onError ?? console.warn)(error as Error);
      }
    }
    this.incomingUploads.clear();
  }

  private async uploadAttachment(
    request: IncomingMessage,
    kind: 'pdf' | 'snapshot',
  ): Promise<ConnectorAttachmentUploadResponse> {
    const mime = request.headers['content-type']
      ?.split(';')[0]
      .trim()
      .toLowerCase();
    const isPdf = kind === 'pdf';
    const maxBytes = isPdf ? maxPdfBytes : MAX_SNAPSHOT_BYTES;
    if (isPdf) {
      if (mime !== 'application/pdf' && mime !== 'application/octet-stream')
        throw new RequestError(
          415,
          'Send an application/pdf or application/octet-stream request.',
        );
    } else if (mime !== 'text/html' && mime !== 'application/octet-stream') {
      throw new RequestError(
        415,
        'Send a text/html or application/octet-stream request.',
      );
    }
    if (Number(request.headers['content-length']) > maxBytes)
      throw new RequestError(
        413,
        isPdf
          ? 'PDF exceeds the 100 MiB limit.'
          : 'Webpage snapshot exceeds the 30 MiB limit.',
      );
    const uploadId = randomUUID();
    const extension = isPdf ? '.pdf' : '.html';
    const path = join(tmpdir(), `ziegel-connector-${uploadId}${extension}`);
    const temporary = `${path}.part`;
    this.incomingUploads.add(temporary);
    let bytes = 0;
    let prefix = Buffer.alloc(0);
    let verified = !isPdf;
    try {
      const file = await open(temporary, 'wx', 0o600);
      try {
        for await (const chunk of request.iterator({
          destroyOnReturn: false,
        })) {
          bytes += chunk.length;
          if (bytes > maxBytes)
            throw new RequestError(
              413,
              isPdf
                ? 'PDF exceeds the 100 MiB limit.'
                : 'Webpage snapshot exceeds the 30 MiB limit.',
            );
          if (isPdf && !verified) {
            prefix = Buffer.concat([
              prefix,
              chunk.subarray(0, pdfHeaderBytes - prefix.length),
            ]);
            verified = hasPdfHeader(prefix);
            if (!verified && prefix.length === pdfHeaderBytes)
              throw new RequestError(
                422,
                'The upload does not contain a PDF header.',
              );
          }
          if (!isPdf && chunk.includes(0)) {
            throw new RequestError(
              422,
              'The webpage snapshot contains binary data.',
            );
          }
          await file.writeFile(chunk);
        }
        if (isPdf && !verified)
          throw new RequestError(
            422,
            'The upload does not contain a PDF header.',
          );
        if (!isPdf && bytes === 0)
          throw new RequestError(422, 'The webpage snapshot is empty.');
      } finally {
        await file.close();
      }
      if (!this.incomingUploads.has(temporary))
        throw new RequestError(503, 'The connector has stopped.');
      renameSync(temporary, path);
      const timer = setTimeout(() => {
        this.uploads.delete(uploadId);
        void rm(path, { force: true }).catch(
          this.options.onError ?? console.warn,
        );
      }, uploadTtl);
      timer.unref();
      this.uploads.set(uploadId, { path, kind, timer });
      return { ok: true, uploadId, kind, bytes };
    } finally {
      this.incomingUploads.delete(temporary);
      await rm(temporary, { force: true });
    }
  }

  status(): Promise<ConnectorStatusResponse> {
    return this.manager.getConnectorStatus(
      this.options.version,
      this.server.listening,
    );
  }

  private isAuthorized(request: IncomingMessage): boolean {
    const expected = this.options.authToken;
    if (!expected) return false;
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) return false;
    return tokenMatches(expected, header.slice('Bearer '.length).trim());
  }

  private requireAuthorized(request: IncomingMessage): void {
    if (!this.isAuthorized(request)) {
      throw new RequestError(
        401,
        'Connector pairing token is missing or invalid.',
      );
    }
  }

  private async streamPdfToTempFile(request: IncomingMessage): Promise<string> {
    const mime = request.headers['content-type']
      ?.split(';')[0]
      .trim()
      .toLowerCase();
    if (mime !== 'application/pdf' && mime !== 'application/octet-stream')
      throw new RequestError(
        415,
        'Send an application/pdf or application/octet-stream request.',
      );
    if (Number(request.headers['content-length']) > maxPdfBytes)
      throw new RequestError(413, 'PDF exceeds the 100 MiB limit.');
    const path = join(tmpdir(), `ziegel-connector-job-${randomUUID()}.pdf`);
    this.incomingUploads.add(path);
    let bytes = 0;
    let prefix = Buffer.alloc(0);
    let verified = false;
    try {
      const file = await open(path, 'wx', 0o600);
      try {
        for await (const chunk of request.iterator({
          destroyOnReturn: false,
        })) {
          bytes += chunk.length;
          if (bytes > maxPdfBytes)
            throw new RequestError(413, 'PDF exceeds the 100 MiB limit.');
          if (!verified) {
            prefix = Buffer.concat([
              prefix,
              chunk.subarray(0, pdfHeaderBytes - prefix.length),
            ]);
            verified = hasPdfHeader(prefix);
            if (!verified && prefix.length === pdfHeaderBytes)
              throw new RequestError(
                422,
                'The upload does not contain a PDF header.',
              );
          }
          await file.writeFile(chunk);
        }
        if (!verified)
          throw new RequestError(
            422,
            'The upload does not contain a PDF header.',
          );
      } finally {
        await file.close();
      }
      return path;
    } catch (error) {
      this.incomingUploads.delete(path);
      await rm(path, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    const { origin, host } = request.headers;
    if (!host || !/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(host)) {
      throw new RequestError(403, 'Connector host is not allowed.');
    }
    response.setHeader('Vary', 'Origin');
    if (origin) {
      if (!allowedOrigin.test(origin))
        throw new RequestError(403, 'Connector origin is not allowed.');
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      response.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization',
      );
      response.setHeader('Access-Control-Allow-Private-Network', 'true');
    }

    const pathname = request.url?.split('?')[0];
    const uploadMatch = pathname?.match(
      /^\/api\/attachment-uploads\/(pdf|snapshot)$/,
    );
    const jobAttachMatch = pathname?.match(
      /^\/api\/jobs\/([a-z0-9-]+)\/attach-pdf$/i,
    );
    if (request.method === 'OPTIONS') {
      response.writeHead(204).end();
    } else if (request.method === 'GET' && pathname === '/api/status') {
      if (!this.isAuthorized(request)) {
        send(response, 200, {
          ok: this.server.listening,
          app: 'ziegel',
          version: this.options.version,
          authRequired: true,
          authenticated: false,
          projects: [],
        } satisfies ConnectorStatusResponse);
      } else {
        const current = await this.status();
        send(response, 200, {
          ...current,
          authRequired: true,
          authenticated: true,
        });
      }
    } else if (request.method === 'GET' && pathname === '/api/projects') {
      this.requireAuthorized(request);
      send(response, 200, (await this.status()).projects);
    } else if (request.method === 'POST' && pathname === '/api/match') {
      this.requireAuthorized(request);
      const payload = await readMatch(request);
      send(response, 200, await this.manager.matchConnectorSource(payload));
    } else if (request.method === 'POST' && uploadMatch) {
      this.requireAuthorized(request);
      send(
        response,
        201,
        await this.uploadAttachment(
          request,
          uploadMatch[1] as 'pdf' | 'snapshot',
        ),
      );
    } else if (request.method === 'POST' && jobAttachMatch) {
      this.requireAuthorized(request);
      const jobId = jobAttachMatch[1];
      const tempPath = await this.streamPdfToTempFile(request);
      try {
        const attached = await this.manager
          .attachPdfToPendingJob(jobId, tempPath)
          .catch((error: unknown) => {
            throw new RequestError(
              400,
              error instanceof Error ? error.message : 'PDF attachment failed.',
            );
          });
        const body: ConnectorImportResponse = { ok: true, ...attached };
        send(response, 200, body);
      } finally {
        this.incomingUploads.delete(tempPath);
        await rm(tempPath, { force: true }).catch(
          this.options.onError ?? console.warn,
        );
      }
    } else if (request.method === 'POST' && pathname === '/api/import') {
      this.requireAuthorized(request);
      const payload = await readImport(request);
      const upload = payload.attachmentUploadId
        ? this.uploads.get(payload.attachmentUploadId)
        : undefined;
      if (payload.attachmentUploadId && !upload) {
        throw new RequestError(
          400,
          'The attachment upload has expired or was already used.',
        );
      }
      if (
        upload &&
        payload.attachmentKind &&
        payload.attachmentKind !== upload.kind
      ) {
        throw new RequestError(
          400,
          'Attachment kind does not match the uploaded file.',
        );
      }
      if (upload && payload.attachmentUploadId) {
        this.uploads.delete(payload.attachmentUploadId);
        clearTimeout(upload.timer);
        this.incomingUploads.add(upload.path);
      }
      const imported = await this.manager
        .importSource(
          payload,
          upload ? { path: upload.path, kind: upload.kind } : undefined,
        )
        .catch((error: unknown) => {
          throw new RequestError(
            400,
            error instanceof Error ? error.message : 'Import failed.',
          );
        })
        .finally(async () => {
          if (upload) {
            this.incomingUploads.delete(upload.path);
            await rm(upload.path, { force: true }).catch(
              this.options.onError ?? console.warn,
            );
          }
        });
      const body: ConnectorImportResponse = { ok: true, ...imported };
      send(response, 201, body);
    } else {
      throw new RequestError(404, 'Connector endpoint not found.');
    }
  }
}
