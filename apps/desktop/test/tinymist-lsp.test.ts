import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LspFramer, TinymistLspService } from '../src/main/tinymist-lsp';
import { TinymistPreviewProxy } from '../src/main/tinymist-preview-proxy';
import { WorkspaceManager } from '../src/main/workspace-manager';
import {
  createDefaultTemplateOptions,
  generateTypstTemplateFiles,
} from '../src/renderer/src/components/typst/typst-template';
import type {
  TypstDiagnosticsEvent,
  TypstPreviewStatusEvent,
  TypstShowDocumentEvent,
} from '../src/shared/ipc';

const main = 'typst/main.typ';
const position = { line: 0, character: 0 };
const bundled = resolve(
  import.meta.dirname,
  '../resources/tinymist',
  process.platform === 'win32' ? 'tinymist.exe' : 'tinymist',
);
let root: string;
let proxy: TinymistPreviewProxy;
let lsp: TinymistLspService;
let priorOverride: string | undefined;
let diagnostics: TypstDiagnosticsEvent[];
let jumps: TypstShowDocumentEvent[];
let statuses: TypstPreviewStatusEvent[];

beforeEach(async () => {
  priorOverride = process.env.ZIEGEL_TINYMIST_BIN;
  delete process.env.ZIEGEL_TINYMIST_BIN;
  root = await realpath(await mkdtemp(join(tmpdir(), 'ziegel-tinymist-lsp-')));
  await mkdir(join(root, 'typst'));
  await writeFile(join(root, main), '= A paper\n#let answer = 42\n#answer\n');
  await writeFile(
    join(root, 'references.bib'),
    '@article{ziegel2026,\n  title={Ziegel}\n}\n',
  );
  proxy = new TinymistPreviewProxy();
  diagnostics = [];
  jumps = [];
  statuses = [];
  lsp = new TinymistLspService({
    proxy,
    onDiagnostics: (event) => diagnostics.push(event),
    onShowDocument: (event) => jumps.push(event),
    onPreviewStatus: (event) => statuses.push(event),
  });
});
afterEach(async () => {
  lsp.dispose();
  proxy.dispose();
  if (priorOverride === undefined) delete process.env.ZIEGEL_TINYMIST_BIN;
  else process.env.ZIEGEL_TINYMIST_BIN = priorOverride;
  await rm(root, { recursive: true, force: true });
});

test('frames split headers, split UTF-8 and multiple messages per chunk', () => {
  const framer = new LspFramer();
  const frame = (result: string) => {
    const body = Buffer.from(JSON.stringify({ id: 1, result }));
    return Buffer.concat([
      Buffer.from(
        `content-length: ${body.length}\r\nContent-Type: application/json\r\n\r\n`,
      ),
      body,
    ]);
  };
  const first = frame('é🍁');
  const received: unknown[] = [];
  const receive = (message: unknown) => received.push(message);
  framer.push(first.subarray(0, 12), receive);
  framer.push(first.subarray(12, first.length - 4), receive);
  expect(received).toEqual([]);
  framer.push(
    Buffer.concat([
      first.subarray(first.length - 4),
      frame('next'),
      frame('last'),
    ]),
    receive,
  );
  expect(received).toEqual([
    { id: 1, result: 'é🍁' },
    { id: 1, result: 'next' },
    { id: 1, result: 'last' },
  ]);
  expect(() =>
    new LspFramer().push(Buffer.from('Content-Length: -1\r\n\r\n'), receive),
  ).toThrow('Invalid Tinymist LSP frame');
});

async function waitForCount(
  count: () => number,
  expected: number,
  timeoutMs = 3000,
) {
  const deadline = Date.now() + timeoutMs;
  while (count() < expected && Date.now() < deadline) await Bun.sleep(10);
  expect(count()).toBe(expected);
}

