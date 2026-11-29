export function escapeTypst(text: string) {
  return text
    .replace(/[\\[\]#@$*_<>~`]/g, '\\$&')
    .replace(/(?<!https?:)\/\/|\/(?=\\\*)/g, (marker) =>
      marker === '//' ? '\\/\\/' : '\\/',
    )
    .replace(/^([^\S\r\n]*)(?=[=+\-/])/gm, '$1\\');
}

export function formatPageCitation(citekey: string, page?: string) {
  return page ? `@${citekey}[p. ${escapeTypst(page)}]` : `@${citekey}`;
}
