import { expect, mock, test } from 'bun:test';

let location: string;
const attempts: string[] = [];
class FakeFile {
  readonly size = 3;
  constructor(readonly folder: string) {}
  get exists() {
    return location === this.folder;
  }
  open() {
    attempts.push(this.folder);
    if (attempts.length === 1)
      location = location === 'document' ? 'cache' : 'document';
    if (!this.exists) throw new Error('ENOENT');
    return {
      offset: 0,
      async readBytes(length: number) {
        return Uint8Array.of(1, 2, 3).slice(this.offset, this.offset + length);
      },
      close() {},
    };
  }
}

mock.module('expo-file-system', () => ({
  File: FakeFile,
  FileMode: { ReadOnly: 'read' },
  Paths: { document: 'document', cache: 'cache' },
}));
mock.module('expo-sqlite', () => ({
  openDatabaseSync: () => ({
    execSync() {},
    getFirstSync() {
      return null;
    },
  }),
}));
let browserUrl = '';
let authUrl = '';
let authRedirectUrl = '';
let authSessionOutcome: { type: 'success'; url: string } | { type: 'cancel' } =
  {
    type: 'success',
    url: `ziegel://auth/callback?code=${'a'.repeat(43)}`,
  };
let challenge = '';
let credential = '';
let beforeUnauthorized: (() => void) | undefined;
let beforeMeResponse: (() => void) | undefined;
let meUserOverride: { id: string; name: string; email: string } | undefined;
const stored = new Map<string, string>();
const issued = {
  user: { id: 'ada', name: 'Ada', email: 'ada@example.test' },
  token: 'secret-device-token',
  expiresAt: new Date(Date.now() + 90000).toISOString(),
};
mock.module('expo/fetch', () => ({
  async fetch(url: string, options: RequestInit) {
    const request = new Request(url, options);
    expect(options.redirect).toBe('error');
    expect(options.credentials).toBe('omit');
    if (url.endsWith('/handoff')) {
      challenge = (await request.json()).challenge;
      return Response.json({
        browserUrl: `${new URL(url).origin}/sign-in#${'b'.repeat(43)}`,
        expiresAt: issued.expiresAt,
      });
    }
    if (url.endsWith('/exchange')) {
      const { code, verifier } = await request.json();
      expect(code).toBe('a'.repeat(43));
      expect(
        new Bun.CryptoHasher('sha256').update(verifier).digest('base64url'),
      ).toBe(challenge);
      return Response.json(issued);
    }
    credential = request.headers.get('authorization') ?? '';
    if (url.endsWith('/logout')) return new Response(null, { status: 204 });
    if (beforeUnauthorized) {
      beforeUnauthorized();
      beforeUnauthorized = undefined;
      return new Response(null, { status: 401 });
    }
    if (beforeMeResponse) {
      beforeMeResponse();
      beforeMeResponse = undefined;
    }
    return Response.json({
      ...(meUserOverride ?? issued.user),
      billing: { enabled: true, entitled: false },
    });
  },
}));
mock.module('expo-crypto', () => ({
  randomUUID: crypto.randomUUID,
  CryptoDigestAlgorithm: { SHA256: 'sha256' },
  CryptoEncoding: { BASE64: 'base64' },
  async getRandomBytesAsync(n: number) {
    return crypto.getRandomValues(new Uint8Array(n));
  },
  async digestStringAsync(_: string, value: string) {
    return new Bun.CryptoHasher('sha256').update(value).digest('base64');
  },
}));
mock.module('expo-document-picker', () => ({ getDocumentAsync() {} }));
mock.module('expo-secure-store', () => ({
  async getItemAsync(key: string) {
    return stored.get(key);
  },
  async setItemAsync(key: string, value: string) {
    stored.set(key, value);
  },
  async deleteItemAsync(key: string) {
    stored.delete(key);
  },
}));
mock.module('expo-web-browser', () => ({
  async openAuthSessionAsync(url: string, redirectUrl?: string) {
    authUrl = url;
    authRedirectUrl = redirectUrl ?? '';
    return authSessionOutcome;
  },
  dismissAuthSession() {},
}));
mock.module('react-native', () => ({
  Linking: {
    async openURL(value: string) {
      browserUrl = value;
    },
  },
}));
const { device, login, openAccount, refreshSession } = await import(
  '../src/device'
);
test('mobile binds an S256 auth session to secure storage, refreshes billing and logs out', async () => {
  const started = await login.start();
  expect(started).toEqual({
    status: 'signed-in',
    session: { origin: 'https://sync.ziegel.app', user: issued.user },
  });
  expect(challenge).toHaveLength(43);
  expect(authUrl).toContain('/sign-in#');
  expect(authRedirectUrl).toBe('ziegel://auth/callback');
  expect(await device.session()).not.toHaveProperty('token');
  expect(await refreshSession()).toHaveProperty('user.billing.entitled', false);
  await openAccount('subscribe');
  expect(browserUrl).toEndWith('/subscribe#app=ada');
  expect(browserUrl).not.toContain(issued.token);
  await device.logout();
  expect(credential).toBe(`Bearer ${issued.token}`);
  expect(stored.size).toBe(0);
});
test('mobile cancels cleanly when auth session is dismissed', async () => {
  authSessionOutcome = { type: 'cancel' };
  try {
    expect(await login.start()).toEqual({ status: 'canceled' });
    expect(stored.size).toBe(0);
  } finally {
    authSessionOutcome = {
      type: 'success',
      url: `ziegel://auth/callback?code=${'a'.repeat(43)}`,
    };
  }
});
test('a late 401 cannot remove a new credential for the same mobile account', async () => {
  await login.start();
  beforeUnauthorized = () => {
    const session = JSON.parse(stored.get('ziegel.session') ?? '{}');
    stored.set('ziegel.session', JSON.stringify({ ...session, token: 'new' }));
  };
  expect(await refreshSession()).toHaveProperty('user.id', 'ada');
  beforeUnauthorized = () => {};
  expect(await refreshSession()).toBeNull();
  expect(stored.size).toBe(0);
});
test('refreshSession persists profile updates and does not resurrect a signed-out session', async () => {
  await login.start();
  meUserOverride = {
    id: 'ada',
    name: 'Ada Lovelace',
    email: 'ada2@example.test',
  };
  const refreshed = await refreshSession();
  expect(refreshed?.user.name).toBe('Ada Lovelace');
  expect(await device.session()).toEqual({
    origin: 'https://sync.ziegel.app',
    user: { id: 'ada', name: 'Ada Lovelace', email: 'ada2@example.test' },
  });
  beforeMeResponse = () => {
    stored.delete('ziegel.session');
  };
  expect(await refreshSession()).toBeNull();
  expect(stored.size).toBe(0);
  meUserOverride = undefined;
});
const hash = 'a'.repeat(64);

for (const start of ['document', 'cache']) {
  test(`chunk follows a PDF moved from ${start} during open`, async () => {
    location = start;
    attempts.length = 0;
    expect(await device.chunk(hash, 1, 'pdf', 2)).toBe('AgM=');
    expect(attempts).toEqual([
      start,
      start === 'document' ? 'cache' : 'document',
    ]);
  });
}
test('a cached Nosco index can be opened offline without authentication', async () => {
  location = 'cache';
  attempts.length = 0;
  expect(await device.ensure('workspace', hash, 'nosco')).toBe(3);
  expect(await device.chunk(hash, 0, 'nosco', 3)).toBe('AQID');
});

test('chunk rejects invalid offsets before opening the file', async () => {
  attempts.length = 0;
  for (const offset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1])
    await expect(device.chunk(hash, offset)).rejects.toThrow(
      'Invalid read offset',
    );
  expect(attempts).toHaveLength(0);
});