async function fakeLsp() {
  const binary = join(root, 'fake-tinymist');
  const log = join(root, 'messages.jsonl');
  await writeFile(
    binary,
    `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
if (process.argv[2] !== 'lsp') process.exit(2);
const range = { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } };
const uri = pathToFileURL(resolve('typst/main.typ')).href;
function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n'), body]));
}
let buffer = Buffer.alloc(0);
let stalled = false;
process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const header = buffer.indexOf('\\r\\n\\r\\n');
    if (header < 0) return;
    const length = Number(buffer.subarray(16, header).toString());
    if (buffer.length < header + 4 + length) return;
    const message = JSON.parse(buffer.subarray(header + 4, header + 4 + length));
    buffer = buffer.subarray(header + 4 + length);
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ ...message, pid: process.pid }) + '\\n');
    const { id, method, params } = message;
    if (params?.contentChanges?.[0]?.text === 'stall preview') stalled = true;
    if (stalled) continue;
    if (method === 'initialized') {
      send({ id: 'open', method: 'window/showDocument', params: { uri, selection: range } });
      send({ id: 'external', method: 'window/showDocument', params: { uri: pathToFileURL(resolve('../outside.typ')).href } });
      send({ id: 'config', method: 'workspace/configuration', params: { items: [{ section: 'tinymist.exportPdf' }] } });
    }
    if (method === 'textDocument/didOpen' || method === 'textDocument/didSave') {
      send({ method: 'textDocument/publishDiagnostics', params: { uri: params.textDocument.uri,
        diagnostics: method === 'textDocument/didOpen' ? [{ range, severity: 2, message: 'warning 🍁' }] : [] } });
    }
    let result = null;
    if (method === 'textDocument/definition') {
      const destination = [resolve('references.bib'), resolve('typst/main.typ'), resolve('../outside.typ')][params.position.line];
      result = [{ targetUri: pathToFileURL(destination).href, targetSelectionRange: range }];
    }
    if (method === 'textDocument/completion') result = { items: [{ label: 'answer', documentation: { kind: 'markdown', value: '**42**' } }] };
    if (method === 'textDocument/hover') {
      if (params.position.line === 8) process.exit(1);
      result = { contents: ['prefix', { language: 'typst', value: '#answer' }] };
    }
    if (method === 'textDocument/signatureHelp') result = { signatures: [{ label: 'answer()', documentation: { value: 'docs' } }] };
    if (method === 'textDocument/formatting') result = [{ range, newText: 'formatted' }];
    if (params?.command === 'tinymist.doStartPreview') result = { staticServerAddr: '127.0.0.1:32191', dataPlanePort: 32191 };
    if (params?.command === 'tinymist.doKillPreview') send({ method: 'tinymist/preview/dispose', params: { taskId: params.arguments[0] } });
    if (id !== undefined && method) send({ id, result });
  }
});
`,
    { mode: 0o755 },
  );
  process.env.ZIEGEL_TINYMIST_BIN = binary;
  return async () =>
    (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
}

test.skipIf(process.platform === 'win32')(
  'maps LSP queries, diagnostics and server requests, and clears state on workspace switch',
  async () => {
    const messages = await fakeLsp();
    await lsp.ensureWorkspace('one', root);
    await lsp.openDocument(main, 'draft', 1);
    await lsp.saveDocument(main);
    await waitForCount(() => diagnostics.length, 2);
    expect(diagnostics).toEqual([
      {
        workspaceId: 'one',
        path: main,
        diagnostics: [
          {
            file: main,
            message: 'warning 🍁',
            severity: 'warning',
            line: 2,
            column: 3,
            endLine: 2,
            endColumn: 6,
          },
        ],
      },
      { workspaceId: 'one', path: main, diagnostics: [] },
    ]);
    expect(jumps).toEqual([
      { workspaceId: 'one', path: main, line: 2, column: 3 },
    ]);
    expect(await messages()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'open', result: { success: true } }),
        expect.objectContaining({ id: 'external', result: { success: false } }),
        expect.objectContaining({ id: 'config', result: ['never'] }),
      ]),
    );
    expect(await lsp.definition(main, position)).toEqual({
      kind: 'bib',
      path: 'references.bib',
      citekey: 'ziegel2026',
      line: 2,
      column: 3,
    });
    expect(await lsp.definition(main, { ...position, line: 1 })).toMatchObject({
      kind: 'typst',
      path: main,
    });
    expect(await lsp.definition(main, { ...position, line: 2 })).toMatchObject({
      kind: 'external',
    });
    expect(await lsp.complete(main, position)).toMatchObject([
      { label: 'answer', documentation: '**42**' },
    ]);
    expect(await lsp.hover(main, position)).toMatchObject({
      contents: 'prefix\n\n```typst\n#answer\n```',
    });
    expect(await lsp.signatureHelp(main, position)).toMatchObject({
      signatures: [{ label: 'answer()', documentation: 'docs' }],
    });
    expect(await lsp.format(main)).toMatchObject([{ newText: 'formatted' }]);
    const preview = await lsp.startPreview(main);
    const other = join(root, 'other');
    await mkdir(join(other, 'typst'), { recursive: true });
    await lsp.ensureWorkspace('two', other);
    expect((await fetch(preview.url)).status).toBe(404);
    expect(statuses.at(-1)).toMatchObject({
      workspaceId: 'one',
      status: 'disposed',
    });
    await expect(lsp.openDocument('../escape.typ', '', 1)).rejects.toThrow(
      'Invalid workspace path',
    );
    expect(
      (await messages())
        .filter((entry) => entry.method === 'initialize')
        .map((entry) => entry.params.rootUri),
    ).toHaveLength(2);
  },
);

