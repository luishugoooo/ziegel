export function resolveNoteImagePath(
  notePath: string | undefined,
  href: string,
) {
  if (!notePath || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(href)) return;
  try {
    const decoded = decodeURIComponent(href);
    const parts = decoded.startsWith('notes/assets/')
      ? []
      : notePath.split('/').slice(0, -1);
    for (const part of decoded.split('/')) {
      if (part === '..') {
        if (!parts.length) return;
        parts.pop();
      } else if (part && part !== '.') parts.push(part);
    }
    const path = parts.join('/');
    if (/^notes\/assets\/[^/\\]+\.png$/i.test(path)) return path;
  } catch {
    // Malformed percent escapes are not local asset paths.
  }
}

export type NoteImageLoader = (
  element: HTMLImageElement,
  path: string,
) => () => void;

export function createNoteImageLoader(
  readImage: (path: string) => Promise<Uint8Array>,
): NoteImageLoader {
  const images = new Map<string, Promise<Blob>>();
  return (element, path) => {
    let blob = images.get(path);
    if (!blob) {
      blob = readImage(path).then(
        (bytes) => new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
        (error) => {
          images.delete(path);
          throw error;
        },
      );
      images.set(path, blob);
    }
    let active = true;
    let url: string | undefined;
    void blob.then(
      (image) => {
        if (!active) return;
        url = URL.createObjectURL(image);
        element.src = url;
      },
      () => {
        if (active) element.title = 'Image unavailable';
      },
    );
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  };
}

export function mountNoteImages(
  node: HTMLElement,
  options: { html: string; load: NoteImageLoader },
) {
  let cleanups: (() => void)[] = [];
  function update({ load }: typeof options) {
    for (const cleanup of cleanups) cleanup();
    cleanups = Array.from(
      node.querySelectorAll<HTMLImageElement>('img[data-note-image]'),
      (element) => load(element, element.dataset.noteImage ?? ''),
    );
  }
  // Svelte applies the HTML before updating the action.
  update(options);
  return {
    update,
    destroy() {
      for (const cleanup of cleanups) cleanup();
    },
  };
}
