import { GlobalWorkerOptions, getDocument, PDFWorker } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { PdfImageDecoder } from './pdf-image-decoder';

let sharedWorker: PDFWorker | undefined;

function getSharedPdfWorker(): PDFWorker {
  GlobalWorkerOptions.workerSrc = workerUrl;
  if (!sharedWorker || sharedWorker.destroyed) {
    sharedWorker = new PDFWorker();
  }
  return sharedWorker;
}

export function openPdfDocument(bytes: Uint8Array) {
  return getDocument({
    data: bytes,
    worker: getSharedPdfWorker(),
    disableWorkerRendering: true,
    BinaryDataFactory: PdfImageDecoder,
  });
}