test.skipIf(process.platform === 'win32')(
  'recovers the dirty buffer and preview at the same URL after the LSP crashes',
  async () => {
    const messages = await fakeLsp();
    await lsp.ensureWorkspace('one', root);
    await Promise.all([
      lsp.openDocument(main, 'draft', 1),
      lsp.changeDocument(main, 'dirty 🍁', 2),
    ]);
    const [preview, same] = await Promise.all([
      lsp.startPreview(main),
      lsp.startPreview(main),
    ]);
    expect(same).toEqual(preview);
    await expect(lsp.hover(main, { ...position, line: 8 })).rejects.toThrow(
      'Tinymist exited',
    );
    await waitForCount(
      () => statuses.filter(({ status }) => status === 'ready').length,
      2,
    );
    expect(await lsp.startPreview(main)).toEqual(preview);
    const events = statuses.filter(({ path }) => path === main);
    expect(events.map(({ status }) => status)).toEqual([
      'compiling',
      'ready',
      'error',
      'compiling',
      'ready',
    ]);
    for (const event of events.filter(({ status }) => status === 'ready')) {
      expect(event.url).toBe(preview.url);
      expect(event.durationMs).toBeGreaterThanOrEqual(0);
    }
    await lsp.scrollPreview('typst/include.typ', { line: 2, character: 3 });
    const log = await messages();
    const opens = log.filter(
      (entry) => entry.method === 'textDocument/didOpen',
    );
    expect(opens).toHaveLength(2);
    expect(opens[0].pid).not.toBe(opens[1].pid);
    expect(opens[1].params.textDocument).toMatchObject({
      text: 'dirty 🍁',
      version: 2,
    });
    const starts = log.filter(
      (entry) => entry.params?.command === 'tinymist.doStartPreview',
    );
    expect(starts).toHaveLength(2);
    for (const start of starts) {
      expect(start.params.arguments[0]).toContain('--partial-rendering=true');
      expect(start.params.arguments[0]).toContain('--not-primary');
    }
    expect(log.at(-1)?.params).toMatchObject({
      command: 'tinymist.scrollPreview',
      arguments: [
        preview.taskId,
        {
          event: 'panelScrollTo',
          filepath: join(root, 'typst/include.typ'),
          line: 2,
          character: 3,
        },
      ],
    });
    await lsp.killPreview(main);
    expect((await fetch(preview.url)).status).toBe(404);
    expect(statuses.at(-1)).toMatchObject({ status: 'disposed' });
  },
);

test.skipIf(process.platform === 'win32')(
  'restarts an unresponsive live preview and replays edits made during the stall',
  async () => {
    const messages = await fakeLsp();
    await lsp.ensureWorkspace('one', root);
    await lsp.openDocument(main, 'initial', 1);
    const preview = await lsp.startPreview(main);
    await lsp.changeDocument(main, 'stall preview', 2);
    await lsp.changeDocument(main, 'latest unsaved draft', 3);
    await lsp.saveDocument(main, 'stall preview');

    await waitForCount(
      () => statuses.filter(({ status }) => status === 'ready').length,
      2,
      11_000,
    );
    expect(statuses).toContainEqual(
      expect.objectContaining({
        status: 'error',
        message: 'Tinymist live preview stopped responding.',
      }),
    );
    expect(await lsp.startPreview(main)).toEqual(preview);
    const opens = (await messages()).filter(
      ({ method }) => method === 'textDocument/didOpen',
    );
    expect(opens).toHaveLength(2);
    expect(opens[1].pid).not.toBe(opens[0].pid);
    expect(opens[1].params.textDocument).toMatchObject({
      text: 'latest unsaved draft',
      version: 3,
    });
  },
  12_000,
);

