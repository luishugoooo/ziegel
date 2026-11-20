import { extractPage } from './extractor';
import { messageType } from './messages';

function notifyDetection(): void {
  const result = extractPage(document);
  void chrome.runtime
    .sendMessage({
      type: 'MAPLE_PAGE_DETECTION',
      detectedAcademic: result?.detectedAcademic ?? false,
    })
    .catch(() => {
      // A tab can outlive an extension reload.
    });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (messageType(message) === 'MAPLE_EXTRACT_PAGE') {
    sendResponse(extractPage(document) ?? null);
  }
  return undefined;
});

notifyDetection();
window.addEventListener('pageshow', (event) => {
  if (event.persisted) notifyDetection();
});
