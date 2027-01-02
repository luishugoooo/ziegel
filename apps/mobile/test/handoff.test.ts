import { expect, test } from 'bun:test';
import { handoff } from '../src/handoff';

function fixture() {
  const origin = 'https://sync.example.test';
  let pending: Parameters<Parameters<typeof handoff>[1]['write']>[0] = null;
  const result = Promise.withResolvers<{
    user: { id: string; email: string; name: string };
    token: string;
    expiresAt: string;
  }>();
  const saved: string[] = [];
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
  return { client, result, session, exchange, saved };
}
test('mobile consumes the pending verifier once and keeps credentials out of UI state', async () => {
  const { client, result, session, saved } = fixture();
  await client.start();
  result.resolve(session);
  const account = await client.finish('a'.repeat(43));
  expect(account).not.toHaveProperty('token');
  expect(saved).toEqual(['secret']);
  await expect(client.finish('a'.repeat(43))).rejects.toThrow();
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
