import { Bold, Code, Italic, Link, Strikethrough } from 'lucide-svelte';

export const inlineFormats = {
  bold: { icon: Bold, label: 'Bold' },
  italic: { icon: Italic, label: 'Italic' },
  strike: { icon: Strikethrough, label: 'Strikethrough' },
  code: { icon: Code, label: 'Inline code' },
  link: { icon: Link, label: 'Insert link' },
};
