import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  TypstCompletionItem,
  TypstDefinitionTarget,
  TypstDiagnosticsEvent,
  TypstHoverResult,
  TypstPosition,
  TypstPreviewStartResult,
  TypstPreviewStatusEvent,
  TypstRange,
  TypstShowDocumentEvent,
  TypstSignatureHelp,
  TypstTextEdit,
} from '../shared/ipc';
import {
  resolveTinymistBinary,
  type TinymistBundleOptions,
} from './tinymist-binary';
import type { TinymistPreviewProxy } from './tinymist-preview-proxy';
import { workspacePath } from './workspace-files';

const initializationOptions = {
  formatterMode: 'typstyle',
  exportPdf: 'never',
  preview: { background: { enabled: false } },
};

type RpcId = number | string;
interface RpcMessage {
  id?: RpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message: string };
}

export class LspFramer {
  private chunks: Buffer[] = [];
  private bufferedLength = 0;
  private length: number | undefined;

  private coalesce(): Buffer {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    if (this.chunks.length === 1) return this.chunks[0];
    const merged = Buffer.concat(this.chunks, this.bufferedLength);
    this.chunks = [merged];
    return merged;
  }

  private setRemainder(buf: Buffer) {
    if (buf.length === 0) {
      this.chunks = [];
      this.bufferedLength = 0;
    } else {
      this.chunks = [buf];
      this.bufferedLength = buf.length;
    }
  }

  push(chunk: Buffer, receive: (message: RpcMessage) => void) {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.bufferedLength += chunk.length;
    while (this.bufferedLength > 0) {
      if (this.length === undefined) {
        const buffer = this.coalesce();
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0 && buffer.length <= 8192) return;
        const length =
          end >= 0 && end <= 8192
            ? Number(
                /^Content-Length: *(\d+) *\r?$/im.exec(
                  buffer.toString('ascii', 0, end),
                )?.[1],
              )
            : Number.NaN;
        if (
          !Number.isSafeInteger(length) ||
          length <= 0 ||
          length > 64 * 1024 * 1024
        ) {
          throw new Error('Invalid Tinymist LSP frame length.');
        }
        this.length = length;
        this.setRemainder(buffer.subarray(end + 4));
      }
      if (this.bufferedLength < this.length) return;
      const buffer = this.coalesce();
      const body = buffer.toString('utf8', 0, this.length);
      this.setRemainder(buffer.subarray(this.length));
      this.length = undefined;
      receive(JSON.parse(body));
    }
  }
}

class LspConnection {
  private nextId = 0;
  private closed = false;
  private previewCheck?: ReturnType<typeof setTimeout>;
  private previewChanged = false;
  private readonly pending = new Map<
    number,
    {
      finish: (error?: Error, result?: unknown) => void;
    }
  >();

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    receive: (message: RpcMessage) => void,
    private readonly onClose: (error: Error) => void,
  ) {
    const fail = (error: Error) => this.close(error);
    const framer = new LspFramer();
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.closed) return;
      try {
        framer.push(chunk, (message) => {
          if (message.method) receive(message);
          else if (typeof message.id === 'number') {
            this.pending
              .get(message.id)
              ?.finish(
                message.error && new Error(message.error.message),
                message.result,
              );
          }
        });
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.stderr.resume();
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.once('exit', (code, signal) =>
      fail(new Error(`Tinymist exited (${signal ?? code}).`)),
    );
  }

  send(message: RpcMessage) {
    if (this.closed) throw new Error('Tinymist connection is closed.');
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
    this.child.stdin.write(
      Buffer.concat([
        Buffer.from(`Content-Length: ${body.length}\r\n\r\n`),
        body,
      ]),
    );
  }

  notify(method: string, params: unknown) {
    this.send({ method, params });
  }

  async request<T>(
    method: string,
    params: unknown,
    options?: { timeoutMs: number; onTimeout: (error: Error) => void },
  ): Promise<T> {
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const finish = (error?: Error, result?: unknown) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(result as T);
      };
      const timer = setTimeout(() => {
        const error = new Error(`Tinymist request timed out: ${method}`);
        finish(error);
        if (options) options.onTimeout(error);
        else if (!this.closed) this.notify('$/cancelRequest', { id });
      }, options?.timeoutMs ?? 15_000);
      this.pending.set(id, { finish });
      try {
        this.send({ id, method, params });
      } catch (error) {
        finish(error as Error);
      }
    });
  }

  watchPreviewEdits() {
    if (this.closed) return;
    this.previewChanged = true;
    if (this.previewCheck) return;
    // didChange has no reply. Check that the server is still responding
    // with a lightweight resource query that doesn't compile the document.
    this.previewCheck = setTimeout(() => {
      this.previewChanged = false;
      void this.request(
        'workspace/executeCommand',
        { command: 'tinymist.getResources', arguments: ['/dir/package'] },
        {
          timeoutMs: 8_000,
          onTimeout: () =>
            this.close(new Error('Tinymist live preview stopped responding.')),
        },
      )
        .catch(() => {})
        .finally(() => {
          this.previewCheck = undefined;
          if (this.previewChanged) this.watchPreviewEdits();
        });
    }, 1_000);
    this.previewCheck.unref();
  }

  close(error = new Error('Tinymist connection closed.')) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.previewCheck);
    this.child.stdin.destroy();
    this.child.kill('SIGKILL');
    for (const { finish } of this.pending.values()) finish(error);
    this.onClose(error);
  }
}

