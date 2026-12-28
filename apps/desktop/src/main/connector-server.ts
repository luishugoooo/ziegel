import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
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
import {
  extendedTextFields,
  isSmartCollection,
  isSourceAuthor,
  LOCAL_READ_KEY,
  optionalSourceTextFields,
  parseZiegelUrl,
  type SourceLink,
  sourceTypeLabels,
} from '@ziegel/shared';
import type {
  HighlightInput,
  HighlightUpdateFields,
  SourceInput,
  SourceUpdateFields,
} from '../shared/ipc';
import { createPdfStreamValidator, maxPdfBytes } from './pdf-header';
import { MAX_SNAPSHOT_BYTES } from './publications';
import { atomicWrite } from './workspace-files';
import type { WorkspaceManager } from './workspace-manager';

const uploadTtl = 5 * 60 * 1000;
const maxBodyBytes = 512 * 1024;
const maxCliBodyBytes = 4 * 1024 * 1024;
const allowedOrigin =
  /^(?:(?:chrome|moz)-extension:\/\/[a-z0-9-]+|https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)$/i;
const validTypes = new Set(Object.keys(sourceTypeLabels));
const sourceStrings = [
  ...extendedTextFields,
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
  'openAlexId',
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

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString)
  );
}

function validateCliBulkAction(
  action: unknown,
): Parameters<WorkspaceManager['bulkSources']>[1] {
  if (!record(action) || typeof action.kind !== 'string') {
    throw new RequestError(400, 'A bulk library action is required.');
  }
  switch (action.kind) {
    case 'tags':
      if (
        !isNonEmptyStringArray(action.ids) ||
        !Array.isArray(action.add) ||
        !action.add.every(isNonEmptyString) ||
        !Array.isArray(action.remove) ||
        !action.remove.every(isNonEmptyString) ||
        action.add.length + action.remove.length === 0
      ) {
        throw new RequestError(
          400,
          'Provide non-empty source ids and tags to add or remove.',
        );
      }
      return {
        kind: 'tags',
        ids: action.ids,
        add: action.add,
        remove: action.remove,
      };
    case 'tag':
    case 'collection':
      if (
        !isNonEmptyStringArray(action.ids) ||
        !isNonEmptyString(action.value) ||
        typeof action.remove !== 'boolean'
      ) {
        throw new RequestError(
          400,
          `Invalid bulk ${action.kind} action payload.`,
        );
      }
      return {
        kind: action.kind,
        ids: action.ids,
        value: action.value,
        remove: action.remove,
      };
    case 'read':
      if (
        !isNonEmptyStringArray(action.ids) ||
        typeof action.read !== 'boolean'
      ) {
        throw new RequestError(400, 'Invalid bulk read action payload.');
      }
      return {
        kind: 'read',
        ids: action.ids,
        read: action.read,
      };
    case 'delete':
      if (!isNonEmptyStringArray(action.ids)) {
        throw new RequestError(400, 'Invalid bulk delete action payload.');
      }
      return {
        kind: 'delete',
        ids: action.ids,
      };
    case 'renameTag':
      if (
        !isNonEmptyString(action.tag) ||
        (action.replacement !== null && !isNonEmptyString(action.replacement))
      ) {
        throw new RequestError(400, 'Invalid renameTag action payload.');
      }
      return {
        kind: 'renameTag',
        tag: action.tag,
        replacement: action.replacement,
      };
    case 'saveFilter':
      if (!isSmartCollection(action.filter)) {
        throw new RequestError(400, 'Invalid smart collection filter payload.');
      }
      return {
        kind: 'saveFilter',
        filter: action.filter,
      };
    case 'deleteFilter':
      if (!isNonEmptyString(action.id)) {
        throw new RequestError(400, 'Invalid deleteFilter action payload.');
      }
      return {
        kind: 'deleteFilter',
        id: action.id,
      };
    default:
      throw new RequestError(400, `Unsupported bulk action: ${action.kind}`);
  }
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
      'workspaceId',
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
  return isValidConnectorSource(value.source);
}

