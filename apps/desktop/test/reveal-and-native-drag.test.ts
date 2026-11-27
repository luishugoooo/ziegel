import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NativeImage } from 'electron';
import {
  createDragIconResolver,
  resolveDragFilePath,
} from '../src/main/native-drag';
import { ProjectManager } from '../src/main/project-manager';
import {
  clearInternalFileDrag,
  getActiveInternalDrag,
  isInternalFileDragActive,
  startNativeFileDrag,
} from '../src/renderer/src/lib/native-drag';
import { hasOsFiles } from '../src/renderer/src/lib/pdf-drop';
import type { NativeDragTarget, ZiegelApi } from '../src/shared/ipc';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ziegel-reveal-drag-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  clearInternalFileDrag();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('ProjectManager reveal and drag path resolution', () => {
  test('resolves note and PDF paths inside the active project and rejects missing or invalid paths', async () => {
    const root = await makeTempDir();
    const projectDir = join(root, 'workspace');
    const samplePdf = join(root, 'paper.pdf');
    await writeFile(samplePdf, '%PDF-1.4\n%ziegel test\n');

    const manager = new ProjectManager({ registryDir: join(root, 'registry') });
    await manager.createProject(projectDir, 'Test Project');

    await manager.createNote('notes/reading.md', '# Reading');
    const resolvedNote = await manager.resolveNotePath('notes/reading.md');
    expect(resolvedNote).toBe(join(projectDir, 'notes', 'reading.md'));

    await expect(manager.resolveNotePath('notes/missing.md')).rejects.toThrow(
      'Note not found',
    );
    await expect(manager.resolveNotePath('../outside.md')).rejects.toThrow(
      'Invalid project path',
    );

    const source = await manager.addSource({
      title: 'Attention Is All You Need',
    });
    await expect(manager.resolveAttachmentPath(source.id)).rejects.toThrow(
      'No file attached',
    );

    const attached = await manager.attachFile(source.id, samplePdf);
    expect(attached.attachment?.path).toBeTruthy();
    const resolvedPdf = await manager.resolveAttachmentPath(source.id);
    expect(resolvedPdf).toBe(
      join(projectDir, ...(attached.attachment?.path ?? '').split('/')),
    );

    expect(
      await resolveDragFilePath(manager, {
        kind: 'note',
        path: 'notes/reading.md',
      }),
    ).toBe(resolvedNote);
    expect(
      await resolveDragFilePath(manager, {
        kind: 'source',
        sourceId: source.id,
      }),
    ).toBe(resolvedPdf);

    await manager.createTypstFile('typst/main.typ', '= Hello');
    const resolvedTypst = await resolveDragFilePath(manager, {
      kind: 'typst',
      path: 'typst/main.typ',
    });
    expect(resolvedTypst).toBe(join(projectDir, 'typst', 'main.typ'));

    await manager.closeProject();
  });
});

describe('native drag icon resolver', () => {
  function fakeImage(empty: boolean, tag: string): NativeImage {
    return {
      isEmpty: () => empty,
      tag,
    } as unknown as NativeImage;
  }

  test('caches non-empty file icons by extension and falls back on empty or failing lookups', async () => {
    const calls: string[] = [];
    const pdfIcon = fakeImage(false, 'pdf');
    const fallback = fakeImage(false, 'fallback');

    const resolveIcon = createDragIconResolver(
      async (filePath) => {
        calls.push(filePath);
        if (filePath.endsWith('.pdf')) return pdfIcon;
        if (filePath.endsWith('.md')) return fakeImage(true, 'empty-md');
        throw new Error('icon theme unavailable');
      },
      () => fallback,
    );

    expect(await resolveIcon('/a/first.pdf')).toBe(pdfIcon);
    expect(await resolveIcon('/b/second.PDF')).toBe(pdfIcon);
    expect(calls).toEqual(['/a/first.pdf']);

    expect(await resolveIcon('/a/note.md')).toBe(fallback);
    expect(await resolveIcon('/a/main.typ')).toBe(fallback);
  });
});