interface OpenDocument {
  uri: string;
  text: string;
  version: number;
}
interface PreviewSession {
  sessionId: string;
  taskId: string;
  starting?: Promise<TypstPreviewStartResult>;
  result?: TypstPreviewStartResult;
  stopping?: boolean;
}
interface Workspace {
  id: string;
  root: string;
  connection?: LspConnection;
  startup?: Promise<LspConnection>;
  retry?: ReturnType<typeof setTimeout>;
  failures: number;
  diagnostics: Set<string>;
  documents: Map<string, OpenDocument>;
  documentUpdates: Promise<void>;
  pinnedMain: string | null;
  previews: Map<string, PreviewSession>;
  previewRequests: Map<string, Promise<TypstPreviewStartResult>>;
}

interface LspOptions extends TinymistBundleOptions {
  proxy: TinymistPreviewProxy;
  onDiagnostics?: (event: TypstDiagnosticsEvent) => void;
  onShowDocument?: (event: TypstShowDocumentEvent) => void;
  onPreviewStatus?: (event: TypstPreviewStatusEvent) => void;
}

type Documentation = string | { value: string; language?: string };
function markdown(
  contents: Documentation | Documentation[] | undefined,
): string | undefined {
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents))
    return contents.map(markdown).filter(Boolean).join('\n\n');
  if (contents?.language)
    return `\`\`\`${contents.language}\n${contents.value}\n\`\`\``;
  return contents?.value;
}

type Completion = Omit<TypstCompletionItem, 'documentation' | 'textEdit'> & {
  documentation?: Documentation;
  textEdit?: TypstTextEdit | { newText: string; replace: TypstRange };
};

export class TinymistLspService {
  private workspace?: Workspace;
  private disposed = false;

  constructor(private readonly options: LspOptions) {}

  async ensureWorkspace(workspaceId: string, workspaceRoot: string) {
    this.switchWorkspace(workspaceId, workspaceRoot);
    await this.connect(this.activeWorkspace());
  }

  switchWorkspace(workspaceId: string, workspaceRoot: string) {
    if (this.disposed) throw new Error('Tinymist is disposed.');
    const root = resolve(workspaceRoot);
    if (this.workspace?.id === workspaceId && this.workspace.root === root)
      return false;
    this.stop();
    this.workspace = {
      id: workspaceId,
      root,
      failures: 0,
      diagnostics: new Set(),
      documents: new Map(),
      documentUpdates: Promise.resolve(),
      pinnedMain: null,
      previews: new Map(),
      previewRequests: new Map(),
    };
    return true;
  }

  stop() {
    const workspace = this.workspace;
    this.workspace = undefined;
    if (!workspace) return;
    clearTimeout(workspace.retry);
    workspace.connection?.close();
    for (const [path, session] of workspace.previews) {
      this.options.proxy.removeSession(session.sessionId);
      this.status(workspace, path, 'disposed');
    }
    for (const path of workspace.diagnostics)
      this.options.onDiagnostics?.({
        workspaceId: workspace.id,
        path,
        diagnostics: [],
      });
  }

  dispose() {
    this.disposed = true;
    this.stop();
  }

  private activeWorkspace() {
    if (!this.workspace) throw new Error('Open a workspace first.');
    return this.workspace;
  }