function isValidConnectorSource(source: Record<string, unknown>): boolean {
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
  return [source.authors, source.editors, source.translators].every(
    (list) =>
      list === undefined || (Array.isArray(list) && list.every(isSourceAuthor)),
  );
}

function validMatch(value: unknown): value is ConnectorMatchRequest {
  if (
    !record(value) ||
    !record(value.source) ||
    !optionalStrings(value, ['workspaceId', 'pageUrl'])
  )
    return false;
  return isValidConnectorSource(value.source);
}

async function readJsonBody(
  request: IncomingMessage,
  limit = maxBodyBytes,
): Promise<unknown> {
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
    if (size > limit)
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
    'X-Ziegel-Connector': '1',
  });
  response.end(JSON.stringify(body));
}

interface ConnectorServerOptions {
  port?: number;
  runtimeFilePath?: string;
  version: string;
  authToken: string;
  cliAuthToken?: string;
  getReadActor?: () => Promise<string>;
  getHighlightAuthor?: () => Promise<{ id: string; name: string } | undefined>;
  onOpenSource?: (source: SourceLink) => void;
  onError?: (error: Error) => void;
}

export class ConnectorServer {
  private readonly server;
  private readonly cliTokenValue: string;
  private starting?: Promise<boolean>;
  private stopping?: Promise<void>;
  private readonly uploads = new Map<
    string,
    {
      path: string;
      kind: 'pdf' | 'snapshot';
      scope: 'connector' | 'cli';
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly incomingUploads = new Set<string>();

  constructor(
    private readonly manager: WorkspaceManager,
    private readonly options: ConnectorServerOptions,
  ) {
    this.cliTokenValue =
      options.cliAuthToken?.trim() || randomBytes(24).toString('base64url');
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

  get cliAuthToken(): string {
    return this.cliTokenValue;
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
    const started = await this.starting;
    if (started && this.options.runtimeFilePath && this.port) {
      await atomicWrite(
        this.options.runtimeFilePath,
        `${JSON.stringify(
          {
            port: this.port,
            pid: process.pid,
            token: this.cliTokenValue,
            version: this.options.version,
            startedAt: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
        0o600,
      ).catch((error: unknown) => {
        if (error instanceof Error) this.options.onError?.(error);
      });
    }
    return started;
  }

  async stop(): Promise<void> {
    if (this.starting) await this.starting;
    if (this.stopping) return this.stopping;
    if (this.options.runtimeFilePath) {
      await rm(this.options.runtimeFilePath, { force: true }).catch(() => {});
    }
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
    if (this.options.runtimeFilePath) {
      try {
        rmSync(this.options.runtimeFilePath, { force: true });
      } catch {
        // Ignore cleanup errors during shutdown.
      }
    }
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
    scope: 'connector' | 'cli' = 'connector',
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
    try {
      const file = await open(temporary, 'wx', 0o600);
      try {
        const chunks = request.iterator({ destroyOnReturn: false });
        const bounded = async function* () {
          for await (const chunk of chunks) {
            bytes += chunk.length;
            if (bytes > maxBytes)
              throw new RequestError(
                413,
                isPdf
                  ? 'PDF exceeds the 100 MiB limit.'
                  : 'Webpage snapshot exceeds the 30 MiB limit.',
              );
            yield chunk as Buffer;
          }
        };
        const data = isPdf
          ? createPdfStreamValidator(maxBytes)(bounded())
          : bounded();
        for await (const chunk of data) {
          if (!isPdf && chunk.includes(0)) {
            throw new RequestError(
              422,
              'The webpage snapshot contains binary data.',
            );
          }
          await file.writeFile(chunk);
        }
        if (!isPdf && bytes === 0)
          throw new RequestError(422, 'The webpage snapshot is empty.');
      } catch (error) {
        if (
          isPdf &&
          error instanceof Error &&
          error.message === 'The download does not contain a PDF header.'
        ) {
          throw new RequestError(
            422,
            'The upload does not contain a PDF header.',
          );
        }
        throw error;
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
      this.uploads.set(uploadId, { path, kind, scope, timer });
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

  private isCliAuthorized(request: IncomingMessage): boolean {
    const expected = this.cliTokenValue;
    if (!expected) return false;
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) return false;
    return tokenMatches(expected, header.slice('Bearer '.length).trim());
  }

  private requireCliAuthorized(request: IncomingMessage): void {
    if (!this.isCliAuthorized(request)) {
      throw new RequestError(401, 'CLI bridge token is missing or invalid.');
    }
  }

  private async resolveReadActor(): Promise<string> {
    if (this.options.getReadActor) {
      return this.options.getReadActor();
    }
    return LOCAL_READ_KEY;
  }

  private async resolveSnapshotReadActor(): Promise<string | null> {
    if (!this.options.getReadActor) return LOCAL_READ_KEY;
    try {
      return await this.options.getReadActor();
    } catch {
      const author = await this.options
        .getHighlightAuthor?.()
        .catch(() => undefined);
      return author?.id ?? null;
    }
  }

  private async requireActiveCliWorkspace(
    workspaceId: unknown,
  ): Promise<string> {
    if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
      throw new RequestError(400, 'A workspaceId is required.');
    }
    const active = await this.manager.getActiveWorkspaceReadonly();
    if (!active) {
      throw new RequestError(409, 'No workspace is currently open in Ziegel.');
    }
    if (active.workspaceId !== workspaceId) {
      throw new RequestError(
        409,
        'The active workspace in Ziegel does not match the requested workspace.',
      );
    }
    return active.workspaceId;
  }

  private async runCliAction<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error: unknown) {
      if (error instanceof RequestError) throw error;
      if (
        error instanceof Error &&
        (error.message === 'The active workspace has changed.' ||
          error.message === 'The active workspace changed.' ||
          error.message === 'Open a workspace first.')
      ) {
        throw new RequestError(409, error.message);
      }
      throw new RequestError(
        400,
        error instanceof Error ? error.message : 'CLI request failed.',
      );
    }
  }

  private async handleCli(
    method: string | undefined,
    pathname: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<boolean> {
    if (!pathname.startsWith('/api/cli/')) return false;
    if (request.headers.origin) {
      throw new RequestError(
        403,
        'Browser origins are not allowed on CLI bridge endpoints.',
      );
    }
    this.requireCliAuthorized(request);

    if (method === 'GET' && pathname === '/api/cli/workspace') {
      const workspace = await this.manager.getActiveWorkspace();
      const readActor = workspace
        ? await this.resolveSnapshotReadActor()
        : null;
      send(response, 200, {
        ok: true,
        app: 'ziegel',
        version: this.options.version,
        workspace: workspace ? { ...workspace, readActor } : null,
      });
      return true;
    }

    if (method !== 'POST') {
      throw new RequestError(405, 'Method not allowed.');
    }

    if (pathname === '/api/cli/attachment-uploads/pdf') {
      send(response, 201, await this.uploadAttachment(request, 'pdf', 'cli'));
      return true;
    }

    const body = await readJsonBody(request, maxCliBodyBytes);
    if (!record(body)) throw new RequestError(400, 'Invalid JSON object.');

    if (
      pathname === '/api/cli/sources/add' ||
      pathname === '/api/cli/sources/attach'
    ) {
      const workspaceId = await this.requireActiveCliWorkspace(
        body.workspaceId,
      );
      const upload =
        typeof body.uploadId === 'string'
          ? this.uploads.get(body.uploadId)
          : undefined;
      if (
        body.uploadId !== undefined &&
        (upload?.kind !== 'pdf' || upload.scope !== 'cli')
      )
        throw new RequestError(400, 'Expected an unused PDF upload.');
      if (upload) {
        this.uploads.delete(body.uploadId as string);
        clearTimeout(upload.timer);
      }
      try {
        const pdfName = body.pdfName;
        if (
          pdfName !== undefined &&
          (typeof pdfName !== 'string' ||
            !pdfName.trim() ||
            /[/\\\0]/.test(pdfName))
        )
          throw new RequestError(400, 'Expected a PDF filename.');
        if (pathname.endsWith('/attach')) {
          const id = body.sourceId;
          if (!upload || typeof id !== 'string')
            throw new RequestError(400, 'Provide a sourceId and PDF upload.');
          const source = await this.runCliAction(() =>
            this.manager.attachFiles(id, [upload.path], workspaceId, pdfName),
          );
          send(response, 201, { ok: true, source });
        } else {
          if (
            !Array.isArray(body.sources) ||
            !body.sources.length ||
            !body.sources.every(
              (s) =>
                record(s) &&
                isValidConnectorSource(s) &&
                typeof s.citekey === 'string',
            )
          )
            throw new RequestError(
              400,
              'Provide valid source metadata and citation keys.',
            );
          const inputs = body.sources as Array<
            SourceInput & { citekey: string }
          >;
          const sources = await this.runCliAction(() =>
            this.manager.addCliSources(
              workspaceId,
              inputs,
              upload?.path,
              pdfName,
            ),
          );
          send(response, 201, { ok: true, sources });
        }
      } finally {
        if (upload)
          await rm(upload.path, { force: true }).catch(() => undefined);
      }
      return true;
    }

    if (pathname === '/api/cli/sources/update') {
      const workspaceId = await this.requireActiveCliWorkspace(
        body.workspaceId,
      );
      if (typeof body.sourceId !== 'string' || !body.sourceId.trim()) {
        throw new RequestError(400, 'A sourceId is required.');
      }
      const sourceId = body.sourceId;
      const changes = record(body.changes)
        ? (body.changes as SourceUpdateFields)
        : undefined;
      const read = typeof body.read === 'boolean' ? body.read : undefined;
      if (!changes && read === undefined) {
        throw new RequestError(400, 'Provide source changes or a read state.');
      }
      if (changes) {
        for (const key of optionalSourceTextFields)
          if (changes[key] === '') changes[key] = undefined;
      }
      const source = await this.runCliAction(async () => {
        const readerKey =
          read !== undefined ? await this.resolveReadActor() : LOCAL_READ_KEY;
        return this.manager.updateSource(sourceId, changes ?? {}, {
          workspaceId,
          read,
          readerKey,
        });
      });
      send(response, 200, { ok: true, source });
      return true;
    }

    if (pathname === '/api/cli/sources/bulk') {
      const workspaceId = await this.requireActiveCliWorkspace(
        body.workspaceId,
      );
      const action = validateCliBulkAction(body.action);
      const updated = await this.runCliAction(async () => {
        const reader =
          action.kind === 'read' ? await this.resolveReadActor() : undefined;
        return this.manager.bulkSources(workspaceId, action, reader);
      });
      send(response, 200, { ok: true, updated });
      return true;
    }

    if (pathname === '/api/cli/highlights/add') {
      const workspaceId = await this.requireActiveCliWorkspace(
        body.workspaceId,
      );
      if (
        typeof body.sourceId !== 'string' ||
        !body.sourceId.trim() ||
        !record(body.input)
      ) {
        throw new RequestError(
          400,
          'sourceId and highlight input are required.',
        );
      }
      const sourceId = body.sourceId;
      const rawInput = body.input as unknown as HighlightInput;
      const highlight = await this.runCliAction(async () => {
        const author = await this.options.getHighlightAuthor?.();
        const { author: _ignored, ...rest } = rawInput;
        const input: HighlightInput = author ? { ...rest, author } : rest;
        return this.manager.addHighlight(
          sourceId,
          input,
          undefined,
          workspaceId,
        );
      });
      send(response, 201, { ok: true, highlight });
      return true;
    }

    if (pathname === '/api/cli/highlights/update') {
      const workspaceId = await this.requireActiveCliWorkspace(
        body.workspaceId,
      );
      if (
        typeof body.sourceId !== 'string' ||
        !body.sourceId.trim() ||
        typeof body.highlightId !== 'string' ||
        !body.highlightId.trim() ||
        !record(body.changes)
      ) {
        throw new RequestError(
          400,
          'sourceId, highlightId, and changes are required.',
        );
      }
      const sourceId = body.sourceId;
      const highlightId = body.highlightId;
      if (body.changes.annotation === null) body.changes.annotation = undefined;
      const highlight = await this.runCliAction(() =>
        this.manager.updateHighlight(
          sourceId,
          highlightId,
          body.changes as unknown as HighlightUpdateFields,
          workspaceId,
        ),
      );
      send(response, 200, { ok: true, highlight });
      return true;
    }

    if (pathname === '/api/cli/highlights/delete') {
      const workspaceId = await this.requireActiveCliWorkspace(
        body.workspaceId,
      );
      if (
        typeof body.sourceId !== 'string' ||
        !body.sourceId.trim() ||
        typeof body.highlightId !== 'string' ||
        !body.highlightId.trim()
      ) {
        throw new RequestError(400, 'sourceId and highlightId are required.');
      }
      const sourceId = body.sourceId;
      const highlightId = body.highlightId;
      await this.runCliAction(() =>
        this.manager.deleteHighlight(sourceId, highlightId, workspaceId),
      );
      send(response, 200, { ok: true });
      return true;
    }

    if (/^\/api\/cli\/collections\/(create|update|delete)$/.test(pathname)) {
      const workspaceId = await this.requireActiveCliWorkspace(
        body.workspaceId,
      );
      const notes = body.notes === true;
      const id = body.id;
      const name = body.name;
      const parentId = body.parentId;
      if (name !== undefined && (typeof name !== 'string' || !name.trim()))
        throw new RequestError(400, 'Invalid collection name.');
      if (parentId != null && typeof parentId !== 'string')
        throw new RequestError(400, 'Invalid collection parent.');
      if (pathname.endsWith('/create')) {
        if (!name)
          throw new RequestError(400, 'A collection name is required.');
        const collection = await this.runCliAction(() =>
          notes
            ? this.manager.addNoteCollection({ name, parentId }, workspaceId)
            : this.manager.addCollection({ name, parentId }, workspaceId),
        );
        send(response, 201, { ok: true, collection });
      } else {
        if (typeof id !== 'string' || !id)
          throw new RequestError(400, 'Provide a collection ID.');
        if (pathname.endsWith('/delete')) {
          await this.runCliAction(() =>
            notes
              ? this.manager.deleteNoteCollection(id, workspaceId)
              : this.manager.deleteCollection(id, workspaceId),
          );
          send(response, 200, { ok: true });
        } else {
          const collection = await this.runCliAction(() =>
            notes
              ? this.manager.updateNoteCollection(
                  id,
                  { name, parentId },
                  workspaceId,
                )
              : this.manager.updateCollection(
                  id,
                  { name, parentId },
                  workspaceId,
                ),
          );
          send(response, 200, { ok: true, collection });
        }
      }
      return true;
    }

    if (pathname === '/api/cli/notes/collections') {
      const workspaceId = await this.requireActiveCliWorkspace(
        body.workspaceId,
      );
      const { path, collectionIds } = body;
      if (
        typeof path !== 'string' ||
        !Array.isArray(collectionIds) ||
        !collectionIds.every((id) => typeof id === 'string')
      )
        throw new RequestError(400, 'Provide a note path and collection IDs.');
      const note = await this.runCliAction(() =>
        this.manager.updateNoteCollections(path, collectionIds, workspaceId),
      );
      send(response, 200, { ok: true, note });
      return true;
    }

    if (pathname === '/api/cli/notes/read') {
      const workspaceId = await this.requireActiveCliWorkspace(
        body.workspaceId,
      );
      if (typeof body.path !== 'string' || !body.path.trim()) {
        throw new RequestError(400, 'A note path is required.');
      }
      const notePath = body.path;
      const content = await this.runCliAction(() =>
        this.manager.readNote(notePath, workspaceId),
      );
      send(response, 200, { ok: true, path: notePath, content });
      return true;
    }

    if (pathname === '/api/cli/notes/create') {
      const workspaceId = await this.requireActiveCliWorkspace(
        body.workspaceId,
      );
      if (typeof body.path !== 'string' || !body.path.trim()) {
        throw new RequestError(400, 'A note path is required.');
      }
      const notePath = body.path;
      const content = typeof body.content === 'string' ? body.content : '';
      const collectionId =
        typeof body.collectionId === 'string' ? body.collectionId : undefined;
      const note = await this.runCliAction(() =>
        this.manager.createNote(notePath, content, collectionId, workspaceId),
      );
      send(response, 201, { ok: true, note });
      return true;
    }

    if (pathname === '/api/cli/notes/write') {
      const workspaceId = await this.requireActiveCliWorkspace(
        body.workspaceId,
      );
      if (
        typeof body.path !== 'string' ||
        !body.path.trim() ||
        typeof body.content !== 'string'
      ) {
        throw new RequestError(400, 'A note path and content are required.');
      }
      const notePath = body.path;
      const content = body.content;
      const note = await this.runCliAction(() =>
        this.manager.writeNote(notePath, content, workspaceId),
      );
      send(response, 200, { ok: true, note });
      return true;
    }

    if (pathname === '/api/cli/notes/append') {
      const workspaceId = await this.requireActiveCliWorkspace(
        body.workspaceId,
      );
      if (
        typeof body.path !== 'string' ||
        !body.path.trim() ||
        typeof body.content !== 'string' ||
        !body.content.trim()
      ) {
        throw new RequestError(
          400,
          'A note path and non-empty content to append are required.',
        );
      }
      const notePath = body.path;
      const content = body.content;
      const note = await this.runCliAction(() =>
        this.manager.appendNote(notePath, content, workspaceId),
      );
      send(response, 200, { ok: true, note });
      return true;
    }

    if (pathname === '/api/cli/bib') {
      const workspaceId = await this.requireActiveCliWorkspace(
        body.workspaceId,
      );
      const bibtex = await this.runCliAction(() =>
        this.manager.deriveBibliography(workspaceId),
      );
      send(response, 200, { ok: true, bibtex });
      return true;
    }

    throw new RequestError(404, 'CLI bridge endpoint not found.');
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    const { origin, host } = request.headers;
    if (!host || !/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(host)) {
      throw new RequestError(403, 'Connector host is not allowed.');
    }
    const pathname = request.url?.split('?')[0];
    const isCliPath = Boolean(pathname?.startsWith('/api/cli/'));
    response.setHeader('Vary', 'Origin');
    if (origin) {
      if (isCliPath) {
        throw new RequestError(
          403,
          'Browser origins are not allowed on CLI bridge endpoints.',
        );
      }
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

    const uploadMatch = pathname?.match(
      /^\/api\/attachment-uploads\/(pdf|snapshot)$/,
    );
    if (request.method === 'OPTIONS') {
      if (isCliPath) throw new RequestError(405, 'Method not allowed.');
      response.writeHead(204).end();
    } else if (
      pathname &&
      (await this.handleCli(request.method, pathname, request, response))
    ) {
      return;
    } else if (request.method === 'GET' && pathname === '/api/status') {
      if (!this.isAuthorized(request)) {
        send(response, 200, {
          ok: this.server.listening,
          app: 'ziegel',
          version: this.options.version,
          authenticated: false,
          workspaces: [],
        } satisfies ConnectorStatusResponse);
      } else {
        send(response, 200, {
          ...(await this.status()),
          canOpenSource: !!this.options.onOpenSource,
        });
      }
    } else if (request.method === 'POST' && pathname === '/api/open-source') {
      this.requireAuthorized(request);
      const payload = await readJsonBody(request);
      const source =
        record(payload) && typeof payload.url === 'string'
          ? parseZiegelUrl(payload.url)
          : null;
      if (!source?.workspaceId)
        throw new RequestError(400, 'Invalid source link.');
      if (!this.options.onOpenSource)
        throw new RequestError(404, 'Opening sources is unavailable.');
      this.options.onOpenSource(source);
      send(response, 200, { ok: true });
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
    } else if (request.method === 'POST' && pathname === '/api/import') {
      this.requireAuthorized(request);
      const payload = await readImport(request);
      const upload = payload.attachmentUploadId
        ? this.uploads.get(payload.attachmentUploadId)
        : undefined;
      if (payload.attachmentUploadId && upload?.scope !== 'connector') {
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
