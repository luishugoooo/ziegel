import { expect, test } from 'bun:test';
import * as IPC from '../src/shared/ipc';
import {
  bindEvents,
  bindRequests,
  ipcDescriptor,
  requestHandlers,
} from '../src/shared/ipc-descriptor';

test('describes the exact request allowlist and routes each method by its IPC channel', async () => {
  const calls: unknown[][] = [];
  const bound = bindRequests(async (channel, ...args) => {
    calls.push([channel, ...args]);
  });
  const registrations = requestHandlers(bound);
  const expected: string[] = [];
  for (const [namespace, methods] of Object.entries(ipcDescriptor.requests)) {
    expect(Object.keys(bound[namespace as keyof typeof bound])).toEqual(
      Object.keys(methods),
    );
    for (const [method, channel] of Object.entries(methods)) {
      expect(channel).toBe(`ziegel:${namespace}:${method}`);
      expected.push(channel);
      await registrations.get(channel)?.('argument');
      expect(calls.at(-1)).toEqual([channel, 'argument']);
    }
  }
  expect([...registrations.keys()].sort()).toEqual(expected.sort());
  expect(calls).toHaveLength(expected.length);
});

test('exposes every published IPC event and the explicit window-save handshake exactly once', () => {
  const declared = Object.values(IPC).filter(
    (value): value is string =>
      typeof value === 'string' && value.startsWith('ziegel:'),
  );
  expect(
    [
      ...Object.values(ipcDescriptor.events),
      ...Object.values(ipcDescriptor.windowSave),
      ipcDescriptor.toolchainProgress,
    ].sort(),
  ).toEqual(declared.sort());

  const subscriptions: string[] = [];
  const bound = bindEvents((channel) => {
    subscriptions.push(channel);
    return () => subscriptions.pop();
  });
  expect(Object.keys(bound)).toEqual(Object.keys(ipcDescriptor.events));
  for (const [method, subscribe] of Object.entries(bound)) {
    const expected = method
      .slice(2)
      .replace(
        /[A-Z]/g,
        (char, offset) => `${offset ? '-' : ''}${char.toLowerCase()}`,
      );
    const off = subscribe(() => {});
    expect(subscriptions).toEqual([`ziegel:${expected}`]);
    off();
    expect(subscriptions).toEqual([]);
  }
});
