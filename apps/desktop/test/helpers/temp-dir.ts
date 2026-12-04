import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function trackTempDirs() {
  const directories: string[] = [];
  return {
    async makeTempDir(prefix: string): Promise<string> {
      const directory = await mkdtemp(join(tmpdir(), prefix));
      directories.push(directory);
      return directory;
    },
    async removeTempDirs(): Promise<void> {
      for (const directory of directories.splice(0).reverse()) {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}
