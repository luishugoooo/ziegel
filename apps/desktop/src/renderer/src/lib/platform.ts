export const isMac =
  typeof navigator !== 'undefined' && navigator.userAgent.includes('Macintosh');
export const modKey = isMac ? '⌘' : 'Ctrl';

export function formatShortcut(...keys: string[]) {
  return [modKey, ...keys].join(' ');
}
