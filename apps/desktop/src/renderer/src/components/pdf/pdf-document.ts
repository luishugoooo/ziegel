import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { SvelteMap } from 'svelte/reactivity';
import { PdfImageDecoder } from './pdf-image-decoder';

const labelsByAttachment = new SvelteMap<string, string[] | null>();

export function openPdfDocument(bytes: Uint8Array) {
  GlobalWorkerOptions.workerSrc = workerUrl;
  return getDocument({
    data: bytes,
    disableWorkerRendering: true,
    BinaryDataFactory: PdfImageDecoder,
  });
}

export function cachedPdfPageLabels(sha: string | undefined) {
  return sha ? labelsByAttachment.get(sha) : undefined;
}

export function cachePdfPageLabels(sha: string, labels: string[] | null) {
  labelsByAttachment.set(sha, labels);
  if (labelsByAttachment.size > 64) {
    const oldest = labelsByAttachment.keys().next().value;
    if (oldest !== undefined) labelsByAttachment.delete(oldest);
  }
}

export async function readPdfPageLabels(sourceId: string) {
  const bytes = await window.ziegel.sources.readPdf(sourceId);
  if (!bytes) return;
  const task = openPdfDocument(bytes);
  try {
    return await (await task.promise).getPageLabels();
  } finally {
    await task.destroy().catch(() => {});
  }
}
