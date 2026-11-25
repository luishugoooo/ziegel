import { extensionApi } from './browser';
import { extractPage } from './extractor';
import { messageType, pdfChunkBytes } from './messages';
import { fetchPdfBytes } from './pdf-fetch';

const ext = extensionApi();
let lastUrl = '';
let lastDetection: boolean | undefined;
let timer: number;
let pendingPdf: { id: string; bytes: Uint8Array; url: string } | undefined;

function notifyDetection(): void {
  const pageUrl = location.href;
  const detectedAcademic = extractPage(document)?.detectedAcademic ?? false;
  if (pageUrl === lastUrl && detectedAcademic === lastDetection) return;
  if (pageUrl !== lastUrl) pendingPdf = undefined;
  lastUrl = pageUrl;
  lastDetection = detectedAcademic;
  void ext.runtime
    .sendMessage({ type: 'ZIEGEL_PAGE_DETECTION', detectedAcademic, pageUrl })
    .catch(() => {
      // A tab can outlive an extension reload.
    });
}

function scheduleDetection(): void {
  window.clearTimeout(timer);
  timer = window.setTimeout(notifyDetection, 250);
}

ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== ext.runtime.id) return;
  const type = messageType(message);
  if (type === 'ZIEGEL_EXTRACT_PAGE') {
    sendResponse(extractPage(document) ?? null);
  }
  if (typeof message !== 'object' || !message) return;
  if (
    type === 'ZIEGEL_FETCH_PAGE_PDF' &&
    'pageUrl' in message &&
    message.pageUrl === location.href
  ) {
    const detection = extractPage(document);
    const candidates = [
      detection?.pdfUrl,
      ...(detection?.pdfFallbackUrls ?? []),
    ].filter((url): url is string => Boolean(url));
    const url = location.href;
    void fetchPdfBytes(candidates, { origin: location.origin }).then(
      (result) => {
        if (!result.ok || location.href !== url) {
          sendResponse(null);
          return;
        }
        const id = crypto.randomUUID();
        pendingPdf = { id, bytes: result.bytes, url };
        window.setTimeout(() => {
          if (pendingPdf?.id === id) pendingPdf = undefined;
        }, 30_000);
        sendResponse({ id, size: result.bytes.length });
      },
    );
    return true;
  }
  if (
    type === 'ZIEGEL_READ_PDF_CHUNK' &&
    pendingPdf &&
    pendingPdf.url === location.href &&
    'id' in message &&
    message.id === pendingPdf.id &&
    'offset' in message &&
    typeof message.offset === 'number' &&
    Number.isInteger(message.offset) &&
    message.offset >= 0 &&
    message.offset < pendingPdf.bytes.length
  ) {
    const end = message.offset + pdfChunkBytes;
    const chunk = pendingPdf.bytes.subarray(message.offset, end);
    // Only the page-context fallback needs IPC. Keep each message small in Chromium.
    let binary = '';
    for (let offset = 0; offset < chunk.length; offset += 8192) {
      binary += String.fromCharCode(...chunk.subarray(offset, offset + 8192));
    }
    sendResponse(btoa(binary));
    if (end >= pendingPdf.bytes.length) pendingPdf = undefined;
  }
  return undefined;
});

notifyDetection();
if (document.head) {
  new MutationObserver(() => {
    if (location.href !== lastUrl) notifyDetection();
    else scheduleDetection();
  }).observe(document.head, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
}
window.addEventListener('popstate', notifyDetection);
window.addEventListener('hashchange', notifyDetection);
window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    lastUrl = '';
    notifyDetection();
  }
});
window.setInterval(() => {
  if (location.href !== lastUrl) notifyDetection();
}, 250);
