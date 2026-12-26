import { describe, expect, it } from 'bun:test';
import {
  documentSave,
  mergeDocumentText,
} from '../src/renderer/src/lib/document-save';

describe('documentSave concurrency', () => {
  it('preserves an external embed between disjoint edits in a local draft', () => {
    const base = '📓 Intro.\n\nMiddle paragraph.\n\nEnd.\n';
    const draft = '📓 Revised intro.\n\nMiddle paragraph.\n\nNew ending.\n';
    const incoming = base.replace(
      'Middle paragraph.',
      'Middle paragraph.\n\n![[hl:one]]',
    );
    expect(mergeDocumentText(base, draft, incoming)).toBe(
      draft.replace('Middle paragraph.', 'Middle paragraph.\n\n![[hl:one]]'),
    );
  });

  it('marks merged writes as saved when no newer external update arrives during write', async () => {
    const statuses: string[] = [];
    const writes: string[] = [];
    const controller = documentSave(
      async (draft, previous) => {
        const latest = 'external\n\nbase';
        const next = mergeDocumentText(previous, draft, latest);
        if (latest !== previous) controller.accept(latest, mergeDocumentText);
        if (next !== latest) {
          controller.markWriting(next);
          writes.push(next);
        }
        return next;
      },
      (status) => statuses.push(status),
      () => {},
    );

    controller.accept('base', mergeDocumentText);
    controller.edit('base\n\nlocal');
    const ok = await controller.flush();
    expect(ok).toBe(true);
    expect(writes).toEqual(['external\n\nbase\n\nlocal']);
    expect(statuses.at(-1)).toBe('saved');
    controller.close();
  });

  it('starts persisting synchronously on close() so an immediate read sees the flushed edit', async () => {
    const events: string[] = [];
    let disk = '@chen2024ziegel';
    let queue: Promise<unknown> = Promise.resolve();
    const serialize = <T>(task: () => Promise<T>): Promise<T> => {
      const next = queue.then(task);
      queue = next.catch(() => {});
      return next;
    };

    const controller = documentSave(
      (content) =>
        serialize(async () => {
          events.push(`write:${content}`);
          await Promise.resolve();
          disk = content;
        }),
      () => {},
      () => {},
    );

    controller.accept(disk, (_base, _draft, incoming) => incoming);
    controller.edit('@chen2024ziegelx');
    controller.close();
    const readAfterClose = await serialize(async () => {
      events.push(`read:${disk}`);
      return disk;
    });

    expect(readAfterClose).toBe('@chen2024ziegelx');
    expect(events).toEqual(['write:@chen2024ziegelx', 'read:@chen2024ziegelx']);
  });

  it('flushes a corrected draft queued during a rejected write', async () => {
    const firstWrite = Promise.withResolvers<void>();
    const writes: string[] = [];
    const statuses: string[] = [];
    const controller = documentSave(
      async (content) => {
        writes.push(content);
        if (content === 'invalid') await firstWrite.promise;
      },
      (status) => statuses.push(status),
      () => {},
    );

    controller.edit('invalid');
    const rejected = controller.flush();
    controller.edit('corrected');
    const corrected = controller.flush();
    firstWrite.reject(new Error('Invalid edit'));

    expect(await rejected).toBe(false);
    expect(await corrected).toBe(true);
    expect(writes).toEqual(['invalid', 'corrected']);
    expect(statuses.at(-1)).toBe('saved');
    controller.discard();
  });

  it('drains edits made during an in-flight write before allowing unload', async () => {
    const firstWrite = Promise.withResolvers<void>();
    const secondWrite = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const writes: string[] = [];
    const controller = documentSave(
      async (content) => {
        writes.push(content);
        if (content === 'first') await firstWrite.promise;
        else {
          secondStarted.resolve();
          await secondWrite.promise;
        }
      },
      () => {},
      () => {},
    );
    controller.edit('first');
    const writing = controller.flush();
    const saving = controller.flushLatest();
    controller.edit('second');
    firstWrite.resolve();
    await writing;
    await secondStarted.promise;
    expect(writes).toEqual(['first', 'second']);
    secondWrite.resolve();
    expect(await saving).toBe(true);
    controller.discard();
  });

  it('keeps the failed unload draft and can save it on retry', async () => {
    const writes: string[] = [];
    const controller = documentSave(
      async (content) => {
        writes.push(content);
        if (writes.length === 1) throw new Error('disk unavailable');
      },
      () => {},
      () => {},
    );
    controller.edit('draft');
    expect(await controller.flushLatest()).toBe(false);
    expect(await controller.flushLatest()).toBe(true);
    expect(writes).toEqual(['draft', 'draft']);
    controller.discard();
  });

  it('handles re-entrant flush() calls from onStatus without duplicate writes or deadlocks', async () => {
    const writes: string[] = [];
    let reentered = false;
    let reentrantPromise: Promise<boolean> | undefined;
    const controller = documentSave(
      async (content) => {
        await Promise.resolve();
        writes.push(content);
      },
      (status) => {
        if (status === 'saving' && !reentered) {
          reentered = true;
          reentrantPromise = controller.flush();
        }
      },
      () => {},
    );

    controller.accept('v0', (_base, _draft, incoming) => incoming);
    controller.edit('v1');
    const [first, second] = await Promise.all([
      controller.flush(),
      Promise.resolve().then(() => reentrantPromise ?? true),
    ]);

    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(writes).toEqual(['v1']);
    controller.close();
  });

  it('merges large divergent documents within bounded memory and preserves UTF-16 surrogate pairs', () => {
    const base = Array.from({ length: 3000 }, (_, i) => `line-${i}`).join('\n');
    const draft = Array.from({ length: 3000 }, (_, i) => `draft-${i}`).join(
      '\n',
    );
    const incoming = Array.from(
      { length: 3000 },
      (_, i) => `incoming-${i}`,
    ).join('\n');
    const merged = mergeDocumentText(base, draft, incoming);
    expect(merged.length).toBeGreaterThan(0);

    const emojiBase = '😀 alpha\nmiddle\nomega 🎉';
    const emojiDraft = '😀 alpha revised\nmiddle\nomega 🎉';
    const emojiIncoming = '😀 alpha\nmiddle\nomega 🚀';
    expect(mergeDocumentText(emojiBase, emojiDraft, emojiIncoming)).toBe(
      '😀 alpha revised\nmiddle\nomega 🚀',
    );
  });
});
