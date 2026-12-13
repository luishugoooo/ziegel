import { type CitationForm, pageLocator } from '../citations/apa';

export function escapeTypst(text: string) {
  return text
    .replace(/[\\[\]#@$*_<>~`]/g, '\\$&')
    .replace(/(?<!https?:)\/\/|\/(?=\\\*)/g, (marker) =>
      marker === '//' ? '\\/\\/' : '\\/',
    )
    .replace(/^([^\S\r\n]*)(?=[=+\-/])/gm, '$1\\');
}

function formatTypstLocator(page?: string, endPage?: string) {
  return pageLocator(
    page && escapeTypst(page.trim()),
    endPage && escapeTypst(endPage.trim()),
  );
}

export function formatTypstCitation(
  citekey: string,
  form: CitationForm = 'parenthetical',
  page?: string,
  endPage?: string,
) {
  const locator = formatTypstLocator(page, endPage);
  if (form === 'intext') {
    return locator
      ? `#cite(<${citekey}>, form: "prose", supplement: [${locator}])`
      : `#cite(<${citekey}>, form: "prose")`;
  }
  return locator ? `@${citekey}[${locator}]` : `@${citekey}`;
}

export function formatTypstCodeCitation(
  citekey: string,
  form: CitationForm = 'parenthetical',
  page?: string,
  endPage?: string,
) {
  const locator = formatTypstLocator(page, endPage);
  const args = [`<${citekey}>`];
  if (form === 'intext') args.push('form: "prose"');
  if (locator) args.push(`supplement: [${locator}]`);
  return `cite(${args.join(', ')})`;
}

export function escapeTypstString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r\n?|\n/g, '\\n');
}
