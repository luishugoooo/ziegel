import { GlobalWorkerOptions, getDocument, PDFWorker } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { PdfImageDecoder } from './pdf-image-decoder';

let sharedWorker: PDFWorker | undefined;

function resetSharedWorker(worker: PDFWorker) {
  if (sharedWorker === worker) sharedWorker = undefined;
  if (!worker.destroyed) {
    try {
      worker.destroy();
    } catch {
      // Ignore cleanup failures on crashed workers.
    }
  }
}

function getSharedPdfWorker(): PDFWorker {
  GlobalWorkerOptions.workerSrc = workerUrl;
  if (!sharedWorker || sharedWorker.destroyed) {
    const worker = new PDFWorker();
    sharedWorker = worker;
    void worker.promise.then(
      () => {
        if (typeof Worker !== 'undefined' && worker.port instanceof Worker) {
          worker.port.addEventListener(
            'error',
            () => resetSharedWorker(worker),
            { once: true },
          );
        }
      },
      () => resetSharedWorker(worker),
    );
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
