import {
  type EditorState,
  Prec,
  StateEffect,
  StateField,
} from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  clearInternalFileDrag,
  getActiveInternalDrag,
  typstImageDragType,
} from './native-drag';
import { hasOsFiles } from './pdf-drop';
import { isTypstImageAsset, typstBasename } from './typst-tree';

type EditorImage =
  | { kind: 'file'; file: File; path: string }
  | { kind: 'clipboard'; file: File }
  | { kind: 'typst'; path: string };

const setImageAnchor = StateEffect.define<{ id: object; pos: number | null }>();
const imageAnchors = StateField.define<ReadonlyMap<object, number>>({
  create: () => new Map(),
  update(anchors, transaction) {
    const effects = transaction.effects.filter((effect) =>
      effect.is(setImageAnchor),
    );
    if (!effects.length && (!anchors.size || !transaction.docChanged))
      return anchors;
    const next = new Map<object, number>();
    for (const [id, pos] of anchors)
      next.set(id, transaction.changes.mapPos(pos, 1));
    for (const {
      value: { id, pos },
    } of effects) {
      if (pos === null) next.delete(id);
      else next.set(id, pos);
    }
    return next;
  },
});

export function relativeDocumentPath(document: string, asset: string) {
  const base = document.split('/').slice(0, -1);
  const target = asset.split('/');
  let common = 0;
  while (common < base.length && base[common] === target[common]) common++;
  return '../'.repeat(base.length - common) + target.slice(common).join('/');
}

export async function imageAsPng(blob: Blob): Promise<Uint8Array> {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (blob.type === 'image/png')
      return new Uint8Array(await blob.arrayBuffer());
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not decode the image.');
    context.drawImage(image, 0, 0);
    const png = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/png'),
    );
    if (!png) throw new Error('Could not convert the image to PNG.');
    return new Uint8Array(await png.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
  }
}

interface ImageInputOptions {
  acceptsFile: (name: string) => boolean;
  acceptsMime: (mime: string) => boolean;
  isActive: () => boolean;
  canInsert?: (state: EditorState, pos: number) => boolean;
  importImage: (image: EditorImage) => Promise<string | undefined>;
  formatInsert?: (state: EditorState, pos: number, images: string[]) => string;
  onError: (message: string) => void;
}

export function imageInput(options: ImageInputOptions) {
  const canInsert = (view: EditorView, pos: number) =>
    options.isActive() &&
    !view.state.readOnly &&
    (options.canInsert?.(view.state, pos) ?? true);
  const getPos = (view: EditorView, event: DragEvent) =>
    view.posAtCoords({ x: event.clientX, y: event.clientY }, false);

  async function insertImages(
    view: EditorView,
    pos: number,
    images: EditorImage[],
    userEvent: 'input.drop' | 'input.paste',
  ) {
    const id = {};
    view.focus();
    view.dispatch({
      selection: { anchor: pos },
      effects: setImageAnchor.of({ id, pos }),
    });
    const imported: string[] = [];
    for (const image of images) {
      if (!options.isActive()) return;
      try {
        const markup = await options.importImage(image);
        if (markup) imported.push(markup);
      } catch (error) {
        if (!options.isActive()) return;
        const name =
          image.kind === 'typst'
            ? typstBasename(image.path)
            : image.file.name || 'clipboard image';
        const reason = error instanceof Error ? error.message : String(error);
        options.onError(`Could not import ${name}. ${reason}`);
      }
    }
    if (!options.isActive()) return;
    const anchor = view.state.field(imageAnchors).get(id);
    const effects = setImageAnchor.of({ id, pos: null });
    if (anchor === undefined || !imported.length || !canInsert(view, anchor)) {
      view.dispatch({ effects });
      return;
    }
    const insert =
      options.formatInsert?.(view.state, anchor, imported) ??
      imported.join('\n');
    const moveCaret =
      view.hasFocus &&
      view.state.selection.main.empty &&
      view.state.selection.main.head === anchor;
    view.dispatch({
      changes: { from: anchor, insert },
      selection: moveCaret ? { anchor: anchor + insert.length } : undefined,
      effects,
      userEvent,
      scrollIntoView: moveCaret,
    });
  }

  return [
    imageAnchors,
    Prec.high(
      EditorView.domEventHandlers({
        paste(event, view) {
          const files = Array.from(event.clipboardData?.files ?? []).filter(
            (file) => file.type.startsWith('image/'),
          );
          if (!files.length) return false;
          const pos = view.state.selection.main.head;
          if (canInsert(view, pos)) {
            void insertImages(
              view,
              pos,
              files.map((file) => ({ kind: 'clipboard', file })),
              'input.paste',
            );
          }
          return true;
        },
        dragover(event, view) {
          const data = event.dataTransfer;
          if (!data) return false;
          const active = getActiveInternalDrag();
          const internalImage =
            (active?.kind === 'typst' && isTypstImageAsset(active.path)) ||
            data.types.includes(typstImageDragType);
          const osImage =
            hasOsFiles(data) &&
            (data.files.length
              ? Array.from(data.files).some((file) =>
                  options.acceptsFile(file.name),
                )
              : !data.items.length ||
                Array.from(data.items).some(
                  (item) =>
                    item.kind === 'file' &&
                    (!item.type || options.acceptsMime(item.type)),
                ));
          if (!internalImage && !osImage) return false;
          data.dropEffect = canInsert(view, getPos(view, event))
            ? 'copy'
            : 'none';
          event.stopPropagation();
          return true;
        },
        drop(event, view) {
          const data = event.dataTransfer;
          if (!data) return false;
          const active = getActiveInternalDrag();
          const typstPath =
            active?.kind === 'typst'
              ? active.path
              : data.getData(typstImageDragType);
          const images: EditorImage[] = [];
          if (typstPath && isTypstImageAsset(typstPath)) {
            images.push({ kind: 'typst', path: typstPath });
            clearInternalFileDrag();
          } else if (hasOsFiles(data)) {
            const candidates = Array.from(data.files).filter((file) =>
              options.acceptsFile(file.name),
            );
            if (!candidates.length) return false;
            const seen = new Set<string>();
            for (const file of candidates) {
              const path = window.ziegel.files.getPath(file);
              if (!path || seen.has(path)) continue;
              seen.add(path);
              images.push({ kind: 'file', file, path });
            }
          } else return false;

          event.stopPropagation();
          const pos = getPos(view, event);
          if (images.length && canInsert(view, pos))
            void insertImages(view, pos, images, 'input.drop');
          return true;
        },
      }),
    ),
  ];
}