test.skipIf(!existsSync(bundled))(
  'formats and opens an HTTP and WebSocket preview with bundled Tinymist',
  async () => {
    await lsp.ensureWorkspace('real', root);
    await lsp.openDocument(main, '= A paper\n#let answer=42\n#answer\n', 1);
    expect(await lsp.format(main)).not.toHaveLength(0);
    const preview = await lsp.startPreview(main);
    const response = await fetch(preview.url);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('ziegel-preview-bridge');
    expect(html).toContain(
      'svgDoc.impl.pixelPerPt = 1; svgDoc.setPartialRendering(true);',
    );
    expect(html).toContain(
      'const heightMargin = this.isContentPreview ? 6 * scale : 8 * scale;',
    );
    await lsp.scrollPreview(main, position, main);
    expect(html).toContain(
      'new URL(window.location.pathname, window.location.href)',
    );
    const ws = new WebSocket(preview.url.replace(/^http:/, 'ws:'));
    try {
      const message = await new Promise((resolve, reject) => {
        ws.addEventListener('open', () => ws.send('current'), { once: true });
        ws.addEventListener('message', (event) => resolve(event.data), {
          once: true,
        });
        ws.addEventListener(
          'error',
          () => reject(new Error('Tinymist WebSocket handshake failed.')),
          { once: true },
        );
      });
      expect(message).toBeDefined();
    } finally {
      ws.close();
      await lsp.killPreview(main);
    }
    expect((await fetch(preview.url)).status).toBe(404);
  },
  15_000,
);

test.skipIf(!existsSync(bundled))(
  'previews a template after deleting and recreating its component folder',
  async () => {
    const workspaces = new WorkspaceManager({
      registryDir: join(root, 'registry'),
      onTypstFilesCreated: (workspaceId, path, paths) => {
        void lsp.invalidateFiles(workspaceId, path, paths).catch(console.warn);
      },
    });
    const { path, workspace } = await workspaces.createWorkspace(
      join(root, 'paper'),
      'Paper',
    );
    await lsp.ensureWorkspace(workspace.meta.id, path);
    const { content, components } = generateTypstTemplateFiles(
      main,
      createDefaultTemplateOptions({ title: 'Paper', bibliography: false }),
    );
    const expectPreviewDocument = async () => {
      const { url } = await lsp.startPreview(main);
      const ws = new WebSocket(url.replace(/^http:/, 'ws:'));
      ws.binaryType = 'arraybuffer';
      let rendered = false;
      ws.addEventListener('open', () => ws.send('current'), { once: true });
      ws.addEventListener('message', ({ data }) => {
        if (data instanceof ArrayBuffer) {
          const prefix = Buffer.from(data, 0, Math.min(data.byteLength, 8));
          rendered ||= /^(new,|diff-v1,)/.test(prefix.toString());
        }
      });
      try {
        await waitForCount(() => Number(rendered), 1);
      } finally {
        ws.close();
      }
    };

    try {
      await workspaces.createTypstFile(main, content, components);
      await lsp.openDocument(main, content, 1);
      await expectPreviewDocument();

      await workspaces.deleteTypstFile('typst/components');
      await waitForCount(
        () =>
          Number(
            diagnostics.some(
              (event) =>
                event.path === main &&
                event.diagnostics.some(({ message }) =>
                  message.includes('file not found'),
                ),
            ),
          ),
        1,
      );
      await workspaces.deleteTypstFile(main);
      await lsp.killPreview(main);
      await lsp.closeDocument(main);

      await workspaces.createTypstFile(main, content, components);
      await lsp.openDocument(main, content, 1);
      await expectPreviewDocument();
    } finally {
      await workspaces.closeWorkspace();
    }
  },
  15_000,
);

