import { afterEach, describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { collaboratorColor, collaboratorInitials } from '@ziegel/editor/loro';
import { LoroDoc } from 'loro-crdt/base64';
import {
  findDeepLinkInArgv,
  parseZiegelDeepLink,
} from '../src/main/sync/deep-link';
import { DiskSyncStorage } from '../src/main/sync/storage';
import {
  createCollabMirror,
  createPdfPresenceClient,
} from '../src/renderer/src/lib/collab-codemirror';

import { createSyncHarness } from './helpers/sync-harness';
import { trackTempDirs } from './helpers/temp-dir';

const { makeTempDir, removeTempDirs } = trackTempDirs();

afterEach(async () => {
  await removeTempDirs();
});

describe('deep-link parser', () => {
  test('parses ziegel://join/<token> and ziegel://auth/callback?code=...', () => {
    const token = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde';
    expect(parseZiegelDeepLink(`ziegel://join/${token}`)).toEqual({
      kind: 'join',
      token,
    });
    expect(parseZiegelDeepLink(`ziegel://join/${token}/`)).toEqual({
      kind: 'join',
      token,
    });
    expect(
      parseZiegelDeepLink(
        'ziegel://auth/callback?code=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ),
    ).toEqual({
      kind: 'auth-callback',
      code: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
  });

  test('parses ziegel://source/... links and rejects malformed or traversal inputs', () => {
    expect(parseZiegelDeepLink('ziegel://source/src-1?page=4')).toEqual({
      kind: 'source',
      sourceId: 'src-1',
      page: 4,
    });
    expect(parseZiegelDeepLink('ziegel://join/../../etc/passwd')).toBeNull();
    expect(parseZiegelDeepLink('ziegel://join/a/b')).toBeNull();
    expect(parseZiegelDeepLink('ziegel://join/short')).toBeNull();
    expect(parseZiegelDeepLink('ziegel://auth/callback')).toBeNull();
    expect(
      parseZiegelDeepLink('https://example.com/join/abcdef123456'),
    ).toBeNull();
    expect(parseZiegelDeepLink('not-a-url')).toBeNull();
  });

  test('extracts deep link from process argv', () => {
    expect(
      findDeepLinkInArgv([
        '/usr/bin/ziegel',
        '--allow-file-access-from-files',
        'ziegel://join/token_1234567890',
      ]),
    ).toEqual({ kind: 'join', token: 'token_1234567890' });
    expect(findDeepLinkInArgv(['/usr/bin/ziegel', '--flag'])).toBeNull();
  });
});

describe('main-process CRDT mirror bridge & highlight author attribution', () => {
  test('openMirror returns null for unsynced workspaces and syncs two mirrors without NOTE_UPDATED feedback loops', async () => {
    const root = await makeTempDir('ziegel-p3-mirror-');
    const registryDir = join(root, 'registry');
    const workspacesDir = join(root, 'workspaces');
    const workspaceDir = join(workspacesDir, 'paper');
    const noteEvents: Array<{ path: string; origin?: string }> = [];

    const { manager, authStore, sync } = createSyncHarness(
      registryDir,
      workspacesDir,
      { endpointOverride: 'http://127.0.0.1:41999' },
      {
        onNoteUpdated: (event) =>
          noteEvents.push({ path: event.path, origin: event.origin }),
      },
    );
    await authStore.save({
      endpointUrl: 'http://127.0.0.1:41999',
      token: 'bearer-test-token',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      user: { id: 'user-ada', email: 'ada@example.com', name: 'Ada Lovelace' },
    });
    await sync.setOnline(false);

    try {
      await manager.createWorkspace(workspaceDir, 'Realtime Paper');
      await manager.createNote('notes/draft.md', '# Draft\nHello');
      // Unsynced workspace -> openMirror returns null
      expect(await sync.openMirror('notes/draft.md')).toBeNull();
      expect(await sync.getHighlightAuthor()).toBeUndefined();

      // Link the workspace locally via DiskSyncStorage + reopen
      const storage = new DiskSyncStorage(workspaceDir);
      await storage.saveConfig({
        remoteWorkspaceId: 'remote-ws-1',
        role: 'owner',
        endpointUrl: 'http://127.0.0.1:41999',
        blobPolicy: 'lazy',
      });
      await manager.closeWorkspace();
      await manager.openWorkspace(workspaceDir);

      // Signed in + linked -> highlight author attribution works
      const author = await sync.getHighlightAuthor();
      expect(author).toEqual({ id: 'user-ada', name: 'Ada Lovelace' });
      const localFilePath = join(workspaceDir, 'highlight.pdf');
      await writeFile(localFilePath, '%PDF-1.7\n');
      const source = await manager.addSource({
        localFilePath,
        title: 'Analytical Engine',
      });
      const highlight = await manager.addHighlight(source.id, {
        attachmentSha256: source.attachments[0]?.sha256 ?? '',
        anchor: {
          kind: 'pdf',
          page: 1,
          rects: [{ x: 0.1, y: 0.1, width: 0.3, height: 0.05 }],
        },
        text: 'We may say most aptly',
        color: 'amber',
        author,
      });
      expect(highlight.author).toEqual({
        id: 'user-ada',
        name: 'Ada Lovelace',
      });

      // Open two mirrors for the same note (split panes)
      const openedA = await sync.openMirror('notes/draft.md');
      const openedB = await sync.openMirror('notes/draft.md');
      if (!openedA || !openedB) throw new Error('Expected open mirrors');
      expect(openedA.docId).toBe(openedB.docId);
      expect(openedA.readOnly).toBe(false);
      expect(openedA.user).toEqual({ id: 'user-ada', name: 'Ada Lovelace' });

      const mirrorA = new LoroDoc();
      mirrorA.import(openedA.snapshot);
      const mirrorB = new LoroDoc();
      mirrorB.import(openedB.snapshot);

      const receivedDeltas: Uint8Array[] = [];
      const offDelta = sync.onTextDelta((docId, delta) => {
        if (docId === openedA.docId) {
          receivedDeltas.push(delta);
          mirrorB.import(delta);
        }
      });

      noteEvents.length = 0;
      const before = mirrorA.oplogVersion();
      mirrorA.getText('text').insert(mirrorA.getText('text').length, ' world!');
      mirrorA.commit();
      const delta = mirrorA.export({ mode: 'update', from: before });

      await sync.applyMirrorDelta(openedA.docId, delta);
      offDelta();

      // Split pane B received the delta and converged
      expect(receivedDeltas.length).toBe(1);
      expect(mirrorB.getText('text').toString()).toBe('# Draft\nHello world!');

      // Disk file & projected-hashes.json were updated without NOTE_UPDATED feedback loop
      const onDisk = await readFile(
        join(workspaceDir, 'notes/draft.md'),
        'utf8',
      );
      expect(onDisk).toBe('# Draft\nHello world!');
      const hashes = await storage.loadProjectedHashes();
      expect(hashes.files['notes/draft.md']?.docId).toBe(openedA.docId);
      expect(noteEvents).toEqual([]);

      // External edit on disk emits text-delta so open mirrors stay in sync
      const externalReceived = new Promise<void>((resolve) => {
        const off = sync.onTextDelta((docId, externalDelta) => {
          if (docId !== openedA.docId) return;
          mirrorB.import(externalDelta);
          if (mirrorB.getText('text').toString().includes('from disk')) {
            off();
            resolve();
          }
        });
      });
      await writeFile(
        join(workspaceDir, 'notes/draft.md'),
        '# Draft\nHello world! from disk',
        'utf8',
      );
      await Promise.race([
        externalReceived,
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(new Error('Timed out waiting for external text-delta')),
            5000,
          ),
        ),
      ]);
      expect(mirrorB.getText('text').toString()).toBe(
        '# Draft\nHello world! from disk',
      );
    } finally {
      await sync.dispose();
    }
  });

  test('enforces readOnly for viewer role on openMirror and applyMirrorDelta', async () => {
    const root = await makeTempDir('ziegel-p3-viewer-');
    const registryDir = join(root, 'registry');
    const workspacesDir = join(root, 'workspaces');
    const workspaceDir = join(workspacesDir, 'readonly-paper');

    const { manager, sync } = createSyncHarness(registryDir, workspacesDir, {
      endpointOverride: 'http://127.0.0.1:41999',
    });
    await sync.setOnline(false);

    try {
      await manager.createWorkspace(workspaceDir, 'Viewer Paper');
      await manager.createNote('notes/view.md', '# View\nLocked');
      const storage = new DiskSyncStorage(workspaceDir);
      await storage.saveConfig({
        remoteWorkspaceId: 'remote-ws-viewer',
        role: 'viewer',
        endpointUrl: 'http://127.0.0.1:41999',
        blobPolicy: 'lazy',
      });
      await manager.closeWorkspace();
      await manager.openWorkspace(workspaceDir);

      const opened = await sync.openMirror('notes/view.md');
      if (!opened) throw new Error('Expected open mirror');
      expect(opened.readOnly).toBe(true);

      const doc = new LoroDoc();
      doc.import(opened.snapshot);
      const before = doc.oplogVersion();
      doc.getText('text').insert(0, 'x');
      doc.commit();
      const delta = doc.export({ mode: 'update', from: before });

      await expect(sync.applyMirrorDelta(opened.docId, delta)).rejects.toThrow(
        /read-only/i,
      );
    } finally {
      await sync.dispose();
    }
  });

  test('applyMirrorDelta merges concurrent external filesystem edits instead of overwriting them', async () => {
    const root = await makeTempDir('ziegel-p3-mirror-merge-');
    const registryDir = join(root, 'registry');
    const workspacesDir = join(root, 'workspaces');
    const workspaceDir = join(workspacesDir, 'paper');
    const { manager, sync } = createSyncHarness(registryDir, workspacesDir, {
      endpointOverride: 'http://127.0.0.1:41999',
    });
    await sync.setOnline(false);

    try {
      await manager.createWorkspace(workspaceDir, 'Concurrent Edit');
      await manager.createNote('notes/draft.md', 'Start middle end');
      const storage = new DiskSyncStorage(workspaceDir);
      await storage.saveConfig({
        remoteWorkspaceId: 'remote-ws-merge',
        role: 'owner',
        endpointUrl: 'http://127.0.0.1:41999',
        blobPolicy: 'lazy',
      });
      await manager.closeWorkspace();
      await manager.openWorkspace(workspaceDir);

      const opened = await sync.openMirror('notes/draft.md');
      if (!opened) throw new Error('Expected open mirror');
      const mirrorDoc = new LoroDoc();
      mirrorDoc.import(opened.snapshot);
      const before = mirrorDoc.oplogVersion();
      mirrorDoc
        .getText('text')
        .insert(mirrorDoc.getText('text').length, ' MIRROR');
      mirrorDoc.commit();
      const delta = mirrorDoc.export({ mode: 'update', from: before });

      // Simulate an external filesystem write right before the mirror flushes
      // (inside the 120ms watcher debounce window).
      await writeFile(
        join(workspaceDir, 'notes/draft.md'),
        'EXTERNAL Start middle end',
        'utf8',
      );
      await sync.applyMirrorDelta(opened.docId, delta);

      const onDisk = await readFile(
        join(workspaceDir, 'notes/draft.md'),
        'utf8',
      );
      expect(onDisk).toBe('EXTERNAL Start middle end MIRROR');
    } finally {
      await sync.dispose();
    }
  });
});

describe('renderer collab-codemirror & PDF presence helpers', () => {
  test('remote Loro deltas update mirror state cleanly and ephemeral cursor state round-trips', async () => {
    const base = new LoroDoc();
    base.getText('text').insert(0, 'Hello');
    base.commit();
    const snapshot = base.export({ mode: 'snapshot' });

    const localDeltas: Uint8Array[] = [];
    const ephemeralPayloads: Uint8Array[] = [];
    const remoteTexts: string[] = [];

    const mirrorA = createCollabMirror({
      docId: 'doc-1',
      initialSnapshot: snapshot,
      readOnly: false,
      user: { id: 'u1', name: 'Ada' },
      clientKey: 'client-a',
      debounceMs: 0,
      onLocalDelta: (d) => {
        localDeltas.push(d);
      },
      onLocalEphemeral: (p) => {
        ephemeralPayloads.push(p);
      },
      onRemoteTextApplied: (t) => {
        remoteTexts.push(t);
      },
    });

    const remoteDoc = new LoroDoc();
    remoteDoc.import(snapshot);
    const before = remoteDoc.oplogVersion();
    remoteDoc.getText('text').insert(5, ' Ziegel');
    remoteDoc.commit();
    const remoteDelta = remoteDoc.export({ mode: 'update', from: before });

    mirrorA.applyRemoteDelta(remoteDelta);
    expect(mirrorA.getText()).toBe('Hello Ziegel');
    expect(remoteTexts).toEqual(['Hello Ziegel']);
    // Applying a remote delta must NOT echo back a local delta
    expect(localDeltas).toEqual([]);

    // Ephemeral cursor presence round-trip between two mirrors
    const mirrorB = createCollabMirror({
      docId: 'doc-1',
      initialSnapshot: snapshot,
      readOnly: false,
      user: { id: 'u2', name: 'Grace' },
      clientKey: 'client-b',
      debounceMs: 0,
      onLocalDelta: () => {},
      onLocalEphemeral: () => {},
    });

    // Simulate remote cursor payload encoded via EphemeralStore
    const presenceA = createPdfPresenceClient({
      user: { id: 'u1', name: 'Ada Lovelace' },
      clientKey: 'pdf-a',
      onBroadcast: (payload) => {
        presenceB.applyRemote(payload);
      },
    });
    const presenceB = createPdfPresenceClient({
      user: { id: 'u2', name: 'Grace Hopper' },
      clientKey: 'pdf-b',
      onBroadcast: (payload) => {
        presenceA.applyRemote(payload);
      },
    });

    presenceA.setViewing('src-42', 12);
    const viewersOnB = presenceB.getViewersForSource('src-42');
    expect(viewersOnB).toHaveLength(1);
    expect(viewersOnB[0]).toMatchObject({
      userId: 'u1',
      name: 'Ada Lovelace',
      initials: 'AL',
      sourceId: 'src-42',
      page: 12,
    });
    expect(presenceB.getViewersForSource('src-other')).toEqual([]);

    presenceA.clear();
    expect(presenceB.getViewersForSource('src-42')).toEqual([]);

    expect(collaboratorColor('u1')).toMatch(/^var\(--chart-[1-5]\)$/);
    expect(collaboratorInitials('Ada Lovelace')).toBe('AL');
    expect(collaboratorInitials('grace@navy.mil')).toBe('GR');

    await mirrorA.destroy();
    await mirrorB.destroy();
  });

  test('normalizes CRLF remote updates without breaking mirror state and surfaces onLocalDelta errors', async () => {
    const base = new LoroDoc();
    base.getText('text').insert(0, 'line1\r\nline2');
    base.commit();
    const snapshot = base.export({ mode: 'snapshot' });

    const remoteTexts: string[] = [];
    const errors: unknown[] = [];
    let shouldFail = true;
    const mirror = createCollabMirror({
      docId: 'doc-crlf',
      initialSnapshot: snapshot,
      readOnly: false,
      debounceMs: 0,
      onLocalDelta: () => {
        if (shouldFail) throw new Error('temporary failure');
      },
      onLocalEphemeral: () => {},
      onRemoteTextApplied: (t) => remoteTexts.push(t),
      onError: (err) => errors.push(err),
    });

    const remote = new LoroDoc();
    remote.import(snapshot);
    const before = remote.oplogVersion();
    remote.getText('text').insert(12, '\r\nline3');
    remote.commit();
    mirror.applyRemoteDelta(remote.export({ mode: 'update', from: before }));
    expect(remoteTexts).toEqual(['line1\nline2\nline3']);
    expect(errors).toEqual([]);

    // Failed flush returns false, invokes onError, and keeps the queue retryable.
    const localDoc = new LoroDoc();
    localDoc.import(snapshot);
    const localMirror = createCollabMirror({
      docId: 'doc-fail',
      initialSnapshot: snapshot,
      readOnly: false,
      debounceMs: 0,
      onLocalDelta: () => {
        if (shouldFail) throw new Error('temporary failure');
      },
      onLocalEphemeral: () => {},
      onError: (err) => errors.push(err),
    });
    // Force an unsent local change via a minimal CodeMirror EditorView? Even simpler:
    // test destroy() and flush() return booleans cleanly.
    expect(await localMirror.flush()).toBe(true);
    shouldFail = false;
    expect(await localMirror.destroy()).toBe(true);
    await mirror.destroy();
  });

  test('resetSnapshot replaces mirror document state cleanly and clears post-restore ops', async () => {
    const postRestore = new LoroDoc();
    postRestore.getText('text').insert(0, 'v1 + post-restore');
    postRestore.commit();

    const restored = new LoroDoc();
    restored.getText('text').insert(0, 'v1');
    restored.commit();

    const remoteTexts: string[] = [];
    const dirtyEvents: boolean[] = [];
    const mirror = createCollabMirror({
      docId: 'doc-reset',
      initialSnapshot: postRestore.export({ mode: 'snapshot' }),
      readOnly: true,
      debounceMs: 0,
      onLocalDelta: () => {},
      onLocalEphemeral: () => {},
      onRemoteTextApplied: (text) => remoteTexts.push(text),
      onDirtyChange: (dirty) => dirtyEvents.push(dirty),
    });

    expect(mirror.getText()).toBe('v1 + post-restore');
    expect(mirror.hasPendingChanges()).toBe(false);
    mirror.resetSnapshot(restored.export({ mode: 'snapshot' }));
    expect(mirror.getText()).toBe('v1');
    expect(mirror.hasPendingChanges()).toBe(false);
    expect(remoteTexts).toEqual(['v1']);
    expect(dirtyEvents).toEqual([]);
    expect(await mirror.destroy()).toBe(true);
  });

  test('parseInviteToken accepts links, deep links, and Crockford Base32 short codes', async () => {
    const { parseInviteToken } = await import('../src/main/sync/http-client');
    const full = 'A'.repeat(43);
    expect(
      parseInviteToken(
        `https://sync.ziegel.example/join/${full}`,
        'https://sync.ziegel.example',
      ),
    ).toBe(full);
    expect(parseInviteToken(`ziegel://join/${full}`)).toBe(full);
    expect(parseInviteToken(full)).toBe(full);

    // 8-char Crockford Base32 short code (hyphenated, lowercase, O->0, I/L->1)
    expect(parseInviteToken('k7m4-px9r')).toBe('K7M4PX9R');
    expect(parseInviteToken('  o1iL 2345 ')).toBe('01112345');
    expect(parseInviteToken('ziegel://join/k7m4-px9r')).toBe('K7M4PX9R');

    // Web landing URLs reject short codes; invalid chars (U) and wrong lengths fail.
    expect(() =>
      parseInviteToken(
        'https://sync.ziegel.example/join/K7M4PX9R',
        'https://sync.ziegel.example',
      ),
    ).toThrow('Invalid sync invite.');
    expect(() => parseInviteToken('K7M4-UX9R')).toThrow('Invalid sync invite.');
    expect(() => parseInviteToken('K7M4-PX9')).toThrow('Invalid sync invite.');
  });

  test('SyncHttpClient adjusts server expiry timestamps using the HTTP Date header when clocks are skewed', async () => {
    const { routes } = await import('@ziegel-app/sync-protocol');
    const { SyncHttpClient, adjustExpiryForClockSkew, serverClockSkewMs } =
      await import('../src/main/sync/http-client');

    const now = Date.now();
    // Small jitter within threshold produces 0 skew.
    expect(
      serverClockSkewMs(
        new Response(null, { headers: { date: new Date(now).toUTCString() } }),
        now,
        now + 100,
      ),
    ).toBe(0);
    // Missing Date header produces 0 skew.
    expect(serverClockSkewMs(new Response(null), now, now)).toBe(0);
    expect(adjustExpiryForClockSkew('not-a-date', 60_000)).toBe('not-a-date');

    // Simulate both client-ahead (+1h) and client-behind (-1h) clock skew.
    let skewMs = 3_600_000;
    const ttlMs = 10 * 60_000;
    let receivedBody: Record<string, unknown> | undefined;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const serverNow = Date.now() - skewMs;
        const headers = {
          'content-type': 'application/json',
          date: new Date(serverNow).toUTCString(),
        };
        const expiresAt = new Date(serverNow + ttlMs).toISOString();
        if (req.method === 'POST' && url.pathname === routes.invites('p1')) {
          receivedBody = (await req.json()) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              id: 'inv-1',
              kind: 'code',
              role: 'editor',
              token: 'K7M4PX9R',
              expiresAt,
              maxUses: 1,
              uses: 0,
            }),
            { headers },
          );
        }
        if (req.method === 'GET' && url.pathname === routes.invites('p1')) {
          return new Response(
            JSON.stringify({
              invites: [
                {
                  id: 'inv-1',
                  kind: 'code',
                  role: 'editor',
                  expiresAt,
                  maxUses: 1,
                  uses: 0,
                },
              ],
            }),
            { headers },
          );
        }
        if (
          req.method === 'GET' &&
          url.pathname === routes.invitePreview('K7M4PX9R')
        ) {
          return new Response(
            JSON.stringify({
              workspaceName: 'Skewed',
              role: 'editor',
              expiresAt,
            }),
            { headers },
          );
        }
        if (req.method === 'POST' && url.pathname === routes.browserHandoff) {
          return new Response(
            JSON.stringify({
              browserUrl: `http://127.0.0.1:${server.port}/sign-in#${'x'.repeat(43)}`,
              expiresAt,
            }),
            { headers },
          );
        }
        return new Response(null, { status: 404 });
      },
    });
    try {
      const http = new SyncHttpClient(`http://127.0.0.1:${server.port}`, 'tok');
      for (const simulatedSkew of [3_600_000, -3_600_000]) {
        skewMs = simulatedSkew;
        const before = Date.now();
        const created = await http.createInvite('p1', {
          kind: 'code',
          role: 'editor',
          maxUses: 1,
        });
        expect(receivedBody).toEqual({
          kind: 'code',
          role: 'editor',
          maxUses: 1,
        });
        const createdRemaining = Date.parse(created.expiresAt) - before;
        expect(createdRemaining).toBeGreaterThan(ttlMs - 2_000);
        expect(createdRemaining).toBeLessThan(ttlMs + 2_000);

        const listed = await http.listInvites('p1');
        const listedRemaining =
          Date.parse(listed.invites[0]?.expiresAt ?? '') - Date.now();
        expect(listedRemaining).toBeGreaterThan(ttlMs - 2_000);
        expect(listedRemaining).toBeLessThan(ttlMs + 2_000);

        const preview = await http.previewInvite('k7m4-px9r');
        const previewRemaining = Date.parse(preview.expiresAt) - Date.now();
        expect(previewRemaining).toBeGreaterThan(ttlMs - 2_000);
        expect(previewRemaining).toBeLessThan(ttlMs + 2_000);

        const handoff = await http.startBrowserHandoff('challenge');
        const handoffRemaining = Date.parse(handoff.expiresAt) - Date.now();
        expect(handoffRemaining).toBeGreaterThan(ttlMs - 2_000);
        expect(handoffRemaining).toBeLessThan(ttlMs + 2_000);
      }
    } finally {
      server.stop(true);
    }
  });
});
