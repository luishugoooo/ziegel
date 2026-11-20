import { extensionApi } from './browser';
import { extractPage } from './extractor';
import { messageType } from './messages';

const ext = extensionApi();

function notifyDetection(): void {
  const result = extractPage(document);
  void ext.runtime
    .sendMessage({
      type: 'MAPLE_PAGE_DETECTION',
      detectedAcademic: result?.detectedAcademic ?? false,
    })
    .catch(() => {
      // A tab can outlive an extension reload.
    });
}

ext.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (messageType(message) === 'MAPLE_EXTRACT_PAGE') {
    sendResponse(extractPage(document) ?? null);
  }
  return undefined;
});

notifyDetection();
window.addEventListener('pageshow', (event) => {
  if (event.persisted) notifyDetection();
});
