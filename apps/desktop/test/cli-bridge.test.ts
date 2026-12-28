import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SemanticPdfIndex } from '@ziegel/shared';
import { runCli } from '../../../packages/cli/src/index';
import { ConnectorServer } from '../src/main/connector-server';
import { SettingsStore } from '../src/main/settings-store';
import { WorkspaceManager } from '../src/main/workspace-manager';
import type { NoteUpdatedEvent, WorkspaceChangeEvent } from '../src/shared/ipc';

function blankLetterPdf(): Uint8Array {
  const header = Buffer.from('%PDF-1.7\n%âãÏÓ\n', 'latin1');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>',
  ];
  let body = '';
  const offsets = objects.map((object, index) => {
    const offset = header.length + body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const xref = `xref\n0 4\n0000000000 65535 f \n${offsets.join('')}`;
  const trailer = `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${header.length + body.length}\n%%EOF\n`;
  return Buffer.concat([header, Buffer.from(body + xref + trailer)]);
}

let scratch: string;
let userDataDir: string;
let openWorkspaceDir: string;
let closedWorkspaceDir: string;
let manager: WorkspaceManager;
let connector: ConnectorServer;
let workspaceEvents: WorkspaceChangeEvent[];
let noteEvents: NoteUpdatedEvent[];

async function execCli(
  argv: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(argv, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    cwd: options.cwd ?? openWorkspaceDir,
    env: options.env ?? {
      ZIEGEL_USER_DATA: userDataDir,
      HOME: scratch,
      XDG_CONFIG_HOME: join(scratch, 'empty-cfg'),
    },
  });
  return { exitCode, stdout, stderr };
}

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-cli-bridge-test-'));
  userDataDir = join(scratch, 'userData');
  openWorkspaceDir = join(scratch, 'open-workspace');
  closedWorkspaceDir = join(scratch, 'closed-workspace');
  await mkdir(userDataDir, { recursive: true });

  const settings = new SettingsStore(userDataDir);
  const authToken = await settings.ensureConnectorToken();

  workspaceEvents = [];
  noteEvents = [];
  manager = new WorkspaceManager({
    registryDir: userDataDir,
    onWorkspaceChange: (event) => workspaceEvents.push(event),
    onNoteUpdated: (event) => noteEvents.push(event),
  });

  // Create a closed workspace first, then create/activate the open workspace.
  await manager.createWorkspace(closedWorkspaceDir, 'Closed Workspace');
  await manager.createWorkspace(openWorkspaceDir, 'Live Desktop Workspace');

  // Seed two sources (one with a PDF attachment + cached Nosco index)
  const pdfPath = join(scratch, 'seed.pdf');
  const pdfBytes = blankLetterPdf();
  await writeFile(pdfPath, pdfBytes);
  const pdfSha = createHash('sha256').update(pdfBytes).digest('hex');

  await manager.addSource({
    title: 'Qualitative Coding with Local Tools',
    type: 'article',
    authors: [{ kind: 'person', first: 'Elena', last: 'Rossi' }],
    year: '2025',
    abstract: 'Qualitative study showing 3x faster coding turnaround.',
    tags: ['methods'],
    localFilePath: pdfPath,
  });
  await manager.addSource({
    title: 'Quantitative Citation Network Analysis',
    type: 'article',
    authors: [{ kind: 'person', first: 'Kenji', last: 'Sato' }],
    year: '2024',
    abstract: 'Statistical analysis of bibliographic coupling.',
    tags: ['networks'],
  });

  const semanticIndex: SemanticPdfIndex = {
    version: 2,
    sha256: pdfSha,
    extractedAt: '2026-01-10T00:00:00.000Z',
    engine: 'nosco',
    extractionStatus: 'complete',
    physicalPageCount: 1,
    failedPages: [],
    pageLabels: ['1'],
    document: {
      schema_version: 2,
      extraction_status: 'complete',
      physical_page_count: 1,
      sampled_pages: 1,
      failed_pages: [],
      page_labels: ['1'],
      xmp_diagnostics: [],
      header: {
        schema_version: 2,
        title: 'Qualitative Coding with Local Tools',
      },
      body: [
        {
          number: '3',
          title: 'Findings',
          elements: [
            {
              Paragraph: {
                text: 'Local-first annotation achieved 3x faster coding turnaround with zero sync conflicts.',
                bboxes: [{ page: 1, x: 72, y: 300, width: 468, height: 18 }],
              },
            },
          ],
        },
      ],
    },
  };
  await mkdir(join(openWorkspaceDir, '.ziegel', 'cache'), { recursive: true });
  await writeFile(
    join(openWorkspaceDir, '.ziegel', 'cache', `${pdfSha}.json`),
    JSON.stringify(semanticIndex, null, 2),
  );

  connector = new ConnectorServer(manager, {
    port: 0,
    runtimeFilePath: join(userDataDir, 'cli-bridge.json'),
    authToken,
    version: '0.1.0',
  });
  expect(await connector.start()).toBe(true);
});

