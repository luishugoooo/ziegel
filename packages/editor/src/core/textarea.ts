// Older WebKit versions ignore field-sizing: content.
export function fitTextarea(input: HTMLTextAreaElement) {
  if (
    input.hidden ||
    CSS.supports('field-sizing', 'content') ||
    !input.clientWidth
  )
    return;
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight + input.offsetHeight - input.clientHeight}px`;
}
