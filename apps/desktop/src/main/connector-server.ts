import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  ConnectorImportPayload,
  ConnectorStatusResponse,
} from '@maple/shared';
import type { ProjectManager } from './project-manager';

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
    !optionalStrings(value, ['projectId', 'collectionId', 'pdfUrl'])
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

async function readImport(
  request: IncomingMessage,
): Promise<ConnectorImportPayload> {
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
      throw new RequestError(413, 'Import payload is too large.');
    chunks.push(chunk);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'Invalid JSON.');
  }
  if (!validImport(payload))
    throw new RequestError(400, 'Invalid import payload.');
  return payload;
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
  onError?: (error: Error) => void;
}

export class ConnectorServer {
  private readonly server;
  private starting?: Promise<boolean>;
  private stopping?: Promise<void>;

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
    if (!this.server.listening) return;
    this.stopping = new Promise<void>((done, reject) => {
      this.server.close((error) => (error ? reject(error) : done()));
      this.server.closeAllConnections();
    }).finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  closeNow(): void {
    if (!this.server.listening) return;
    this.server.close();
    this.server.closeAllConnections();
  }

  status(): Promise<ConnectorStatusResponse> {
    return this.manager.getConnectorStatus(
      this.options.version,
      this.server.listening,
    );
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
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      response.setHeader('Access-Control-Allow-Private-Network', 'true');
    }

    const pathname = request.url?.split('?')[0];
    if (request.method === 'OPTIONS') {
      response.writeHead(204).end();
    } else if (request.method === 'GET' && pathname === '/api/status') {
      send(response, 200, await this.status());
    } else if (request.method === 'GET' && pathname === '/api/projects') {
      send(response, 200, (await this.status()).projects);
    } else if (request.method === 'POST' && pathname === '/api/import') {
      const payload = await readImport(request);
      const source = await this.manager
        .importSource(payload)
        .catch((error: unknown) => {
          throw new RequestError(
            400,
            error instanceof Error ? error.message : 'Import failed.',
          );
        });
      send(response, 201, { ok: true, source });
    } else {
      throw new RequestError(404, 'Connector endpoint not found.');
    }
  }
}
