import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  flushAllStorage,
  preferencesKey,
  readStorage,
  saveDebounced,
  savePreferences,
} from '../src/renderer/src/lib/storage';
import {
  chromeViewKey,
  readViewState,
  saveViewState,
  workspaceViewKey,
} from '../src/renderer/src/lib/view-state';

const originalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  'localStorage',
);
let storage: Map<string, string>;

beforeEach(() => {
  storage = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  });
});

afterEach(() => {
  flushAllStorage();
  if (originalStorage)
    Object.defineProperty(globalThis, 'localStorage', originalStorage);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

describe('debounced renderer storage', () => {
  test('reads pending values and flushes only the last write', () => {
    saveDebounced('key', { top: 100 });
    saveDebounced('key', { top: 200 });
    expect(readStorage('key')).toEqual({ top: 200 });
    expect(storage.has('key')).toBe(false);
    flushAllStorage();
    expect(storage.get('key')).toBe('{"top":200}');
  });

  test('merges preference and chrome updates in the same pending write', () => {
    savePreferences({ theme: 'dark' });
    saveViewState(chromeViewKey, { sidebarWidth: 240 });
    savePreferences({ dimPages: false });
    flushAllStorage();
    expect(readStorage(preferencesKey)).toEqual({
      theme: 'dark',
      chrome: { sidebarWidth: 240 },
      dimPages: false,
    });
  });

  test('stores workspace views under the workspace namespace and ignores legacy raw keys', () => {
    const key = workspaceViewKey('workspace', 'pdf', 'source', 'hash');
    storage.set(
      'ziegel:view:v1:["workspace","pdf","source","hash"]',
      '{"page":3}',
    );
    expect(readViewState(key)).toEqual({});
    saveViewState(key, { page: 4 });
    expect(readViewState(key)).toEqual({ page: 4 });
    flushAllStorage();
    expect(readStorage('ziegel:v1:view:workspace')).toEqual({
      '["pdf","source","hash"]': { page: 4 },
    });
  });

  test('evicts the least recently used view and retains manual unread overrides', () => {
    const view = (index: number) =>
      workspaceViewKey('workspace', 'pdf', String(index));
    const override = workspaceViewKey(
      'workspace',
      'read-suppressed',
      'user',
      'source',
    );
    saveViewState(override, { suppressed: true });
    for (let index = 0; index < 128; index++)
      saveViewState(view(index), { page: index });
    expect(readViewState(view(0))).toEqual({ page: 0 });
    saveViewState(view(128), { page: 128 });
    flushAllStorage();
    expect(readViewState(view(1))).toEqual({});
    expect(readViewState(view(0))).toEqual({ page: 0 });
    expect(readViewState(override)).toEqual({ suppressed: true });
  });
});