test.skipIf(!existsSync(bundled))(
  'preserves the include trace on an error published for a different file',
  async () => {
    const chapter = 'typst/chapter.typ';
    const unrelated = 'typst/unrelated.typ';
    const source = '#include "chapter.typ"';
    await writeFile(join(root, main), source);
    await writeFile(join(root, chapter), '#undefined_variable');
    await writeFile(join(root, unrelated), '= Independent');
    await lsp.ensureWorkspace('real', root);
    await lsp.openDocument(main, source, 1);
    await lsp.startPreview(main);
    await lsp.startPreview(unrelated);
    await waitForCount(
      () => Number(diagnostics.some(({ path }) => path === chapter)),
      1,
    );
    expect(
      diagnostics.find(({ path }) => path === chapter)?.diagnostics,
    ).toEqual([
      expect.objectContaining({
        severity: 'error',
        file: chapter,
        relatedPaths: [main],
        line: 1,
      }),
    ]);
  },
  15_000,
);

test.skipIf(process.platform === 'win32')(
  'focuses active Typst documents, replays focus on restart, and scopes preview scrolling',
  async () => {
    const messages = await fakeLsp();
    const second = 'typst/second.typ';
    await writeFile(join(root, second), '= Second\n');
    await lsp.ensureWorkspace('one', root);
    await lsp.openDocument(main, '= Main\n', 1);
    await lsp.openDocument(second, '= Second\n', 2);
    await lsp.focusDocument(second);
    await lsp.focusDocument(second);
    await lsp.startPreview(main);
    await lsp.startPreview(second);

    await lsp.scrollPreview(second, { line: 1, character: 0 }, [second]);
    await lsp.scrollPreview(second, { line: 1, character: 0 }, []);

    const log = await messages();
    const pins = log.filter(
      (entry) => entry.params?.command === 'tinymist.pinMain',
    );
    expect(pins).toHaveLength(1);
    expect(pins[0].params.arguments).toEqual([join(root, second)]);

    const scrolls = log.filter(
      (entry) => entry.params?.command === 'tinymist.scrollPreview',
    );
    expect(scrolls).toHaveLength(1);
    expect(scrolls[0].params.arguments[0]).toBe(join(root, second));

    await expect(lsp.hover(main, { ...position, line: 8 })).rejects.toThrow(
      'Tinymist exited',
    );
    await waitForCount(
      () => statuses.filter(({ status }) => status === 'ready').length,
      4,
    );
    const pinsAfterRestart = (await messages()).filter(
      (entry) => entry.params?.command === 'tinymist.pinMain',
    );
    expect(pinsAfterRestart).toHaveLength(2);
    expect(pinsAfterRestart[1].params.arguments).toEqual([join(root, second)]);
  },
);

test.skipIf(!existsSync(bundled))(
  'keeps two live previews isolated and reports diagnostics for a focused second document',
  async () => {
    const first = 'typst/first.typ';
    const second = 'typst/second.typ';
    const firstText = '= First Document\nHello from first.\n';
    const secondText =
      '= Second Document\n#pagebreak()\n= Page Two\n#pagebreak()\n= Page Three\n';
    await writeFile(join(root, first), firstText);
    await writeFile(join(root, second), secondText);
    await lsp.ensureWorkspace('real', root);
    await lsp.openDocument(first, firstText, 1);
    await lsp.focusDocument(first);
    const firstPreview = await lsp.startPreview(first);

    await lsp.openDocument(second, secondText, 2);
    const secondPreview = await lsp.startPreview(second);

    const readSize = (url: string) =>
      new Promise<number>((resolveSize, reject) => {
        const ws = new WebSocket(url.replace(/^http:/, 'ws:'));
        ws.binaryType = 'arraybuffer';
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error('Timed out waiting for preview frame'));
        }, 5000);
        ws.addEventListener('open', () => ws.send('current'), { once: true });
        ws.addEventListener('message', ({ data }) => {
          if (!(data instanceof ArrayBuffer)) return;
          const head = Buffer.from(
            data,
            0,
            Math.min(data.byteLength, 4),
          ).toString('utf8');
          if (head === 'new,') {
            clearTimeout(timer);
            ws.close();
            resolveSize(data.byteLength);
          }
        });
      });

    const [sizeA, sizeB] = await Promise.all([
      readSize(firstPreview.url),
      readSize(secondPreview.url),
    ]);
    expect(sizeA).toBeGreaterThan(0);
    expect(sizeB).toBeGreaterThan(0);
    expect(sizeA).not.toBe(sizeB);

    // Focusing a third unpreviewed document still publishes live diagnostics
    // while both isolated previews stay active.
    const third = 'typst/third.typ';
    await writeFile(join(root, third), '#undefined_symbol\n');
    await lsp.openDocument(third, '#undefined_symbol\n', 3);
    await lsp.focusDocument(third);
    await waitForCount(
      () =>
        Number(
          diagnostics.some(
            (event) =>
              event.path === third &&
              event.diagnostics.some(({ severity }) => severity === 'error'),
          ),
        ),
      1,
    );
    expect(await readSize(firstPreview.url)).toBe(sizeA);
    expect(await readSize(secondPreview.url)).toBe(sizeB);
  },
  15_000,
);

