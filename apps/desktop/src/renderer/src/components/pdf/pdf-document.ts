import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { PdfImageDecoder } from './pdf-image-decoder';

export function openPdfDocument(bytes: Uint8Array) {
  GlobalWorkerOptions.workerSrc = workerUrl;
  return getDocument({
    data: bytes,
    disableWorkerRendering: true,
    BinaryDataFactory: PdfImageDecoder,
  });
}
