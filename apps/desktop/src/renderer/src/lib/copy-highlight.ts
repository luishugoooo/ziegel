import { transferHighlight } from '@ziegel/editor/markdown';
import type { SourceHighlight } from '@ziegel/shared';

// Chromium exposes the same custom MIME types on copy and paste events.
// Keep a portable Markdown representation for other applications.
export function copyHighlight(highlight: SourceHighlight) {
  let copied = false;
  function copy(event: ClipboardEvent) {
    if (!event.clipboardData) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    transferHighlight(event.clipboardData, highlight);
    copied = true;
  }
  document.addEventListener('copy', copy, true);
  try {
    document.execCommand('copy');
    return copied;
  } finally {
    document.removeEventListener('copy', copy, true);
  }
}