test.skipIf(!existsSync(bundled))(
  'resolves /references.bib citations and isolates multi-file manuscripts in nested folders',
  async () => {
    const paperA = 'typst/2026/neurips/paper.typ';
    const introA = 'typst/2026/neurips/intro.typ';
    const paperB = 'typst/2026/icml/paper.typ';
    const brokenB = 'typst/2026/icml/broken.typ';
    await mkdir(join(root, 'typst', '2026', 'neurips'), { recursive: true });
    await mkdir(join(root, 'typst', '2026', 'icml'), { recursive: true });
    const paperAText =
      '= NeurIPS\n#include "intro.typ"\nSee @ziegel2026 here.\n#bibliography("/references.bib")\n';
    const introAText = 'See @ziegel2026 for details.\n';
    const paperBText =
      '= ICML\n#include "broken.typ"\n#bibliography("/references.bib")\n';
    const brokenBText = '#missing_helper()\n';
    await writeFile(join(root, paperA), paperAText);
    await writeFile(join(root, introA), introAText);
    await writeFile(join(root, paperB), paperBText);
    await writeFile(join(root, brokenB), brokenBText);

    await lsp.ensureWorkspace('real', root);
    await lsp.openDocument(paperA, paperAText, 1);
    await lsp.openDocument(introA, introAText, 1);
    await lsp.focusDocument(paperA);
    const previewA = await lsp.startPreview(paperA);
    expect(previewA.url).toContain('http://127.0.0.1:');

    // Go-to-definition on @ziegel2026 in a deeply nested file resolves /references.bib,
    // and completion inside an included chapter resolves the same citation key.
    let def: Awaited<ReturnType<typeof lsp.definition>> = null;
    const deadline = Date.now() + 3000;
    while (!def && Date.now() < deadline) {
      def = await lsp.definition(paperA, { line: 2, character: 6 });
      if (!def) await Bun.sleep(25);
    }
    expect(def).toMatchObject({
      kind: 'bib',
      path: 'references.bib',
      citekey: 'ziegel2026',
    });
    const completions = await lsp.complete(
      introA,
      { line: 0, character: 5 },
      '@',
    );
    expect(
      completions.some(
        (item) =>
          item.label === 'ziegel2026' ||
          item.labelDetails?.description === 'ziegel2026',
      ),
    ).toBe(true);

    // Starting a broken second multi-file manuscript publishes its error on brokenB
    // without attributing it to paperA.
    await lsp.openDocument(paperB, paperBText, 1);
    await lsp.openDocument(brokenB, brokenBText, 1);
    const previewB = await lsp.startPreview(paperB);
    expect(previewB.url).not.toBe(previewA.url);
    const brokenError = () =>
      diagnostics.find(
        (event) =>
          event.path === brokenB &&
          event.diagnostics.some(({ severity }) => severity === 'error'),
      );
    await waitForCount(() => Number(Boolean(brokenError())), 1);
    expect(
      diagnostics.some(
        (event) =>
          event.path === paperA &&
          event.diagnostics.some(({ severity }) => severity === 'error'),
      ),
    ).toBe(false);
    expect(brokenError()?.diagnostics).toContainEqual(
      expect.objectContaining({
        severity: 'error',
        file: brokenB,
        relatedPaths: [paperB],
      }),
    );
    await lsp.killPreview(paperB);
    expect(statuses.findLast(({ path }) => path === paperB)?.status).toBe(
      'disposed',
    );
    expect(statuses.findLast(({ path }) => path === paperA)).toMatchObject({
      status: 'ready',
      url: previewA.url,
    });
  },
  15_000,
);
