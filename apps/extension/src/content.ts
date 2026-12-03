import { extensionApi } from './browser';
import { detectAcademicPage, extractPage } from './extractor';
import { messageType } from './messages';
import { fetchPdfBytes } from './pdf-fetch';
import { captureDocumentSnapshot, snapshotHtmlLimit } from './snapshot';
import { TransferBuffer } from './transfer-buffer';

const ext = extensionApi();
let lastUrl = '';
let lastDetection: boolean | undefined;
let timer: number;
const transfers = new TransferBuffer();

function notifyDetection(): void {
  const pageUrl = location.href;
  const detectedAcademic = detectAcademicPage(document);
  if (pageUrl === lastUrl && detectedAcademic === lastDetection) return;
  if (pageUrl !== lastUrl) transfers.clear();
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
  if (type === 'ZIEGEL_CHECK_PAGE') {
    notifyDetection();
    return;
  }
  if (type === 'ZIEGEL_EXTRACT_PAGE') {
    sendResponse(extractPage(document) ?? null);
    return;
  }
  if (typeof message !== 'object' || !message) return;
  if (
    type === 'ZIEGEL_READ_TRANSFER_CHUNK' &&
    'id' in message &&
    'offset' in message
  ) {
    sendResponse(
      transfers.read(message.id, message.offset, location.href) ?? null,
    );
    return;
  }
  if (
    type === 'ZIEGEL_CAPTURE_SNAPSHOT' &&
    'pageUrl' in message &&
    message.pageUrl === location.href &&
    document.contentType === 'text/html'
  ) {
    try {
      const snapshot = captureDocumentSnapshot(document, document.baseURI);
      const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
      if (bytes.length > snapshotHtmlLimit) {
        sendResponse({
          error: 'This webpage exceeds the 25 MiB snapshot transfer limit.',
        });
        return;
      }
      sendResponse(transfers.begin(bytes, location.href));
    } catch {
      sendResponse(null);
    }
    return;
  }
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
        sendResponse(transfers.begin(result.bytes, url));
      },
    );
    return true;
  }
  return undefined;
});

notifyDetection();
if (document.head) {
  const signals =
    'meta[content], link[rel="canonical"], link[type="application/pdf"], script[type="application/ld+json"]';
  const relevant = (node: Node) =>
    node instanceof Element
      ? node.matches(signals) || Boolean(node.querySelector(signals))
      : node.parentElement?.matches(signals);
  new MutationObserver((changes) => {
    if (
      changes.some(
        ({ target, addedNodes, removedNodes, type }) =>
          (target !== document.head && relevant(target)) ||
          (type === 'childList' &&
            [...addedNodes, ...removedNodes].some(relevant)),
      )
    )
      scheduleDetection();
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