afterEach(async () => {
  await connector.stop();
  await rm(scratch, { recursive: true, force: true });
});

describe('ConnectorServer CLI bridge integration', () => {
  test('auto-discovers running bridge via userData runtime descriptor and removes it on stop', async () => {
    const runtimeRaw = await readFile(
      join(userDataDir, 'cli-bridge.json'),
      'utf8',
    );
    expect(JSON.parse(runtimeRaw).port).toBe(connector.port);

    const status = await execCli(['status', '--json']);
    expect(status.exitCode).toBe(0);
    const payload = JSON.parse(status.stdout);
    expect(payload.mode).toBe('bridge');
    expect(payload.bridgeUrl).toBe(`http://127.0.0.1:${connector.port}`);
    expect(payload.counts.sources).toBe(2);

    await connector.stop();
    await expect(
      readFile(join(userDataDir, 'cli-bridge.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // After stopping desktop, CLI seamlessly falls back to standalone mode
    const afterStop = await execCli(['status', '--json']);
    expect(afterStop.exitCode).toBe(0);
    expect(JSON.parse(afterStop.stdout).mode).toBe('standalone');
  });

  test('routes highlights, tagging, smart collections, notes, and bib through live WorkspaceManager', async () => {
    workspaceEvents.length = 0;
    noteEvents.length = 0;

    // 1. Add highlight via bridge and verify live WorkspaceManager state + event
    const hlRes = await execCli([
      'highlights',
      'add',
      'rossi2025',
      '--text',
      '3x faster coding turnaround with zero sync conflicts',
      '--color',
      'blue',
      '--comment',
      'Headline result',
      '--json',
    ]);
    expect(hlRes.exitCode).toBe(0);
    const hlPayload = JSON.parse(hlRes.stdout);
    expect(hlPayload.mode).toBe('bridge');
    expect(hlPayload.anchorMethod).toBe('nosco-bbox');
    expect(hlPayload.highlight.color).toBe('slate');
    expect(hlPayload.highlight.section).toBe('Findings');

    const activeAfterHl = await manager.getActiveWorkspace();
    const rossi = activeAfterHl?.workspace.sources.find(
      (s) => s.id === hlPayload.sourceId,
    );
    expect(rossi?.highlights).toHaveLength(1);
    expect(rossi?.highlights[0].id).toBe(hlPayload.highlight.id);
    expect(
      workspaceEvents.some((ev) => ev.upsertedSources?.[0]?.id === rossi?.id),
    ).toBe(true);

    // 2. Batch tag qualitative paper + create smart collection via bridge
    const tagRes = await execCli([
      'sources',
      'tag',
      '--query',
      'qualitative',
      '--add',
      'qualitative',
      '--json',
    ]);
    expect(tagRes.exitCode).toBe(0);
    expect(JSON.parse(tagRes.stdout)).toMatchObject({
      mode: 'bridge',
      matched: 1,
      updated: 1,
    });

    const scRes = await execCli([
      'smart-collections',
      'create',
      'Qualitative Papers',
      '--tag',
      'qualitative',
      '--json',
    ]);
    expect(scRes.exitCode).toBe(0);
    expect(JSON.parse(scRes.stdout)).toMatchObject({
      mode: 'bridge',
      matchCount: 1,
    });

    const activeAfterSc = await manager.getActiveWorkspace();
    expect(activeAfterSc?.workspace.smartCollections).toHaveLength(1);
    expect(activeAfterSc?.workspace.smartCollections?.[0].name).toBe(
      'Qualitative Papers',
    );

    // 3. Create & append note via bridge and verify live note events
    const noteRes = await execCli([
      'notes',
      'create',
      'notes/synthesis.md',
      '--title',
      'Synthesis',
      '--embed-highlight',
      hlPayload.highlight.id,
      '--json',
    ]);
    expect(noteRes.exitCode).toBe(0);
    const appendRes = await execCli([
      'notes',
      'append',
      'synthesis',
      '--content',
      'Follow-up question for interviews.',
      '--json',
    ]);
    expect(appendRes.exitCode).toBe(0);
    expect(noteEvents.some((ev) => ev.path === 'notes/synthesis.md')).toBe(
      true,
    );
    expect(await manager.readNote('notes/synthesis.md')).toContain(
      'Follow-up question for interviews.',
    );

    // 4. Regenerate bibliography via bridge
    const bibRes = await execCli(['bib', '--write', '--json']);
    expect(bibRes.exitCode).toBe(0);
    expect(JSON.parse(bibRes.stdout).mode).toBe('bridge');
    expect(
      await readFile(join(openWorkspaceDir, 'references.bib'), 'utf8'),
    ).toContain('rossi2025');
  });

  test('enforces conflict safety: blocks --standalone on open workspace unless --force, allows standalone on unopened workspace', async () => {
    // Explicit --standalone on currently open workspace MUST fail without --force
    const blocked = await execCli(['status', '--standalone', '--json']);
    expect(blocked.exitCode).toBe(1);
    expect(JSON.parse(blocked.stderr).code).toBe('OPEN_WORKSPACE_CONFLICT');

    // With --force it is explicitly permitted
    const forced = await execCli([
      'status',
      '--standalone',
      '--force',
      '--json',
    ]);
    expect(forced.exitCode).toBe(0);
    expect(JSON.parse(forced.stdout)).toMatchObject({
      mode: 'standalone',
      forcedStandalone: true,
    });

    // Different unopened workspace runs safely in standalone mode even while Desktop is open on openWorkspaceDir
    const other = await execCli(['status', '--json'], {
      cwd: closedWorkspaceDir,
    });
    expect(other.exitCode).toBe(0);
    expect(JSON.parse(other.stdout)).toMatchObject({
      mode: 'standalone',
      workspace: { name: 'Closed Workspace' },
    });
  });

  test('rejects unauthorized, extension-token, and mismatched workspaceId requests on /api/cli/*', async () => {
    const base = `http://127.0.0.1:${connector.port}`;
    const unauth = await fetch(`${base}/api/cli/workspace`);
    expect(unauth.status).toBe(401);

    const extToken = (await new SettingsStore(userDataDir).get())
      .connectorToken;
    expect(extToken).toBeTruthy();
    expect(connector.cliAuthToken).not.toBe(extToken);

    // Runtime file stores the separate CLI token, not the extension token.
    const runtime = JSON.parse(
      await readFile(join(userDataDir, 'cli-bridge.json'), 'utf8'),
    );
    expect(runtime.token).toBe(connector.cliAuthToken);

    // Extension token must be rejected on /api/cli/*
    const extOnCli = await fetch(`${base}/api/cli/workspace`, {
      headers: { Authorization: `Bearer ${extToken}` },
    });
    expect(extOnCli.status).toBe(401);

    // CLI token must be rejected on browser extension endpoints
    const cliOnExt = await fetch(`${base}/api/match`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${connector.cliAuthToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ source: { title: 'Test' } }),
    });
    expect(cliOnExt.status).toBe(401);

    const mismatch = await fetch(`${base}/api/cli/collections/create`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${connector.cliAuthToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ workspaceId: 'wrong-workspace-id', name: 'Nope' }),
    });
    expect(mismatch.status).toBe(409);

    // Browser origins must be rejected on /api/cli/* even with a valid CLI token.
    const browserGet = await fetch(`${base}/api/cli/workspace`, {
      headers: {
        Authorization: `Bearer ${connector.cliAuthToken}`,
        Origin: 'http://localhost:3000',
      },
    });
    expect(browserGet.status).toBe(403);
    expect(browserGet.headers.get('access-control-allow-origin')).toBeNull();

    const browserPreflight = await fetch(`${base}/api/cli/workspace`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:3000',
      },
    });
    expect(browserPreflight.status).toBe(403);
    expect(
      browserPreflight.headers.get('access-control-allow-origin'),
    ).toBeNull();

    // --bridge-token overrides cli-bridge.json (and supports dash-prefixed tokens)
    const dashConnector = new ConnectorServer(manager, {
      port: 0,
      authToken: 'ext-tok',
      cliAuthToken: '-dash-prefixed-token',
      version: '0.1.0',
    });
    expect(await dashConnector.start()).toBe(true);
    try {
      const override = await execCli([
        'status',
        '--bridge-url',
        `http://127.0.0.1:${dashConnector.port}`,
        '--bridge-token',
        '-dash-prefixed-token',
        '--json',
      ]);
      expect(override.exitCode).toBe(0);
      expect(JSON.parse(override.stdout)).toMatchObject({
        mode: 'bridge',
        bridgeUrl: `http://127.0.0.1:${dashConnector.port}`,
      });
    } finally {
      await dashConnector.stop();
    }
  });

  test('derives sync read actor and highlight author server-side and ignores spoofed readerKey', async () => {
    let role: 'editor' | 'viewer' = 'editor';
    const syncedConnector = new ConnectorServer(manager, {
      port: 0,
      runtimeFilePath: join(userDataDir, 'cli-bridge.json'),
      authToken: 'ext-token',
      cliAuthToken: 'sync-cli-token',
      version: '0.1.0',
      getReadActor: async () => {
        if (role === 'viewer') {
          throw new Error('Viewers cannot update read status.');
        }
        return 'user-sync-42';
      },
      getHighlightAuthor: async () => ({
        id: 'user-sync-42',
        name: 'Ada Lovelace',
      }),
    });
    await connector.stop();
    expect(await syncedConnector.start()).toBe(true);
    try {
      const active = await manager.getActiveWorkspace();
      if (!active) throw new Error('Expected active workspace');
      const workspaceId = active.workspace.meta.id;
      const rossi = active.workspace.sources.find((s) =>
        s.citekey.startsWith('rossi2025'),
      );
      if (!rossi) throw new Error('Expected rossi2025 source');
      const base = `http://127.0.0.1:${syncedConnector.port}`;

      // Spoofed readerKey in /api/cli/sources/update must be ignored.
      const updResp = await fetch(`${base}/api/cli/sources/update`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sync-cli-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workspaceId,
          sourceId: rossi.id,
          read: true,
          readerKey: 'spoofed-actor',
        }),
      });
      expect(updResp.status).toBe(200);
      const updJson = await updResp.json();
      expect(updJson.source.readBy).toEqual(['user-sync-42']);

      // CLI reads the active readActor from /api/cli/workspace and recognizes read state.
      const listRead = await execCli(['sources', 'list', '--read', '--json']);
      expect(listRead.exitCode).toBe(0);
      expect(JSON.parse(listRead.stdout).count).toBe(1);

      const showRes = await execCli(['sources', 'show', 'rossi2025', '--json']);
      expect(showRes.exitCode).toBe(0);
      expect(JSON.parse(showRes.stdout).read).toBe(true);

      // Spoofed reader in /api/cli/sources/bulk must be ignored.
      const bulkResp = await fetch(`${base}/api/cli/sources/bulk`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sync-cli-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workspaceId,
          action: { kind: 'read', ids: [rossi.id], read: false },
          reader: 'spoofed-actor',
        }),
      });
      expect(bulkResp.status).toBe(200);
      expect(
        (await manager.getActiveWorkspace())?.workspace.sources.find(
          (s) => s.id === rossi.id,
        )?.readBy,
      ).toBeUndefined();

      // Highlight add stamps server-side author and ignores any spoofed input.author.
      const hlResp = await fetch(`${base}/api/cli/highlights/add`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sync-cli-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workspaceId,
          sourceId: rossi.id,
          input: {
            attachmentSha256: rossi.attachments[0].sha256,
            text: 'Server authored highlight',
            color: 'amber',
            author: { id: 'evil', name: 'Spoofer' },
            anchor: {
              kind: 'pdf',
              page: 1,
              rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
            },
          },
        }),
      });
      expect(hlResp.status).toBe(201);
      const hlJson = await hlResp.json();
      expect(hlJson.highlight.author).toEqual({
        id: 'user-sync-42',
        name: 'Ada Lovelace',
      });

      // Viewer role cannot update read state via bridge.
      role = 'viewer';
      const viewerResp = await fetch(`${base}/api/cli/sources/update`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sync-cli-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workspaceId,
          sourceId: rossi.id,
          read: true,
        }),
      });
      expect(viewerResp.status).toBe(400);
      expect((await viewerResp.json()).error).toContain('Viewers');
    } finally {
      await syncedConnector.stop();
    }
  });

  test('validates /api/cli/sources/bulk payloads and returns 400 on invalid shapes', async () => {
    const active = await manager.getActiveWorkspace();
    if (!active) throw new Error('Expected active workspace');
    const workspaceId = active.workspace.meta.id;
    const base = `http://127.0.0.1:${connector.port}`;
    const postBulk = (action: unknown) =>
      fetch(`${base}/api/cli/sources/bulk`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${connector.cliAuthToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ workspaceId, action }),
      });

    for (const invalidAction of [
      null,
      {},
      { kind: 'unknown', ids: ['a'] },
      { kind: 'delete', ids: [] },
      { kind: 'delete', ids: [123] },
      { kind: 'delete', ids: ['   '] },
      { kind: 'read', ids: ['a'], read: 'yes' },
      { kind: 'read', ids: [], read: true },
      { kind: 'tags', ids: ['a'], add: [], remove: [] },
      { kind: 'tags', ids: [], add: ['x'], remove: [] },
      { kind: 'tags', ids: ['a'], add: [''], remove: [] },
      { kind: 'collection', ids: ['a'], value: '', remove: false },
      { kind: 'collection', ids: ['a'], value: 'col', remove: 'no' },
      { kind: 'renameTag', tag: '', replacement: 'new' },
      { kind: 'renameTag', tag: 'old', replacement: '' },
      { kind: 'saveFilter', filter: { bad: true } },
      { kind: 'deleteFilter', id: '' },
    ]) {
      const resp = await postBulk(invalidAction);
      expect(resp.status).toBe(400);
    }
  });

  test('revalidates workspaceId inside the write lock for highlights, collections, and notes (TOCTOU)', async () => {
    const activeA = await manager.getActiveWorkspace();
    if (!activeA) throw new Error('Expected active workspace A');
    const workspaceAId = activeA.workspace.meta.id;
    const rossi = activeA.workspace.sources.find((s) =>
      s.citekey.startsWith('rossi2025'),
    );
    if (!rossi) throw new Error('Expected rossi2025 source');
    await manager.createNote('notes/shared.md', '# Shared\n');
    const colA = await manager.addCollection({ name: 'ColA' });
    const hlA = await manager.addHighlight(rossi.id, {
      attachmentSha256: rossi.attachments[0].sha256,
      text: 'Original',
      color: 'amber',
      anchor: {
        kind: 'pdf',
        page: 1,
        rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
      },
    });

    // Switch active workspace to closedWorkspaceDir so workspaceAId is now stale inside the lock.
    await manager.openWorkspace(closedWorkspaceDir);
    const activeB = await manager.getActiveWorkspace();
    if (!activeB) throw new Error('Expected active workspace B');
    const workspaceBId = activeB.workspace.meta.id;
    expect(workspaceBId).not.toBe(workspaceAId);

    // Direct calls with stale workspaceAId must be rejected inside WorkspaceManager's lock
    // without touching workspace B.
    await expect(
      manager.addCollection({ name: 'ShouldFail' }, workspaceAId),
    ).rejects.toThrow('The active workspace has changed.');
    await expect(
      manager.updateCollection(colA.id, { name: 'Nope' }, workspaceAId),
    ).rejects.toThrow('The active workspace has changed.');
    await expect(
      manager.deleteCollection(colA.id, workspaceAId),
    ).rejects.toThrow('The active workspace has changed.');
    await expect(
      manager.addNoteCollection({ name: 'ShouldFail' }, workspaceAId),
    ).rejects.toThrow('The active workspace has changed.');
    await expect(
      manager.addHighlight(
        rossi.id,
        {
          attachmentSha256: rossi.attachments[0].sha256,
          text: 'Stale',
          color: 'amber',
          anchor: {
            kind: 'pdf',
            page: 1,
            rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
          },
        },
        undefined,
        workspaceAId,
      ),
    ).rejects.toThrow('The active workspace has changed.');
    await expect(
      manager.updateHighlight(
        rossi.id,
        hlA.id,
        { color: 'sage' },
        workspaceAId,
      ),
    ).rejects.toThrow('The active workspace has changed.');
    await expect(
      manager.deleteHighlight(rossi.id, hlA.id, workspaceAId),
    ).rejects.toThrow('The active workspace has changed.');
    await expect(
      manager.createNote('notes/stale.md', 'content', undefined, workspaceAId),
    ).rejects.toThrow('The active workspace has changed.');
    await expect(
      manager.writeNote('notes/shared.md', 'overwrite', workspaceAId),
    ).rejects.toThrow('The active workspace has changed.');
    await expect(
      manager.appendNote('notes/shared.md', 'append', workspaceAId),
    ).rejects.toThrow('The active workspace has changed.');
    await expect(
      manager.updateNoteCollections('notes/shared.md', [], workspaceAId),
    ).rejects.toThrow('The active workspace has changed.');
    await expect(
      manager.readNote('notes/shared.md', workspaceAId),
    ).rejects.toThrow('The active workspace has changed.');

    // Verify Workspace B remained completely untouched.
    const afterB = await manager.getActiveWorkspace();
    expect(afterB?.workspace.collections).toHaveLength(0);
    expect(afterB?.workspace.noteCollections).toHaveLength(0);
    expect(afterB?.notes).toHaveLength(0);
  });

  test('executes concurrent notes append atomically via single bridge endpoint without lost updates', async () => {
    await manager.createNote('notes/log.md', '# Log\n');
    const active = await manager.getActiveWorkspace();
    if (!active) throw new Error('Expected active workspace');
    const workspaceId = active.workspace.meta.id;
    const base = `http://127.0.0.1:${connector.port}`;

    // Empty append payload returns 400.
    const badAppend = await fetch(`${base}/api/cli/notes/append`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${connector.cliAuthToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        workspaceId,
        path: 'notes/log.md',
        content: '   ',
      }),
    });
    expect(badAppend.status).toBe(400);

    // Run 5 concurrent appends via CLI/bridge and verify none are lost.
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        execCli([
          'notes',
          'append',
          'notes/log.md',
          '--content',
          `Entry #${n}`,
          '--json',
        ]),
      ),
    );
    for (const res of results) {
      expect(res.exitCode).toBe(0);
    }
    const finalContent = await manager.readNote('notes/log.md');
    for (const n of [1, 2, 3, 4, 5]) {
      expect(finalContent).toContain(`Entry #${n}`);
    }
  });

  test('bypasses probeBridge with --standalone --force and falls back gracefully when port is occupied by a non-Ziegel process', async () => {
    await connector.stop();
    let spyRequests = 0;
    let sentAuthorization = false;
    const foreignServer = createServer((req, res) => {
      sentAuthorization ||= !!req.headers.authorization;
      spyRequests++;
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('Some other local app');
    });
    await new Promise<void>((done) =>
      foreignServer.listen(0, '127.0.0.1', () => done()),
    );
    const foreignPort = (foreignServer.address() as AddressInfo).port;
    try {
      // Write a cli-bridge.json pointing at the non-Ziegel server with a live PID.
      await writeFile(
        join(userDataDir, 'cli-bridge.json'),
        JSON.stringify({
          port: foreignPort,
          pid: process.pid,
          token: 'stale-or-other',
          version: '0.1.0',
        }),
      );

      // 1. Auto mode falls back cleanly to standalone instead of hard-failing.
      const autoRes = await execCli(['status', '--json']);
      expect(autoRes.exitCode).toBe(0);
      expect(JSON.parse(autoRes.stdout).mode).toBe('standalone');
      expect(spyRequests).toBeGreaterThan(0);
      expect(sentAuthorization).toBe(false);

      // 2. Explicit --bridge-url against non-Ziegel server still reports an error.
      const explicitRes = await execCli([
        'status',
        '--bridge-url',
        `http://127.0.0.1:${foreignPort}`,
        '--bridge-token',
        'some-token',
        '--json',
      ]);
      expect(explicitRes.exitCode).toBe(1);
      expect(JSON.parse(explicitRes.stderr).code).toBe('BRIDGE_AUTH');

      // 3. --standalone --force bypasses probeBridge completely (0 HTTP hits).
      const beforeForce = spyRequests;
      const forceRes = await execCli([
        'status',
        '--standalone',
        '--force',
        '--bridge-url',
        `http://127.0.0.1:${foreignPort}`,
        '--bridge-token',
        'some-token',
        '--json',
      ]);
      expect(forceRes.exitCode).toBe(0);
      expect(JSON.parse(forceRes.stdout)).toMatchObject({
        mode: 'standalone',
        forcedStandalone: true,
      });
      expect(spyRequests).toBe(beforeForce);
    } finally {
      await new Promise<void>((done) => foreignServer.close(() => done()));
    }
  });
});
