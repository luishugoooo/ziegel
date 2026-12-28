import { extname } from 'node:path';
import type { NativeImage } from 'electron';
import type { NativeDragTarget } from '../shared/ipc';

export interface DragPathResolver {
  resolveAttachmentPath(sourceId: string): Promise<string>;
  prepareExternalAttachmentPath?(sourceId: string): Promise<string>;
  resolveNotePath(path: string): Promise<string>;
  resolveTypstPath(path: string): Promise<string>;
}

export async function resolveDragFilePath(
  workspaces: DragPathResolver,
  target: NativeDragTarget,
): Promise<string> {
  switch (target.kind) {
    case 'source':
      return workspaces.prepareExternalAttachmentPath
        ? workspaces.prepareExternalAttachmentPath(target.sourceId)
        : workspaces.resolveAttachmentPath(target.sourceId);
    case 'note':
      return workspaces.resolveNotePath(target.path);
    case 'typst':
      return workspaces.resolveTypstPath(target.path);
    default:
      throw new Error('Unsupported drag target.');
  }
}

export function buildFallbackDragBitmap(): {
  buffer: Buffer;
  width: number;
  height: number;
} {
  const size = 24;
  const buffer = Buffer.alloc(size * size * 4);
  const setPixel = (
    x: number,
    y: number,
    r: number,
    g: number,
    b: number,
    a: number,
  ) => {
    const offset = (y * size + x) * 4;
    // Electron's nativeImage.createFromBitmap expects BGRA byte order.
    buffer[offset] = b;
    buffer[offset + 1] = g;
    buffer[offset + 2] = r;
    buffer[offset + 3] = a;
  };
  for (let y = 2; y < size - 2; y++) {
    for (let x = 4; x < size - 4; x++) {
      const inFold = x >= size - 9 && y <= 6 && x - (size - 9) > y - 2;
      if (inFold) continue;
      const border =
        x === 4 ||
        x === size - 5 ||
        y === 2 ||
        y === size - 3 ||
        (x >= size - 9 && y === 7) ||
        (x === size - 9 && y <= 6);
      if (border) {
        setPixel(x, y, 124, 96, 78, 255);
      } else {
        setPixel(x, y, 248, 244, 238, 245);
      }
    }
  }
  return { buffer, width: size, height: size };
}

export function createDragIconResolver(
  getFileIcon: (path: string) => Promise<NativeImage>,
  getFallback: () => NativeImage,
): (filePath: string) => Promise<NativeImage> {
  const cache = new Map<string, NativeImage>();
  let cachedFallback: NativeImage | undefined;
  return async (filePath: string) => {
    const key = extname(filePath).toLowerCase() || '__dir__';
    const cached = cache.get(key);
    if (cached && !cached.isEmpty()) return cached;
    try {
      const icon = await getFileIcon(filePath);
      if (icon && !icon.isEmpty()) {
        cache.set(key, icon);
        return icon;
      }
    } catch {
      // Fall back to a guaranteed non-empty drag badge.
    }
    cachedFallback ??= getFallback();
    return cachedFallback;
  };
}
