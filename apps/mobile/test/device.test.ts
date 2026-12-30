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
mock.module('expo/fetch', () => ({ fetch }));
mock.module('expo-crypto', () => ({ randomUUID: crypto.randomUUID }));
mock.module('expo-document-picker', () => ({ getDocumentAsync() {} }));
mock.module('expo-secure-store', () => ({}));
mock.module('react-native', () => ({ Linking: {} }));
const { device } = await import('../src/device');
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
