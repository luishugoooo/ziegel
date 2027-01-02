import { expect, test } from 'bun:test';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SettingsStore } from '../src/main/settings-store';
import { SyncAuthStore } from '../src/main/sync/auth-store';
import { DiskSyncStorage } from '../src/main/sync/storage';
import { SyncService } from '../src/main/sync/sync-service';
import { WorkspaceManager } from '../src/main/workspace-manager';
import type { SyncStatus } from '../src/shared/ipc';

const serverRepo = [
  Bun.env.ZIEGEL_SYNC_REPO,
  resolve(import.meta.dir, '../../../../../.t3/workspaces/ziegel-sync'),
  resolve(import.meta.dir, '../../../../ziegel-sync'),
].find((path) => path && existsSync(join(path, 'deploy/backup.sh')));

function samplePdf(label: string) {
  let content = `%PDF-1.7\n% ${label}\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] >>',
  ];
  const offsets = objects.map((object, index) => {
    const offset = content.length;
    content += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const start = content.length;
  content += 'xref\n0 4\n0000000000 65535 f \n';
  for (const offset of offsets)
    content += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return `${content}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
}

const pdf = samplePdf('First PDF');
const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
  'base64',
);
const rects = [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }];

async function until<T>(
  label: string,
  probe: () => T | undefined | Promise<T | undefined>,
) {
  const deadline = Date.now() + 15_000;
  do {
    const result = await probe();
    if (result !== undefined) return result;
    await Bun.sleep(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

async function command(args: string[], env = Bun.env) {
  const process = Bun.spawn(args, {
    cwd: serverRepo,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [status, out, errors] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  if (status !== 0)
    throw new Error(`${args.join(' ')} failed: ${out}${errors}`);
  return out;
}

function devStack(service: string, ...args: string[]) {
  return command([
    'docker',
    'compose',
    '-f',
    'deploy/docker-compose.dev.yml',
    'exec',
    '-T',
    service,
    ...args,
  ]);
}

function pg(sql: string) {
  return devStack(
    'postgres',
    'psql',
    '-XAt',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    'ziegel',
    '-d',
    'postgres',
    '-c',
    sql,
  );
}

function namespace(name: string, bucket = name) {
  const env = {
    ...Bun.env,
    DATABASE_URL: `postgres://ziegel:ziegel@127.0.0.1:${Bun.env.TEST_POSTGRES_PORT ?? '55432'}/${name}`,
    S3_BUCKET: bucket,
    S3_ENDPOINT: `http://127.0.0.1:${Bun.env.TEST_MINIO_PORT ?? '59000'}`,
    S3_REGION: 'us-east-1',
    S3_ACCESS_KEY_ID: 'ziegeldev',
    S3_SECRET_ACCESS_KEY: 'ziegeldev',
    HOST: '127.0.0.1',
    AUTH_SECRET: 'local-development-vertical-slice-secret',
    EMAIL_TRANSPORT: 'file',
    NODE_ENV: 'test',
    HTTP_REQUESTS_PER_MINUTE: '1000',
    COMPACTION_INTERVAL_MS: '100',
    COMPACTION_ROWS: '1',
  };
  return {
    env,
    async create() {
      await pg(`create database "${name}"`);
      if (bucket === name)
        await devStack('minio', 'mc', 'mb', `local/${bucket}`);
    },
    async remove() {
      const results = await Promise.allSettled([
        pg(`drop database if exists "${name}" with (force)`),
        ...(bucket === name
          ? [devStack('minio', 'mc', 'rb', '--force', `local/${bucket}`)]
          : []),
      ]);
      for (const result of results)
        if (result.status === 'rejected') console.warn(result.reason);
    },
    async archive(script: 'backup' | 'restore', directory: string) {
      await command([`deploy/${script}.sh`, directory], {
        ...env,
        SYNC_COMPOSE_FILE: resolve(
          serverRepo ?? '',
          'deploy/docker-compose.dev.yml',
        ),
        SYNC_ENV_FILE: resolve(serverRepo ?? '', '.env.example'),
        SYNC_POSTGRES_DB: name,
      });
    },
  };
}

async function startServer(env: ReturnType<typeof namespace>['env']) {
  const probe = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(null, { status: 204 }),
  });
  const url = `http://localhost:${probe.port}`;
  const port = String(probe.port);
  await probe.stop(true);
  const child = Bun.spawn([process.execPath, 'src/index.ts'], {
    cwd: serverRepo,
    env: { ...env, PORT: port, PUBLIC_URL: url },
    stdout: 'pipe',
    stderr: 'pipe',
  });

  let logs = '';
  // Keep both pipes drained. The file mailbox keeps links out of logs.
  const ended = Promise.all([
    child.exited,
    (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout)
        logs += decoder.decode(chunk, { stream: true });
    })(),
    (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stderr)
        decoder.decode(chunk, { stream: true });
    })(),
  ]);
  const stop = async () => {
    child.kill('SIGTERM');
    await ended;
  };
  try {
    await until('server startup', () => {
      if (child.exitCode !== null)
        throw new Error(`Sync server exited: ${logs}`);
      return /"event":"server_started","fields":\{"port":(\d+)/.exec(logs)?.[1];
    });
    await until('Postgres and MinIO readiness', async () =>
      (await fetch(new URL('/readyz', url))).ok ? true : undefined,
    );
    return {
      url,
      stop,
      async proof(email: string) {
        const dir = join(serverRepo ?? '', '.mail');
        for (const name of await readdir(dir)) {
          const path = join(dir, name);
          const text = await readFile(path, 'utf8');
          if (
            text.startsWith(`${email}\n`) &&
            text.includes(`${url}/verify#`)
          ) {
            await rm(path);
            return text.match(/#token=([\w-]+)/)?.[1];
          }
        }
        throw new Error('Missing local verification mail');
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function makeDesktop(scratch: string, name: string, url: string) {
  const registryDir = join(scratch, name);
  const getWorkspacesDir = () => join(registryDir, 'workspaces');
  const manager = new WorkspaceManager({ registryDir, getWorkspacesDir });
  const settings = new SettingsStore(registryDir);
  const key = randomBytes(32);
  const authStore = new SyncAuthStore(registryDir, {
    isEncryptionAvailable: () => true,
    encryptString(value) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      const ciphertext = Buffer.concat([
        cipher.update(value, 'utf8'),
        cipher.final(),
      ]);
      return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
    },
    decryptString(value) {
      const cipher = createDecipheriv(
        'aes-256-gcm',
        key,
        value.subarray(0, 12),
      );
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([
        cipher.update(value.subarray(28)),
        cipher.final(),
      ]).toString('utf8');
    },
  });
  const statuses: SyncStatus[] = [];
  let browserUrl: string | undefined;
  const sync = new SyncService({
    manager,
    settings,
    authStore,
    getWorkspacesDir,
    endpointOverride: url,
    appVersion: '0.1.0',
    openExternal: async (url) => {
      browserUrl = url;
    },
    onStatus: (status) => statuses.push(status),
  });
  return {
    manager,
    sync,
    statuses,
    registryDir,
    authStore,
    getBrowserUrl: () => browserUrl,
  };
}

type Desktop = Awaited<ReturnType<typeof makeDesktop>>;
type Server = Awaited<ReturnType<typeof startServer>>;

async function signIn(client: Desktop, server: Server, email: string) {
  await signInThroughHandoff(client, server, email);
  const credential = await client.authStore.load();
  expect(credential?.token).toBeTruthy();
  expect(
    await readFile(join(client.registryDir, 'sync-account.json'), 'utf8'),
  ).not.toContain(credential?.token ?? '');
}

async function signInThroughHandoff(
  client: Desktop,
  server: Server,
  email: string,
) {
  await client.sync.startBrowserSignIn();
  const browserUrl = new URL(client.getBrowserUrl() ?? '');
  expect(browserUrl.pathname).toBe('/sign-in');
  const browserPost = (endpoint: string, body: object, cookie = '') =>
    fetch(new URL(`/portal/${endpoint}`, browserUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: browserUrl.origin,
        cookie,
      },
      body: JSON.stringify(body),
    });
  expect((await browserPost('register', { email })).ok).toBe(true);
  const session = await browserPost('verify', {
    token: await server.proof(email),
    password: 'a unique test password',
    terms: true,
    version: 'local-preview',
  });
  expect(session.status).toBe(204);
  const cookie = session.headers
    .getSetCookie()
    .map((entry) => entry.split(';')[0])
    .join('; ');
  const { user } = (await (await browserPost('state', {}, cookie)).json()) as {
    user: { id: string };
  };
  const result = await browserPost(
    'finish',
    { id: browserUrl.hash.slice(1), accountId: user.id },
    cookie,
  );
  expect(result.ok).toBe(true);
  const { code } = (await result.json()) as { code: string };
  expect((await client.sync.completeBrowserSignIn(code)).user?.email).toBe(
    email,
  );
  await expect(client.sync.completeBrowserSignIn(code)).rejects.toThrow(
    'Start a new browser sign-in.',
  );
}

const inviteOptions = {
  role: 'editor',
  maxUses: 1,
} as const;
function invite(client: Desktop) {
  return client.sync.createInvite({
    ...inviteOptions,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
}

async function published(root: string) {
  const storage = new DiskSyncStorage(root);
  await until('hosted acknowledgements', async () =>
    (await storage.listOutbox('')).length === 0 ? true : undefined,
  );
}

test.skipIf(!serverRepo)(
  'hosted desktop sync converges and restores a Postgres backup against existing MinIO blobs',
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'ziegel-hosted-sync-'));
    const run = randomBytes(8).toString('hex');
    const sourceStorage = namespace(`vertical${run}`);
    const restoreStorage = namespace(
      `restore${run}`,
      sourceStorage.env.S3_BUCKET,
    );
    let app: Server | undefined;
    let restored: Server | undefined;
    const clients: Desktop[] = [];
    try {
      await sourceStorage.create();
      await command(
        [process.execPath, 'src/storage/migrate.ts'],
        sourceStorage.env,
      );
      app = await startServer(sourceStorage.env);
      const owner = await makeDesktop(scratch, 'owner', app.url);
      const editor = await makeDesktop(scratch, 'editor', app.url);
      clients.push(owner, editor);
      await signIn(owner, app, 'owner@example.test');
      const label = 'Research from two desks';
      const original = await owner.manager.createManagedWorkspace(label);
      const root = original.path;
      const collection = await owner.manager.addCollection({ name: 'Methods' });
      const file = join(scratch, 'paper.pdf');
      await writeFile(file, pdf);
      const imported = await owner.manager.importAttachmentFromPath(file, {
        collectionId: collection.id,
      });
      if (imported.status !== 'imported')
        throw new Error('Expected a new PDF source');
      const { source } = imported;
      const highlight = await owner.manager.addHighlight(source.id, {
        attachmentSha256: source.attachments[0]?.sha256 ?? '',
        anchor: { kind: 'pdf', page: 1, rects },
        text: 'First observation',
        color: 'amber',
      });
      const { path: notePath } = await owner.manager.createNote(
        'notes/ideas.md',
        `![[hl:${highlight.id}]]\n`,
      );
      const originalNote = await owner.manager.readNote(notePath);
      expect(originalNote).toContain(highlight.id);
      await owner.manager.createTypstFile('typst/main.typ', '= Research\n');
      await writeFile(join(root, 'typst', 'figure.png'), image);
      await mkdir(join(root, 'notes', 'assets'), { recursive: true });
      await writeFile(join(root, 'notes', 'assets', 'clipping.png'), image);
      const hosted = await owner.sync.shareActiveWorkspace();
      await published(root);
      expect(owner.sync.getStatus()).toMatchObject({
        state: 'ready',
        remoteWorkspaceId: hosted.id,
      });

      const { token } = await invite(owner);
      const link = new URL(`/join/${token}`, app.url).href;
      const landing = await fetch(link, { redirect: 'manual' });
      expect(landing.status).toBe(200);
      expect(await landing.text()).not.toContain(label);
      expect(landing.headers.get('referrer-policy')).toBe('no-referrer');
      await signIn(editor, app, 'editor@example.test');
      expect(await editor.sync.previewInvite(link)).toMatchObject({
        workspaceName: label,
        role: 'editor',
      });
      const shortInvite = await owner.sync.createInvite({
        kind: 'code',
        role: 'editor',
        maxUses: 1,
      });
      expect(shortInvite.kind).toBe('code');
      expect(shortInvite.token).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
      const formattedShort = `${shortInvite.token.slice(0, 4).toLowerCase()}-${shortInvite.token.slice(4).toLowerCase()}`;
      expect(await editor.sync.previewInvite(formattedShort)).toMatchObject({
        workspaceName: label,
        role: 'editor',
      });
      const custom = join(scratch, 'chosen-workspace');
      await mkdir(custom);
      const replica = await editor.sync.joinWorkspace({
        tokenOrUrl: formattedShort,
        customFolderPath: custom,
      });
      expect(replica.path).toBe(custom);
      expect(replica.workspace.meta.id).toBe(original.workspace.meta.id);
      expect(replica.workspace.collections).toMatchObject([
        { id: collection.id, name: 'Methods' },
      ]);
      const paths = [
        '.ziegel/workspace.json',
        `.ziegel/sources/${source.id}.json`,
        notePath,
        'typst/main.typ',
        'typst/figure.png',
        'notes/assets/clipping.png',
      ];
      await until(
        'clone assets materialized',
        () =>
          paths.every((path) => existsSync(join(custom, path))) || undefined,
      );
      for (const path of paths)
        expect(await readFile(join(custom, path))).toEqual(
          await readFile(join(root, path)),
        );
      expect(await editor.manager.deriveBibliography()).toBe(
        await owner.manager.deriveBibliography(),
      );
      const pdfPath = source.attachments[0]?.path ?? '';
      expect(existsSync(join(custom, pdfPath))).toBe(false);
      expect(await editor.manager.resolveAttachmentPath(source.id)).toBe(
        join(custom, pdfPath),
      );
      expect(
        Buffer.from((await editor.manager.readPdf(source.id)) ?? []).toString(),
      ).toBe(pdf);

      await Promise.all([
        owner.sync.setOnline(false),
        editor.sync.setOnline(false),
      ]);
      const newerHighlight = await owner.manager.addHighlight(source.id, {
        attachmentSha256: source.attachments[0]?.sha256 ?? '',
        anchor: { kind: 'pdf', page: 1, rects },
        text: 'Offline highlight',
        color: 'amber',
      });
      await owner.manager.writeTypstFile(
        'typst/main.typ',
        '= Research\nOwner draft\n',
      );
      await editor.manager.writeNote(
        notePath,
        `Editor introduction\n\n${originalNote}`,
      );
      await editor.manager.writeTypstFile(
        'typst/main.typ',
        '// Editor preface\n= Research\n',
      );
      const secondFile = join(scratch, 'second.pdf');
      const secondPdf = samplePdf('Second PDF');
      await writeFile(secondFile, secondPdf);
      const secondImport =
        await owner.manager.importAttachmentFromPath(secondFile);
      if (secondImport.status !== 'imported')
        throw new Error('Expected a second PDF source');
      const { source: extra } = secondImport;
      const extraPdf = extra.attachments[0]?.path ?? '';
      await editor.sync.setBlobPolicy('offline-all');
      await Promise.all([
        editor.sync.setOnline(true),
        owner.sync.setOnline(true),
      ]);
      await Promise.all([published(root), published(custom)]);
      await until('converged files and offline PDF', async () => {
        if (!existsSync(join(custom, extraPdf))) return;
        const note = await editor.manager.readNote(notePath);
        const typst = await readFile(join(custom, 'typst/main.typ'), 'utf8');
        if (
          !note?.includes(newerHighlight.id) &&
          note.includes('Editor introduction') &&
          typst.includes('Editor preface') &&
          typst.includes('Owner draft') &&
          note === (await owner.manager.readNote(notePath)) &&
          typst === (await readFile(join(root, 'typst/main.typ'), 'utf8'))
        )
          return true;
      });
      const converged = [
        ...paths,
        `.ziegel/sources/${extra.id}.json`,
        pdfPath,
        extraPdf,
      ];
      for (const path of converged)
        expect(await readFile(join(custom, path))).toEqual(
          await readFile(join(root, path)),
        );

      // Queue a real desktop write offline so receipt timing cannot affect the downgrade test.
      await editor.sync.setOnline(false);
      const privateDraft = 'Unsent editor draft';
      const sharedNote = await editor.manager.readNote(notePath);
      await editor.manager.writeNote(
        notePath,
        `${sharedNote}\n${privateDraft}\n`,
      );
      const editorStorage = new DiskSyncStorage(custom);
      const pending = await editorStorage.listOutbox('');
      expect(pending.length).toBeGreaterThan(0);
      const { members } = await owner.sync.listMembers();
      const member = members.find(({ role }) => role === 'editor');
      if (!member) throw new Error('Editor membership is missing');
      // Reconnecting as a viewer must keep the outbox intact.
      await owner.sync.updateMemberRole(member.userId, 'viewer');
      await editor.sync.setOnline(true);
      await until('viewer handshake', () =>
        editor.sync.getStatus().role === 'viewer' ? true : undefined,
      );
      await owner.sync.updateMemberRole(member.userId, 'editor');
      await until('live editor role', () =>
        editor.sync.getStatus().role === 'editor' ? true : undefined,
      );
      await published(custom);
      const liveDraft = 'Another unsent editor draft';
      await editor.sync.setOnline(false);
      await editor.manager.writeNote(notePath, `${sharedNote}\n${liveDraft}\n`);
      await owner.sync.updateMemberRole(member.userId, 'viewer');
      await editor.sync.setOnline(true);
      await until('viewer role persisted', async () =>
        (await editorStorage.loadConfig())?.role === 'viewer'
          ? true
          : undefined,
      );
      expect((await editorStorage.listOutbox('')).length).toBeGreaterThan(0);
      await expect(
        editor.manager.writeNote(notePath, 'Forbidden edit'),
      ).rejects.toThrow('read-only');
      expect(await editor.manager.readNote(notePath)).toContain(liveDraft);
      expect(await owner.manager.readNote(notePath)).not.toContain(liveDraft);

      await owner.sync.removeMember(member.userId);
      await until('live revocation and unlink', () =>
        editor.statuses.some(({ state }) => state === 'revoked') &&
        editor.sync.getStatus().state === 'unlinked'
          ? true
          : undefined,
      );
      expect(await editorStorage.loadConfig()).toBeUndefined();
      await editor.manager.closeWorkspace();
      expect(
        (await editor.manager.openWorkspace(custom)).workspace.meta.id,
      ).toBe(replica.workspace.meta.id);
      expect(await editor.manager.readNote(notePath)).toContain(liveDraft);
      expect(await editor.manager.readPdf(source.id)).not.toBeNull();

      const renamed = 'Research after collaboration';
      await owner.manager.renameWorkspace(renamed);
      const restoreInvite = await invite(owner);
      await until('hosted display rename', async () => {
        const preview = await owner.sync.previewInvite(restoreInvite.token);
        if (preview.workspaceName === renamed) return true;
      });
      await published(root);
      await owner.sync.setOnline(false);
      await app.stop();
      app = undefined;
      const backup = join(scratch, 'backup');
      await sourceStorage.archive('backup', backup);
      await restoreStorage.create();
      await restoreStorage.archive('restore', backup);
      restored = await startServer(restoreStorage.env);
      const third = await makeDesktop(scratch, 'restored', restored.url);
      clients.push(third);
      await signInThroughHandoff(third, restored, 'restored@example.test');
      const recovered = await third.sync.joinWorkspace({
        tokenOrUrl: restoreInvite.token,
        blobPolicy: 'offline-all',
      });
      expect(recovered.workspace.meta.id).toBe(original.workspace.meta.id);
      expect(
        recovered.workspace.sources.find(({ id }) => id === source.id)
          ?.highlights,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: highlight.id }),
          expect.objectContaining({ id: newerHighlight.id }),
        ]),
      );
      await until(
        'restored assets materialized',
        () =>
          converged.every((path) => existsSync(join(recovered.path, path))) ||
          undefined,
      );
      for (const path of converged)
        expect(await readFile(join(recovered.path, path))).toEqual(
          await readFile(join(root, path)),
        );
      expect(
        Buffer.from((await third.manager.readPdf(extra.id)) ?? []).toString(),
      ).toBe(secondPdf);
      expect(await third.manager.readNote(notePath)).not.toContain(liveDraft);
      await third.sync.leaveActiveWorkspace();
      expect(third.sync.getStatus().state).toBe('unlinked');
      expect((await third.manager.getActiveWorkspace())?.path).toBe(
        recovered.path,
      );
      expect(await third.manager.readPdf(source.id)).not.toBeNull();
      expect((await third.sync.signOut()).user).toBeUndefined();

      await owner.sync.unlinkActiveWorkspace();
      expect(owner.sync.getStatus().state).toBe('unlinked');
      expect(await owner.manager.readNote(notePath)).not.toContain(
        newerHighlight.id,
      );
    } finally {
      await Promise.allSettled(
        clients.map(async ({ manager, sync }) => {
          await manager.closeWorkspace();
          await sync.dispose();
        }),
      );
      await Promise.allSettled([app?.stop(), restored?.stop()]);
      await Promise.all([sourceStorage.remove(), restoreStorage.remove()]);
      await rm(scratch, { recursive: true, force: true });
    }
  },
  120_000,
);
