export const isMac =
  typeof navigator !== 'undefined' && navigator.userAgent.includes('Macintosh');
export const isWindows =
  typeof navigator !== 'undefined' && navigator.userAgent.includes('Windows');
export const modKey = isMac ? '⌘' : 'Ctrl';

export function formatShortcut(...keys: string[]) {
  return [modKey, ...keys].join(' ');
}
