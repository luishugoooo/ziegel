/// <reference types="bun" />
import { expect, test } from 'bun:test';
import { syncOrigin } from '../src/lib/links';

test('public account links point at a validated origin and expose declarations without login', async () => {
  expect(syncOrigin()).toBe('https://sync.ziegel.app');
  expect(syncOrigin('')).toBe('https://sync.ziegel.app');
  expect(syncOrigin('   ')).toBe('https://sync.ziegel.app');
  expect(syncOrigin('http://localhost:8787/')).toBe('http://localhost:8787');
  for (const url of [
    'https://u@sync.example',
    'http://sync.example',
    'https://sync.example/path',
  ])
    expect(() => syncOrigin(url)).toThrow();
  const layout = await Bun.file(
    new URL('../src/routes/+layout.svelte', import.meta.url),
  ).text();
  for (const path of ['account', 'cancel', 'withdraw'])
    expect(layout).toContain(`'/${path}'`);
  expect(layout).toContain('href="/legal"');
  const legal = await Bun.file(
    new URL('../src/routes/legal/+page.svelte', import.meta.url),
  ).text();
  for (const path of ['documents', 'cancel', 'withdraw', 'report'])
    expect(legal).toContain(`/${path}`);
});
