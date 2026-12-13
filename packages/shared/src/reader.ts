import type { HighlightColor } from './types.js';
export const highlightColors: readonly HighlightColor[] = [
  'amber',
  'ziegel',
  'sage',
  'slate',
];
export function pdfPageLabel(
  page: number,
  labels: readonly string[] | null | undefined,
): string {
  return labels?.[page - 1]?.trim().replace(/\s+/g, ' ') || String(page);
}