describe('renderer native file drag coordination', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    clearInternalFileDrag();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  function installMockWindow(
    canStartDrag: boolean,
    startDragImpl: (target: NativeDragTarget) => Promise<void>,
  ) {
    const listeners = new Map<string, Set<EventListener>>();
    const mockWindow = {
      ziegel: {
        files: {
          getPath: () => '',
          canStartDrag,
          startDrag: startDragImpl,
        },
      } as unknown as ZiegelApi,
      addEventListener(type: string, fn: EventListener) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn);
      },
      dispatch(type: string, event: Record<string, unknown> = {}) {
        for (const fn of [...(listeners.get(type) ?? [])]) {
          fn(event as unknown as Event);
        }
      },
    };
    (globalThis as { window?: unknown }).window = mockWindow;
    return mockWindow;
  }

  test('does not start native drag when unsupported', () => {
    const started: NativeDragTarget[] = [];
    installMockWindow(false, async (target) => {
      started.push(target);
    });
    let prevented = false;
    const result = startNativeFileDrag(
      {
        preventDefault: () => {
          prevented = true;
        },
      },
      { kind: 'note', path: 'notes/a.md' },
    );

    expect(result).toBe(false);
    expect(prevented).toBe(false);
    expect(started).toEqual([]);
    expect(isInternalFileDragActive()).toBe(false);
  });

  test('prevents default, suppresses OS self-drop detection across blur/pointerup, and clears after deferred pointermove or drop', async () => {
    const started: NativeDragTarget[] = [];
    let resolveDrag!: () => void;
    const mockWindow = installMockWindow(
      true,
      (target) =>
        new Promise<void>((resolve) => {
          started.push(target);
          resolveDrag = resolve;
        }),
    );

    let prevented = false;
    let ended = 0;
    const target: NativeDragTarget = { kind: 'source', sourceId: 'src-1' };
    const result = startNativeFileDrag(
      {
        preventDefault: () => {
          prevented = true;
        },
      },
      target,
      {
        blockingPlatform: true,
        deferredClearMs: 25,
        onEnd: () => {
          ended += 1;
        },
      },
    );

    expect(result).toBe(true);
    expect(prevented).toBe(true);
    expect(started).toEqual([target]);
    expect(isInternalFileDragActive()).toBe(true);
    expect(getActiveInternalDrag()).toEqual(target);

    const osFileTransfer = {
      types: ['Files'],
      files: [{ name: 'paper.pdf' }],
    } as unknown as DataTransfer;
    expect(hasOsFiles(osFileTransfer)).toBe(false);

    // Blur and pointerup must not prematurely end the drag before drop fires.
    mockWindow.dispatch('blur');
    mockWindow.dispatch('pointerup');
    expect(isInternalFileDragActive()).toBe(true);

    // Resolving startDrag on a blocking platform keeps the session alive briefly
    // so an in-app drop event still sees the internal drag, and dragover cancels the timer.
    resolveDrag();
    await Promise.resolve();
    expect(isInternalFileDragActive()).toBe(true);
    mockWindow.dispatch('dragover');
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(isInternalFileDragActive()).toBe(true);

    // Moving the pointer with buttons === 0 schedules clearing after the delay.
    mockWindow.dispatch('pointermove', { buttons: 0 });
    expect(isInternalFileDragActive()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(isInternalFileDragActive()).toBe(false);
    expect(getActiveInternalDrag()).toBeNull();
    expect(ended).toBe(1);
    expect(hasOsFiles(osFileTransfer)).toBe(true);
  });

  test('window drop bubble prevents default and clears internal drag', () => {
    const mockWindow = installMockWindow(true, () => new Promise(() => {}));
    startNativeFileDrag(
      { preventDefault: () => {} },
      { kind: 'note', path: 'notes/a.md' },
      { blockingPlatform: false },
    );

    expect(isInternalFileDragActive()).toBe(true);
    let dropPrevented = false;
    mockWindow.dispatch('drop', {
      preventDefault: () => {
        dropPrevented = true;
      },
    });
    expect(dropPrevented).toBe(true);
    expect(isInternalFileDragActive()).toBe(false);
  });

  test('clears state and reports error when startDrag rejects', async () => {
    installMockWindow(true, async () => {
      throw new Error('Missing PDF');
    });

    const errors: unknown[] = [];
    startNativeFileDrag(
      { preventDefault: () => {} },
      { kind: 'source', sourceId: 'src-missing' },
      {
        onError: (error) => errors.push(error),
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(isInternalFileDragActive()).toBe(false);
    expect(errors).toHaveLength(1);
  });
});
