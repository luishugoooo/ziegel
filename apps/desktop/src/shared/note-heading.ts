import { noteIdentityHeader } from '@ziegel/editor/markdown/syntax';

export function renameLeadingNoteHeading(
  content: string,
  oldStem: string,
  newStem: string,
): string {
  const header = noteIdentityHeader(content);
  return (
    header +
    content
      .slice(header.length)
      .replace(
        /^(\uFEFF? {0,3})#[ \t]+([^\r\n]+)/,
        (heading, prefix: string, title: string) =>
          title.trim() === oldStem.trim() ? `${prefix}# ${newStem}` : heading,
      )
  );
}
