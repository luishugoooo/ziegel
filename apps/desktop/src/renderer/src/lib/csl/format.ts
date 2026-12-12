import type { toCslItem } from '@ziegel/shared';
import CSL from 'citeproc';

export function formatReferences(
  sources: readonly ReturnType<typeof toCslItem>[],
  style: string,
  locale: string,
  kind: 'citation' | 'bibliography',
) {
  if (!sources.length) throw new Error('Choose at least one source.');
  const items = new Map(
    sources.map((source, index) => [
      String(index + 1),
      { ...source, id: String(index + 1) },
    ]),
  );
  const engine = new CSL.Engine(
    {
      retrieveLocale: () => locale,
      retrieveItem: (id) => items.get(String(id)),
    },
    style,
    'en-US',
  );
  const ids = [...items.keys()];
  engine.updateItems(ids);
  function render(format: 'text' | 'html') {
    engine.setOutputFormat(format);
    if (kind === 'citation')
      return engine.makeCitationCluster(ids.map((id) => ({ id }))).trim();
    const result = engine.makeBibliography();
    if (!result) throw new Error('Unable to format the bibliography.');
    return result[1]
      .map((entry) => {
        const trimmed = entry.trim();
        // CSL's aligned numeric layout relies on external CSS. Keep the label
        // and the reference on the same line in rich clipboard destinations.
        return format === 'html'
          ? trimmed.replace(
              /<div class="csl-left-margin">(.+?)<\/div>\s*<div class="csl-right-inline">(.+?)<\/div>/gs,
              '$1 $2',
            )
          : trimmed;
      })
      .join('\n');
  }
  return { text: render('text'), html: render('html') };
}
