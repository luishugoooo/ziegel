export function renameLeadingNoteHeading(
  content: string,
  oldStem: string,
  newStem: string,
): string {
  return content.replace(
    /^(\uFEFF? {0,3})#[ \t]+([^\r\n]+)/,
    (heading, prefix: string, title: string) =>
      title.trim() === oldStem.trim() ? `${prefix}# ${newStem}` : heading,
  );
}
