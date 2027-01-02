import {
  type AccountPage,
  accountUrl,
  type InvitePreviewResponse,
  type ListWorkspacesResponse,
  type MeResponse,
  routes,
  type WsTicketResponse,
} from '@ziegel-app/sync-protocol';
import { fromByteArray } from 'base64-js';
import { fetch } from 'expo/fetch';
import {
  CryptoDigestAlgorithm,
  CryptoEncoding,
  digestStringAsync,
  getRandomBytesAsync,
  randomUUID,
} from 'expo-crypto';
import { getDocumentAsync } from 'expo-document-picker';
import { File, FileMode, Paths } from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import { openDatabaseSync } from 'expo-sqlite';
import { dismissAuthSession, openAuthSessionAsync } from 'expo-web-browser';
import { Linking } from 'react-native';
import type { BlobKind, Device, Session } from './api';
import { handoff } from './handoff';

const db = openDatabaseSync('ziegel.db');
db.execSync(
  'PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS records(scope TEXT,key TEXT,value TEXT NOT NULL, PRIMARY KEY(scope,key))',
);
// A PDF can be retained by several workspaces or a local import. Only the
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
  const localDev =
    url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !localDev) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Use an HTTPS server address.');
  return url.origin;
}
const SYNC_URL = server(
  process.env.EXPO_PUBLIC_SYNC_URL?.trim() || 'https://sync.ziegel.app',
);
async function auth() {
  const raw = await SecureStore.getItemAsync(authKey);
  if (!raw) throw new Error('Sign in to Ziegel Sync.');
  const session = JSON.parse(raw) as Session & { token: string };
  if (session.origin !== SYNC_URL) throw new Error('Sign in to this server.');
  return session;
}
async function request<T>(
  path: string,
  body?: object,
  unauthenticated = false,
): Promise<T> {
  const account = unauthenticated ? null : await auth();
  const response = await fetch((account?.origin ?? SYNC_URL) + path, {
    credentials: 'omit',
    method: body ? 'POST' : 'GET',
    headers: {
      ...(account ? { Authorization: `Bearer ${account.token}` } : {}),
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(25000),
  });
  if (response.status === 401 && account)
    throw new SessionExpired(account.token);
  if (!response.ok)
    throw new Error(
      (await response.json().catch(() => null))?.message ??
        `Sync returned ${response.status}.`,
    );
  return response.status === 204 ? (undefined as T) : await response.json();
}
function blobFile(hash: string, pin: boolean, kind: BlobKind = 'pdf') {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid attachment.');
  return new File(pin ? Paths.document : Paths.cache, `${hash}.${kind}`);
}
function openBlob(hash: string, kind: BlobKind) {
  const local = blobFile(hash, true, kind);
  const cached = blobFile(hash, false, kind);
  const file = local.exists ? local : cached;
  try {
    return file.open(FileMode.ReadOnly);
  } catch (error) {
    // Expo's missing-file errors vary by platform. Retry only if the
    // selected path disappeared and the same blob is now at the other path.
    const alternate = file === local ? cached : local;
    if (file.exists || !alternate.exists) throw error;
    return alternate.open(FileMode.ReadOnly);
  }
}
async function download(workspace: string, hash: string, kind: BlobKind) {
  const permanent = blobFile(hash, true, kind),
    cache = blobFile(hash, false, kind);
  if (permanent.exists) return permanent.size;
  if (cache.exists) {
    const size = cache.size;
    if (retained(hash)) cache.moveSync(permanent);
    return size;
  }
  const { origin, token } = await auth();
  const tmp = new File(Paths.cache, `${randomUUID()}.part`);
  try {
    let response = await fetch(origin + routes.blob(workspace, hash), {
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
      throw new Error('File is unavailable. Check your connection.');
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
      throw new Error('File checksum mismatch. Retry the download.');
    const destination = blobFile(hash, retained(hash), kind);
    if (!destination.exists) tmp.moveSync(destination);
    return destination.size;
  } finally {
    if (tmp.exists && tmp.name.endsWith('.part')) await tmp.delete();
  }
}
class SessionExpired extends Error {
  constructor(readonly rejected: string) {
    super('Sign in to Ziegel Sync again.');
  }
}
// A delayed 401 must never discard credentials from a newer sign-in.
let credentialWrite = Promise.resolve();
function updateCredentials(write: () => Promise<void>) {
  const result = credentialWrite.then(write);
  credentialWrite = result.catch(() => {});
  return result;
}
const pendingKey = 'ziegel.pending';
const authCallbackUrl = 'ziegel://auth/callback';
function safe(value: string) {
  return value.replaceAll('/', '_').replaceAll('+', '-').replaceAll('=', '');
}
export const login = handoff(SYNC_URL, {
  async proof() {
    const verifier = safe(fromByteArray(await getRandomBytesAsync(32)));
    return {
      verifier,
      challenge: safe(
        await digestStringAsync(CryptoDigestAlgorithm.SHA256, verifier, {
          encoding: CryptoEncoding.BASE64,
        }),
      ),
    };
  },
  start: (challenge) => request(routes.browserHandoff, { challenge }, true),
  open: (url) => openAuthSessionAsync(url, authCallbackUrl),
  dismiss() {
    void Promise.resolve()
      .then(() => dismissAuthSession())
      .catch(() => {});
  },
  async read() {
    return JSON.parse((await SecureStore.getItemAsync(pendingKey)) ?? 'null');
  },
  write: (value) =>
    value
      ? SecureStore.setItemAsync(pendingKey, JSON.stringify(value))
      : SecureStore.deleteItemAsync(pendingKey),
  exchange: (code, verifier) =>
    request(routes.browserExchange, { code, verifier }, true),
  save: (session) =>
    updateCredentials(() =>
      SecureStore.setItemAsync(
        authKey,
        JSON.stringify({ ...session, origin: SYNC_URL }),
      ),
    ),
});
export async function refreshSession() {
  const raw = await SecureStore.getItemAsync(authKey);
  if (!raw) return null;
  const current = JSON.parse(raw) as Session & {
    token: string;
    expiresAt?: string;
  };
  if (current.origin !== SYNC_URL) return null;
  try {
    const user = await request<MeResponse>(routes.me);
    let matched = false;
    await updateCredentials(async () => {
      const latestRaw = await SecureStore.getItemAsync(authKey);
      if (!latestRaw) return;
      const latest = JSON.parse(latestRaw) as Session & {
        token: string;
        expiresAt?: string;
      };
      if (latest.token !== current.token || latest.origin !== SYNC_URL) return;
      matched = true;
      await SecureStore.setItemAsync(
        authKey,
        JSON.stringify({
          ...latest,
          user: { id: user.id, email: user.email, name: user.name },
          ...(user.sessionExpiresAt
            ? { expiresAt: user.sessionExpiresAt }
            : {}),
        }),
      );
    });
    return matched ? { origin: SYNC_URL, user } : await device.session();
  } catch (error) {
    if (error instanceof SessionExpired) {
      await updateCredentials(async () => {
        const latestRaw = await SecureStore.getItemAsync(authKey);
        if (latestRaw && JSON.parse(latestRaw).token === error.rejected)
          await SecureStore.deleteItemAsync(authKey);
      });
      return device.session();
    }
    return device.session();
  }
}
export async function openAccount(page: AccountPage) {
  const id = (await device.session())?.user.id;
  await Linking.openURL(accountUrl(SYNC_URL, page, id));
}
export function invitePreview(token: string) {
  return request<InvitePreviewResponse>(routes.invitePreview(token));
}
export function joinInvite(token: string) {
  return request(routes.inviteRedeem(token), {});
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
    return origin === SYNC_URL ? { origin, user } : null;
  },
  async logout() {
    await login.cancel();
    await updateCredentials(async () => {
      await request(routes.logout, {}).catch(() => {});
      await SecureStore.deleteItemAsync(authKey);
    });
  },
  async workspaces() {
    return (await request<ListWorkspacesResponse>(routes.workspaces))
      .workspaces;
  },
  async socket(workspaceId) {
    const { ticket } = await request<WsTicketResponse>(routes.wsTicket, {
      workspaceId,
    });
    const url = new URL(routes.websocket, (await auth()).origin);
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
    url.searchParams.set('ticket', ticket);
    return url.href;
  },
  async openExternal(url) {
    if (!/^(?:https?:\/\/|mailto:)/i.test(url))
      throw new Error('Unsupported link.');
    await Linking.openURL(url);
  },
  async pick(kind = 'pdf') {
    const result = await getDocumentAsync({
      type: kind === 'png' ? 'image/png' : 'application/pdf',
      copyToCacheDirectory: true,
    });
    if (result.canceled) return null;
    const { uri, name } = result.assets[0];
    const file = new File(uri);
    if (kind === 'png') {
      const handle = file.open(FileMode.ReadOnly);
      try {
        const signature = await handle.readBytes(8);
        if (fromByteArray(signature) !== 'iVBORw0KGgo=')
          throw new Error('Provide a PNG image.');
      } finally {
        handle.close();
      }
    }
    const hash = await file.digest('SHA-256');
    const dest = blobFile(hash, true, kind);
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
      const permanent = blobFile(hash, true),
        cache = blobFile(hash, false);
      if (permanent.exists && !cache.exists) permanent.moveSync(cache);
    }
  },
  async ensure(workspace, hash, kind = 'pdf') {
    const key = `${kind}:${hash}`;
    const running = pending.get(key);
    if (running) {
      await running;
      return device.ensure(workspace, hash, kind);
    }
    const job = download(workspace, hash, kind);
    pending.set(key, job);
    try {
      return await job;
    } finally {
      pending.delete(key);
    }
  },
  async chunk(hash, offset, kind = 'pdf', length = 384 * 1024) {
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new Error('Invalid read offset');
    if (!Number.isSafeInteger(length) || length < 1 || length > 384 * 1024)
      throw new Error('Invalid read length');
    const handle = openBlob(hash, kind);
    try {
      handle.offset = offset;
      return fromByteArray(await handle.readBytes(length));
    } finally {
      handle.close();
    }
  },
  async upload(workspace, hash) {
    const { origin, token } = await auth();
    const image = blobFile(hash, true, 'png');
    const file = image.exists ? image : blobFile(hash, true);
    const result = await file.upload(origin + routes.blob(workspace, hash), {
      httpMethod: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': file === image ? 'image/png' : 'application/pdf',
      },
    });
    if (result.status < 200 || result.status >= 300)
      throw new Error(`Upload failed (${result.status}).`);
  },
};
