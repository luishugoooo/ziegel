import { fromByteArray } from 'base64-js';
import { fetch } from 'expo/fetch';
import { randomUUID } from 'expo-crypto';
import { getDocumentAsync } from 'expo-document-picker';
import { File, FileMode, Paths } from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import { openDatabaseSync } from 'expo-sqlite';
import {
  type BearerSession,
  type ListProjectsResponse,
  routes,
  type WsTicketResponse,
} from '../../../packages/sync-protocol/src/rest';
import type { Device, Session } from './api';

const db = openDatabaseSync('ziegel.db');
db.execSync(
  'PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS records(scope TEXT,key TEXT,value TEXT NOT NULL, PRIMARY KEY(scope,key))',
);
// A PDF can be retained by several projects or a local import. Only the
// last unpin can move a downloaded copy back into evictable storage.
db.execSync(
  'CREATE TABLE IF NOT EXISTS retained(hash TEXT, scope TEXT, PRIMARY KEY(hash,scope))',
);
function retained(hash: string) {
  return !!db.getFirstSync('SELECT 1 FROM retained WHERE hash=? LIMIT 1', hash);
}
const authKey = 'ziegel.session';
function server(value: string) {
  const url = new URL(value.trim());
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Use an HTTPS server address.');
  return url.origin;
}
async function auth() {
  const raw = await SecureStore.getItemAsync(authKey);
  if (!raw) throw new Error('Sign in to Ziegel Sync.');
  return JSON.parse(raw) as Session & { token: string };
}
async function request<T>(
  path: string,
  body?: object,
  origin?: string,
): Promise<T> {
  const account = origin ? null : await auth();
  const response = await fetch(
    (account?.origin ?? server(origin ?? '')) + path,
    {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(account ? { Authorization: `Bearer ${account.token}` } : {}),
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(25000),
    },
  );
  if (!response.ok)
    throw new Error(
      (await response.json().catch(() => null))?.message ??
        `Sync returned ${response.status}.`,
    );
  return response.status === 204 ? (undefined as T) : await response.json();
}
function pdf(hash: string, pin: boolean) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid attachment.');
  return new File(pin ? Paths.document : Paths.cache, `${hash}.pdf`);
}
async function download(project: string, hash: string) {
  const permanent = pdf(hash, true),
    cache = pdf(hash, false);
  if (permanent.exists) return permanent.size;
  if (cache.exists) {
    const size = cache.size;
    if (retained(hash)) cache.moveSync(permanent);
    return size;
  }
  const { origin, token } = await auth();
  const tmp = new File(Paths.cache, `${randomUUID()}.part`);
  try {
    let response = await fetch(origin + routes.blob(project, hash), {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'manual',
    });
    if ([302, 303, 307].includes(response.status)) {
      const target = new URL(response.headers.get('location') ?? '', origin);
      if (target.protocol !== 'https:' || target.username || target.password)
        throw new Error('Invalid storage redirect.');
      response = await fetch(target.href, { redirect: 'error' });
    }
    if (!response.ok || !response.body)
      throw new Error('PDF is unavailable. Check your connection.');
    const reader = response.body.getReader();
    tmp.create();
    const output = tmp.open(FileMode.ReadWrite);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        await output.writeBytes(value);
      }
    } finally {
      output.close();
      reader.releaseLock();
    }
    if ((await tmp.digest('SHA-256')) !== hash)
      throw new Error('PDF checksum mismatch. Retry the download.');
    const destination = pdf(hash, retained(hash));
    if (!destination.exists) tmp.moveSync(destination);
    return destination.size;
  } finally {
    if (tmp.exists && tmp.name.endsWith('.part')) await tmp.delete();
  }
}
const pending = new Map<string, Promise<number>>();
export const device: Device = {
  async read(scope, key) {
    return (
      db.getFirstSync<{ value: string }>(
        'SELECT value FROM records WHERE scope=? AND key=?',
        scope,
        key,
      )?.value ?? null
    );
  },
  async rows(scope) {
    return db
      .getAllSync<{ key: string; value: string }>(
        'SELECT key,value FROM records WHERE scope=? ORDER BY rowid',
        scope,
      )
      .map(({ key, value }) => [key, value]);
  },
  async write(scope, rows) {
    db.withTransactionSync(() => {
      for (const [key, value] of rows) {
        if (value === null)
          db.runSync('DELETE FROM records WHERE scope=? AND key=?', scope, key);
        else
          db.runSync(
            'INSERT INTO records VALUES (?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value',
            scope,
            key,
            value,
          );
      }
    });
  },
  async session() {
    const raw = await SecureStore.getItemAsync(authKey);
    if (!raw) return null;
    const { origin, user } = JSON.parse(raw);
    return { origin, user };
  },
  async code(origin, email) {
    await request(routes.otpRequest, { email }, origin);
  },
  async login(origin, email, code) {
    const { token, user } = await request<BearerSession>(
      routes.otpVerify,
      { email, code },
      origin,
    );
    const account = { origin: server(origin), user };
    await SecureStore.setItemAsync(
      authKey,
      JSON.stringify({ ...account, token }),
    );
    return account;
  },
  async logout() {
    await request(routes.logout, {}).catch(() => {});
    await SecureStore.deleteItemAsync(authKey);
  },
  async projects() {
    return (await request<ListProjectsResponse>(routes.projects)).projects;
  },
  async socket(projectId) {
    const { ticket } = await request<WsTicketResponse>(routes.wsTicket, {
      projectId,
    });
    const url = new URL(routes.websocket, (await auth()).origin);
    url.protocol = 'wss:';
    url.searchParams.set('ticket', ticket);
    return url.href;
  },
  async pick() {
    const result = await getDocumentAsync({
      type: 'application/pdf',
      copyToCacheDirectory: true,
    });
    if (result.canceled) return null;
    const { uri, name } = result.assets[0];
    const file = new File(uri);
    const hash = await file.digest('SHA-256');
    const dest = pdf(hash, true);
    db.runSync('INSERT OR IGNORE INTO retained VALUES (?,?)', hash, 'import');
    if (!dest.exists) file.moveSync(dest);
    return { name, hash, size: dest.size };
  },
  async setPins(scope, hashes) {
    const next = new Set(hashes);
    const previous = db.getAllSync<{ hash: string }>(
      'SELECT hash FROM retained WHERE scope=?',
      scope,
    );
    db.withTransactionSync(() => {
      db.runSync('DELETE FROM retained WHERE scope=?', scope);
      for (const hash of next)
        db.runSync('INSERT INTO retained VALUES (?,?)', hash, scope);
    });
    for (const { hash } of previous) {
      if (next.has(hash) || retained(hash)) continue;
      const permanent = pdf(hash, true),
        cache = pdf(hash, false);
      if (permanent.exists && !cache.exists) permanent.moveSync(cache);
    }
  },
  async ensure(project, hash) {
    const running = pending.get(hash);
    if (running) {
      await running;
      return device.ensure(project, hash);
    }
    const job = download(project, hash);
    pending.set(hash, job);
    try {
      return await job;
    } finally {
      pending.delete(hash);
    }
  },
  async chunk(hash, offset) {
    const local = pdf(hash, true);
    const handle = (local.exists ? local : pdf(hash, false)).open(
      FileMode.ReadOnly,
    );
    try {
      handle.offset = offset;
      return fromByteArray(await handle.readBytes(384 * 1024));
    } finally {
      handle.close();
    }
  },
  async upload(project, hash) {
    const { origin, token } = await auth();
    const result = await pdf(hash, true).upload(
      origin + routes.blob(project, hash),
      {
        httpMethod: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/pdf',
        },
      },
    );
    if (result.status < 200 || result.status >= 300)
      throw new Error(`Upload failed (${result.status}).`);
  },
};
