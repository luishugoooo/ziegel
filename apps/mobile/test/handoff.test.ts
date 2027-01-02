import { expect, test } from 'bun:test';
import { type HandoffOpenResult, handoff } from '../src/handoff';

function fixture(openResult?: (url: string) => Promise<HandoffOpenResult>) {
  const origin = 'https://sync.example.test';
  let pending: Parameters<Parameters<typeof handoff>[1]['write']>[0] = null;
  const result = Promise.withResolvers<{
    user: { id: string; email: string; name: string };
    token: string;
    expiresAt: string;
  }>();
  const saved: string[] = [];
  let dismissed = 0;
  const exchange = Promise.withResolvers<void>();
  const session = {
    user: { id: 'id', email: 'a@example.org', name: 'A' },
    token: 'secret',
    expiresAt: new Date(Date.now() + 90000).toISOString(),
  };
  const client = handoff(origin, {
    async proof() {
      return { challenge: 'challenge', verifier: 'verifier' };
    },
    async start() {
      return {
        browserUrl: `${origin}/sign-in#${'b'.repeat(43)}`,
        expiresAt: session.expiresAt,
      };
    },
    async open(url) {
      expect(url).not.toContain('verifier');
      return openResult ? openResult(url) : undefined;
    },
    dismiss() {
      dismissed++;
    },
    async read() {
      return pending;
    },
    async write(value) {
      pending = value;
    },
    async exchange(_code, verifier) {
      expect(verifier).toBe('verifier');
      exchange.resolve();
      return result.promise;
    },
    async save(value) {
      saved.push(value.token);
    },
  });
  return {
    client,
    result,
    session,
    exchange,
    saved,
    get pending() {
      return pending;
    },
    get dismissed() {
      return dismissed;
    },
  };
}
test('mobile consumes the pending verifier once and keeps credentials out of UI state', async () => {
  const { client, result, session, saved } = fixture();
  expect(await client.start()).toEqual({ status: 'pending' });
  result.resolve(session);
  const account = await client.finish('a'.repeat(43));
  expect(account).not.toHaveProperty('token');
  expect(saved).toEqual(['secret']);
  await expect(client.finish('a'.repeat(43))).rejects.toThrow();
});
test('mobile completes auth session directly from callback URL', async () => {
  const code = 'a'.repeat(43);
  const { client, result, session, saved } = fixture(async () => ({
    type: 'success',
    url: `ziegel://auth/callback?code=${code}`,
  }));
  result.resolve(session);
  const outcome = await client.start();
  expect(outcome).toEqual({
    status: 'signed-in',
    session: { origin: 'https://sync.example.test', user: session.user },
  });
  expect(saved).toEqual(['secret']);
});
test('mobile clears pending handoff when auth session is canceled', async () => {
  const ctx = fixture(async () => ({ type: 'cancel' }));
  expect(await ctx.client.start()).toEqual({ status: 'canceled' });
  expect(ctx.pending).toBeNull();
  await expect(ctx.client.finish('a'.repeat(43))).rejects.toThrow();
});
test('mobile rejects malformed auth session callback URLs and clears pending handoff', async () => {
  const ctx = fixture(async () => ({
    type: 'success',
    url: 'ziegel://auth/callback?code=bad',
  }));
  await expect(ctx.client.start()).rejects.toThrow('valid callback');
  expect(ctx.pending).toBeNull();
});
test('mobile dismisses auth session if completed externally via deep link', async () => {
  const opened = Promise.withResolvers<void>();
  const authWindow = Promise.withResolvers<HandoffOpenResult>();
  const ctx = fixture(() => {
    opened.resolve();
    return authWindow.promise;
  });
  const started = ctx.client.start();
  await opened.promise;
  ctx.result.resolve(ctx.session);
  const account = await ctx.client.finish('a'.repeat(43));
  expect(account).toEqual({
    origin: 'https://sync.example.test',
    user: ctx.session.user,
  });
  expect(ctx.dismissed).toBeGreaterThanOrEqual(2);
  authWindow.resolve({ type: 'dismiss' });
  expect(await started).toEqual({ status: 'canceled' });
  expect(ctx.saved).toEqual(['secret']);
});
test('mobile deduplicates concurrent finish calls for the same handoff code', async () => {
  const { client, result, session, saved, exchange } = fixture();
  await client.start();
  const first = client.finish('a'.repeat(43));
  const second = client.finish('a'.repeat(43));
  await exchange.promise;
  result.resolve(session);
  const [a, b] = await Promise.all([first, second]);
  expect(a).toEqual(b);
  expect(saved).toEqual(['secret']);
});
for (const method of ['cancel', 'start'] as const)
  test(`mobile rejects late exchange after ${method}`, async () => {
    const { client, result, session, saved, exchange } = fixture();
    await client.start();
    const completion = client.finish('a'.repeat(43));
    await exchange.promise;
    await client[method]();
    result.resolve(session);
    await expect(completion).rejects.toThrow();
    expect(saved).toHaveLength(0);
  });
