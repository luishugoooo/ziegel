import { decodeNoscoDocument, type SemanticPdfIndex } from '@ziegel/shared';
import type { CalloutTarget } from '@ziegel/shared/semantic-overlay';

export async function decodePdfIndex(
  bytes: Uint8Array<ArrayBuffer>,
  hash: string,
  signal: AbortSignal,
): Promise<SemanticPdfIndex> {
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'), { signal });
  // Bound decompressed data before parsing an index from another workspace member.
  let size = 0;
  const bounded = stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.length;
        if (size > 64 * 1024 * 1024) throw new Error('PDF index too large.');
        controller.enqueue(chunk);
      },
    }),
  );
  const index = await new Response(bounded).json();
  signal.throwIfAborted();
  if (index?.version !== 2 || index.engine !== 'nosco' || index.sha256 !== hash)
    throw new Error('Incompatible PDF index.');
  const document = decodeNoscoDocument(index.document);
  if (document.extraction_status === 'failed')
    throw new Error('No indexed pages.');
  return { ...index, document };
}

// Finger taps get a larger margin. Prefer an exact hit over a nearby marker.
export function referenceAtPoint(
  { clientX, clientY, pointerType }: PointerEvent,
  bounds: DOMRect,
  targets: readonly CalloutTarget[],
) {
  if (!targets.length || !bounds.width || !bounds.height) return;
  const x = clientX - bounds.left;
  const y = clientY - bounds.top;
  const slack = pointerType === 'touch' ? 8 : 4;
  let best:
    | { target: CalloutTarget; anchor: DOMRect; distance: number }
    | undefined;
  for (const target of targets) {
    for (const rect of target.rects) {
      const left = rect.x * bounds.width;
      const top = rect.y * bounds.height;
      const width = rect.width * bounds.width;
      const height = rect.height * bounds.height;
      const dx = Math.max(left - x, x - left - width, 0);
      const dy = Math.max(top - y, y - top - height, 0);
      const distance = Math.hypot(dx, dy);
      if (distance > slack || (best && distance >= best.distance)) continue;
      const anchor = new DOMRect(
        bounds.left + left,
        bounds.top + top,
        width,
        height,
      );
      best = { target, anchor, distance };
      if (!distance) return best;
    }
  }
  return best;
}