  private assertActive(workspace: Workspace) {
    if (this.workspace !== workspace)
      throw new Error('The active workspace changed.');
  }

  private connect(workspace: Workspace) {
    this.assertActive(workspace);
    if (workspace.startup) return workspace.startup;
    clearTimeout(workspace.retry);
    const startup = this.initialize(workspace);
    workspace.startup = startup;
    void startup.catch(() => {
      if (workspace.startup !== startup) return;
      workspace.startup = undefined;
      this.retry(workspace);
    });
    return startup;
  }

  private retry(workspace: Workspace) {
    if (this.workspace !== workspace || workspace.failures >= 5) return;
    const delay = Math.min(200 * 2 ** workspace.failures++, 3000);
    workspace.retry = setTimeout(() => {
      void this.connect(workspace).catch(() => {});
    }, delay);
    workspace.retry.unref();
  }

  private async initialize(workspace: Workspace) {
    const binary = await resolveTinymistBinary(this.options);
    this.assertActive(workspace);
    const child = spawn(binary, ['lsp'], {
      cwd: workspace.root,
      stdio: 'pipe',
      windowsHide: true,
    });
    const started = Date.now();
    let diagnostics = Promise.resolve();
    const connection: LspConnection = new LspConnection(
      child,
      (message) => {
        if (
          message.method === 'textDocument/publishDiagnostics' &&
          message.id === undefined
        ) {
          diagnostics = diagnostics
            .then(() => this.receive(workspace, connection, message))
            .catch(() => {});
        } else {
          void this.receive(workspace, connection, message).catch(() => {});
        }
      },
      (error) => {
        if (this.workspace !== workspace || workspace.connection !== connection)
          return;
        workspace.connection = undefined;
        workspace.startup = undefined;
        if (Date.now() - started > 30_000) workspace.failures = 0;
        for (const [path, preview] of workspace.previews) {
          if (preview.stopping) continue;
          this.options.proxy.suspendSession(preview.sessionId);
          preview.result = undefined;
          preview.starting = undefined;
          this.status(workspace, path, 'error', { message: error.message });
        }
        this.retry(workspace);
      },
    );
    workspace.connection = connection;
    try {
      await connection.request('initialize', {
        processId: process.pid,
        rootUri: pathToFileURL(workspace.root).href,
        capabilities: {
          textDocument: {
            completion: {
              completionItem: {
                snippetSupport: true,
                documentationFormat: ['markdown', 'plaintext'],
              },
            },
            hover: {
              contentFormat: ['markdown', 'plaintext'],
            },
            signatureHelp: {
              signatureInformation: {
                documentationFormat: ['markdown', 'plaintext'],
                parameterInformation: { labelOffsetSupport: true },
              },
            },
            publishDiagnostics: {
              relatedInformation: true,
            },
          },
          window: { showDocument: { support: true } },
        },
        initializationOptions,
      });
      this.assertActive(workspace);
      connection.notify('initialized', {});
      for (const document of workspace.documents.values())
        this.didOpen(connection, document);
      if (workspace.pinnedMain) {
        const pinned = workspace.pinnedMain;
        try {
          const { absolute } = await this.file(pinned, workspace);
          if (
            this.workspace === workspace &&
            workspace.connection === connection &&
            workspace.pinnedMain === pinned
          ) {
            await this.execute(connection, 'tinymist.pinMain', [absolute]);
          }
        } catch {
          if (
            this.workspace === workspace &&
            workspace.connection === connection &&
            workspace.pinnedMain === pinned
          ) {
            workspace.pinnedMain = null;
          }
        }
      }
      for (const [path, preview] of workspace.previews) {
        if (!preview.stopping)
          void this.launchPreview(workspace, path, preview).catch(() => {});
      }
      return connection;
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  private async file(path: string, workspace = this.activeWorkspace()) {
    const absolute = await workspacePath(workspace.root, path, 'typst');
    this.assertActive(workspace);
    return { workspace, absolute, uri: pathToFileURL(absolute).href };
  }

  private async uriPath(workspace: Workspace, uri: string, typstOnly = false) {
    try {
      const path = relative(workspace.root, fileURLToPath(uri))
        .split(sep)
        .join('/');
      if (isAbsolute(path)) return undefined;
      await workspacePath(
        workspace.root,
        path,
        typstOnly ? 'typst' : undefined,
      );
      return path;
    } catch {
      return undefined;
    }
  }

  private didOpen(connection: LspConnection, document: OpenDocument) {
    connection.notify('textDocument/didOpen', {
      textDocument: { ...document, languageId: 'typst' },
    });
  }

  private updateDocuments(update: (workspace: Workspace) => Promise<void>) {
    const workspace = this.activeWorkspace();
    const pending = workspace.documentUpdates.then(() => update(workspace));
    workspace.documentUpdates = pending.catch(() => {});
    return pending;
  }

  async invalidateFiles(
    workspaceId: string,
    root: string,
    absolutePaths: string[],
  ) {
    if (
      this.workspace?.id !== workspaceId ||
      this.workspace.root !== resolve(root)
    )
      return;
    await this.updateDocuments(async (workspace) => {
      if (this.workspace !== workspace || !workspace.connection) return;
      const connection = await this.connect(workspace);
      if (this.workspace !== workspace || workspace.connection !== connection)
        return;
      // Drop cached filesystem entries so Tinymist rereads the committed files.
      // A dependency watcher can miss files recreated inside a deleted folder.
      await connection.request('tinymist/fsChange', {
        inserts: [],
        removes: absolutePaths.map((path) => pathToFileURL(path).href),
        isSync: false,
      });
    });
  }

  async openDocument(path: string, text: string, version: number) {
    return this.updateDocuments(async (workspace) => {
      const { uri } = await this.file(path, workspace);
      const connection = await this.connect(workspace);
      this.assertActive(workspace);
      if (workspace.documents.has(path)) {
        this.updateDocument(workspace, connection, path, text, version);
        return;
      }
      const document = { uri, text, version };
      workspace.documents.set(path, document);
      this.didOpen(connection, document);
    });
  }

  private updateDocument(
    workspace: Workspace,
    connection: LspConnection,
    path: string,
    text: string,
    version: number,
  ) {
    const document = workspace.documents.get(path);
    if (!document || version <= document.version) return;
    document.text = text;
    document.version = version;
    connection.notify('textDocument/didChange', {
      textDocument: { uri: document.uri, version },
      contentChanges: [{ text }],
    });
    if (workspace.previews.size) connection.watchPreviewEdits();
  }

  async changeDocument(path: string, text: string, version: number) {
    return this.updateDocuments(async (workspace) => {
      const document = workspace.documents.get(path);
      if (!document || version <= document.version) return;
      if (!workspace.connection) {
        document.text = text;
        document.version = version;
        return;
      }
      const connection = await this.connect(workspace);
      this.assertActive(workspace);
      this.updateDocument(workspace, connection, path, text, version);
    });
  }

  async saveDocument(path: string, text?: string) {
    return this.updateDocuments(async (workspace) => {
      const document = workspace.documents.get(path);
      const uri = document?.uri ?? (await this.file(path, workspace)).uri;
      const connection = await this.connect(workspace);
      this.assertActive(workspace);
      // Autosave can finish after newer edits. Keep the versioned draft for replay.
      connection.notify('textDocument/didSave', {
        textDocument: { uri },
        text,
      });
    });
  }

  async closeDocument(path: string) {
    return this.updateDocuments(async (workspace) => {
      const document = workspace.documents.get(path);
      if (!document) return;
      if (workspace.startup) await workspace.startup.catch(() => {});
      this.assertActive(workspace);
      if (workspace.documents.delete(path))
        workspace.connection?.notify('textDocument/didClose', {
          textDocument: { uri: document.uri },
        });
    });
  }

  async focusDocument(path: string | null) {
    return this.updateDocuments(async (workspace) => {
      if (workspace.pinnedMain === path) return;
      const target = path ? (await this.file(path, workspace)).absolute : null;
      const connection = await this.connect(workspace);
      this.assertActive(workspace);
      const previous = workspace.pinnedMain;
      workspace.pinnedMain = path;
      try {
        await this.execute(connection, 'tinymist.pinMain', [target]);
      } catch (error) {
        if (
          this.workspace === workspace &&
          workspace.connection === connection &&
          workspace.pinnedMain === path
        ) {
          workspace.pinnedMain = previous;
        }
        throw error;
      }
    });
  }

  private async query<T>(path: string, method: string, params: object) {
    const workspace = this.activeWorkspace();
    await workspace.documentUpdates;
    const uri =
      workspace.documents.get(path)?.uri ??
      (await this.file(path, workspace)).uri;
    const connection = await this.connect(workspace);
    this.assertActive(workspace);
    const result = await connection.request<T>(method, {
      textDocument: { uri },
      ...params,
    });
    this.assertActive(workspace);
    return { workspace, result };
  }

  async complete(
    path: string,
    position: TypstPosition,
    triggerCharacter?: string,
  ): Promise<TypstCompletionItem[]> {
    const { result } = await this.query<
      Completion[] | { items: Completion[] } | null
    >(path, 'textDocument/completion', {
      position,
      context: triggerCharacter
        ? { triggerKind: 2, triggerCharacter }
        : { triggerKind: 1 },
    });
    return (Array.isArray(result) ? result : (result?.items ?? [])).map(
      ({ documentation, textEdit, ...item }) => ({
        ...item,
        documentation: markdown(documentation),
        textEdit:
          textEdit &&
          ('replace' in textEdit
            ? { range: textEdit.replace, newText: textEdit.newText }
            : textEdit),
      }),
    );
  }

  async hover(
    path: string,
    position: TypstPosition,
  ): Promise<TypstHoverResult | null> {
    const { result } = await this.query<{
      contents: Documentation | Documentation[];
      range?: TypstRange;
    } | null>(path, 'textDocument/hover', { position });
    return result
      ? { contents: markdown(result.contents) ?? '', range: result.range }
      : null;
  }

  async signatureHelp(
    path: string,
    position: TypstPosition,
    triggerCharacter?: string,
  ): Promise<TypstSignatureHelp | null> {
    type Signature = Omit<TypstSignatureHelp, 'signatures'> & {
      signatures: {
        label: string;
        documentation?: Documentation;
        activeParameter?: number;
        parameters?: {
          label: string | [number, number];
          documentation?: Documentation;
        }[];
      }[];
    };
    const { result } = await this.query<Signature | null>(
      path,
      'textDocument/signatureHelp',
      {
        position,
        context: {
          triggerKind: triggerCharacter ? 2 : 1,
          triggerCharacter,
          isRetrigger: false,
        },
      },
    );
    if (!result) return null;
    return {
      ...result,
      signatures: result.signatures.map((signature) => ({
        ...signature,
        documentation: markdown(signature.documentation),
        parameters: signature.parameters?.map((parameter) => ({
          ...parameter,
          documentation: markdown(parameter.documentation),
        })),
      })),
    };
  }

  async definition(
    path: string,
    position: TypstPosition,
  ): Promise<TypstDefinitionTarget | null> {
    type Location =
      | { uri: string; range: TypstRange }
      | { targetUri: string; targetSelectionRange: TypstRange };
    const { workspace, result } = await this.query<
      Location | Location[] | null
    >(path, 'textDocument/definition', { position });
    const location = Array.isArray(result) ? result[0] : result;
    if (!location) return null;
    const uri = 'uri' in location ? location.uri : location.targetUri;
    const { start } =
      'range' in location ? location.range : location.targetSelectionRange;
    const target = { line: start.line + 1, column: start.character + 1 };
    const targetPath = await this.uriPath(workspace, uri);
    if (targetPath === 'references.bib') {
      const bib = await readFile(
        await workspacePath(workspace.root, targetPath),
        'utf8',
      ).catch(() => '');
      const prefix = bib.split(/\r?\n/).slice(0, target.line).join('\n');
      const key = [
        ...prefix.matchAll(
          /^\s*@(?!(?:comment|string|preamble)\b)\w+\s*[{(]\s*([^\s,]+)\s*,/gim,
        ),
      ].at(-1)?.[1];
      this.assertActive(workspace);
      return { ...target, kind: 'bib', path: targetPath, citekey: key };
    }
    this.assertActive(workspace);
    return {
      ...target,
      path: targetPath,
      kind: targetPath?.toLowerCase().endsWith('.typ') ? 'typst' : 'external',
    };
  }

  async format(path: string): Promise<TypstTextEdit[]> {
    const { result } = await this.query<TypstTextEdit[] | null>(
      path,
      'textDocument/formatting',
      {
        options: { tabSize: 2, insertSpaces: true },
      },
    );
    return result ?? [];
  }

  private status(
    workspace: Workspace,
    path: string,
    status: TypstPreviewStatusEvent['status'],
    details?: Pick<TypstPreviewStatusEvent, 'message' | 'durationMs' | 'url'>,
  ) {
    this.options.onPreviewStatus?.({
      workspaceId: workspace.id,
      path,
      status,
      ...details,
    });
  }

  private execute<T>(
    connection: LspConnection,
    command: string,
    args: unknown[],
  ) {
    return connection.request<T>('workspace/executeCommand', {
      command,
      arguments: args,
    });
  }

  async startPreview(path: string): Promise<TypstPreviewStartResult> {
    const workspace = this.activeWorkspace();
    const pending = workspace.previewRequests.get(path);
    if (pending) return pending;
    const start = this.startWorkspacePreview(workspace, path).finally(() =>
      workspace.previewRequests.delete(path),
    );
    workspace.previewRequests.set(path, start);
    return start;
  }

  private async startWorkspacePreview(workspace: Workspace, path: string) {
    await workspace.documentUpdates;
    const { absolute } = await this.file(path, workspace);
    let session = workspace.previews.get(path);
    if (session?.stopping) throw new Error('The preview is closing.');
    if (!session) {
      session = {
        taskId: absolute,
        sessionId: this.options.proxy.createSession(),
      };
      workspace.previews.set(path, session);
    }
    return session.result ?? this.launchPreview(workspace, path, session);
  }

  private launchPreview(
    workspace: Workspace,
    path: string,
    session: PreviewSession,
  ) {
    if (session.starting) return session.starting;
    const started = performance.now();
    this.status(workspace, path, 'compiling');
    let connection: LspConnection | undefined;
    const isLive = () =>
      this.workspace === workspace &&
      workspace.connection === connection &&
      workspace.previews.get(path) === session;
    const starting = (async () => {
      connection = await this.connect(workspace);
      this.assertActive(workspace);
      if (session.stopping) throw new Error('The preview is closing.');
      const response = await this.execute<{
        staticServerAddr: string;
        dataPlanePort: number;
      }>(connection, 'tinymist.doStartPreview', [
        [
          `--task-id=${session.taskId}`,
          '--not-primary',
          '--data-plane-host=127.0.0.1:0',
          '--invert-colors=never',
          '--partial-rendering=true',
          `--root=${workspace.root}`,
          session.taskId,
        ],
      ]);
      if (!isLive()) throw new Error('The preview session changed.');
      const url = await this.options.proxy.setUpstream(
        session.sessionId,
        response.staticServerAddr,
        response.dataPlanePort,
      );
      if (!isLive()) throw new Error('The preview session changed.');
      const result = { url, taskId: session.taskId };
      session.result = result;
      if (!session.stopping)
        this.status(workspace, path, 'ready', {
          url,
          durationMs: Math.round(performance.now() - started),
        });
      return result;
    })()
      .catch((error: unknown) => {
        if (isLive() && !session.stopping) {
          workspace.previews.delete(path);
          this.options.proxy.removeSession(session.sessionId);
          if (connection)
            void this.execute(connection, 'tinymist.doKillPreview', [
              session.taskId,
            ]).catch(() => {});
          this.status(workspace, path, 'error', {
            message: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      })
      .finally(() => {
        if (session.starting === starting) session.starting = undefined;
      });
    session.starting = starting;
    return starting;
  }

  async killPreview(path: string) {
    const { workspace } = await this.file(path);
    await workspace.previewRequests.get(path)?.catch(() => {});
    this.assertActive(workspace);
    const session = workspace.previews.get(path);
    if (!session || session.stopping) return;
    session.stopping = true;
    const connection = workspace.connection;
    try {
      await session.starting?.catch(() => {});
      if (
        connection &&
        workspace.connection === connection &&
        workspace.previews.get(path) === session
      )
        await this.execute(connection, 'tinymist.doKillPreview', [
          session.taskId,
        ]);
    } finally {
      this.removePreview(workspace, path, session);
    }
  }

  private removePreview(
    workspace: Workspace,
    path: string,
    session: PreviewSession,
  ) {
    if (workspace.previews.get(path) !== session) return;
    workspace.previews.delete(path);
    this.options.proxy.removeSession(session.sessionId);
    if (this.workspace === workspace) this.status(workspace, path, 'disposed');
  }

  async scrollPreview(
    sourcePath: string,
    position: TypstPosition,
    previewPath?: string | string[],
  ) {
    const { workspace, absolute } = await this.file(sourcePath);
    let targets: Set<string> | undefined;
    if (previewPath !== undefined) {
      const list = Array.isArray(previewPath) ? previewPath : [previewPath];
      for (const entry of list)
        await workspacePath(workspace.root, entry, 'typst');
      targets = new Set(list);
    }
    this.assertActive(workspace);
    const connection = workspace.connection;
    if (!connection || targets?.size === 0) return;
    await Promise.all(
      [...workspace.previews].flatMap(([path, preview]) => {
        if (
          !preview.result ||
          preview.stopping ||
          (targets !== undefined && !targets.has(path))
        )
          return [];
        return [
          this.execute(connection, 'tinymist.scrollPreview', [
            preview.taskId,
            {
              event: 'panelScrollTo',
              filepath: absolute,
              line: position.line,
              character: position.character,
            },
          ]),
        ];
      }),
    );
  }

  private async receive(
    workspace: Workspace,
    connection: LspConnection,
    message: RpcMessage,
  ) {
    const isCurrent = () =>
      this.workspace === workspace && workspace.connection === connection;
    if (!isCurrent()) return;
    if (message.id !== undefined) {
      let result: unknown = null;
      switch (message.method) {
        case 'window/showDocument': {
          const { uri, selection } = message.params as {
            uri: string;
            selection?: TypstRange;
          };
          const path = await this.uriPath(workspace, uri);
          if (!isCurrent()) return;
          if (path)
            this.options.onShowDocument?.({
              workspaceId: workspace.id,
              path,
              line: (selection?.start.line ?? 0) + 1,
              column: (selection?.start.character ?? 0) + 1,
            });
          result = { success: Boolean(path) };
          break;
        }
        case 'workspace/configuration': {
          const { items } = message.params as { items: { section?: string }[] };
          result = items.map(({ section }) => {
            if (!section || section === 'tinymist')
              return initializationOptions;
            let configuration: unknown = initializationOptions;
            for (const key of section.replace(/^tinymist\./, '').split('.')) {
              if (
                !configuration ||
                typeof configuration !== 'object' ||
                !Object.hasOwn(configuration, key)
              )
                return null;
              configuration = (configuration as Record<string, unknown>)[key];
            }
            return configuration;
          });
          break;
        }
        case 'client/registerCapability':
        case 'client/unregisterCapability':
        case 'window/workDoneProgress/create':
          break;
        default:
          connection.send({
            id: message.id,
            error: { code: -32601, message: 'Method not found' },
          });
          return;
      }
      connection.send({ id: message.id, result });
      return;
    }
    if (message.method === 'tinymist/preview/dispose') {
      const params = message.params as { taskId?: string; task_id?: string };
      for (const [path, session] of workspace.previews) {
        if (session.taskId === (params.taskId ?? params.task_id))
          this.removePreview(workspace, path, session);
      }
    }
    if (message.method === 'textDocument/publishDiagnostics') {
      const { uri, diagnostics, version } = message.params as {
        uri: string;
        version?: number;
        diagnostics: {
          severity?: number;
          message: string;
          range: TypstRange;
          relatedInformation?: { location: { uri: string } }[];
        }[];
      };
      const path = await this.uriPath(workspace, uri, true);
      if (!path || !isCurrent()) return;
      if (
        version !== undefined &&
        version < (workspace.documents.get(path)?.version ?? version)
      )
        return;
      const mapped = await Promise.all(
        diagnostics
          .filter(
            ({ severity }) =>
              severity === undefined || severity === 1 || severity === 2,
          )
          .map(async ({ severity, message, range, relatedInformation }) => {
            const relatedPaths = [
              ...new Set(
                (
                  await Promise.all(
                    (relatedInformation ?? []).map(({ location }) =>
                      this.uriPath(workspace, location.uri, true),
                    ),
                  )
                ).filter((related): related is string => related !== undefined),
              ),
            ];
            return {
              severity:
                severity === 2 ? ('warning' as const) : ('error' as const),
              message,
              file: path,
              line: range.start.line + 1,
              column: range.start.character + 1,
              endLine: range.end.line + 1,
              endColumn: range.end.character + 1,
              ...(relatedPaths.length && { relatedPaths }),
            };
          }),
      );
      if (
        !isCurrent() ||
        (version !== undefined &&
          version < (workspace.documents.get(path)?.version ?? version))
      )
        return;
      if (mapped.length) workspace.diagnostics.add(path);
      else workspace.diagnostics.delete(path);
      this.options.onDiagnostics?.({
        workspaceId: workspace.id,
        path,
        diagnostics: mapped,
      });
    }
  }
}
