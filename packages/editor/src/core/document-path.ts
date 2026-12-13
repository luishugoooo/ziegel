export function relativeDocumentPath(document: string, asset: string) {
  const base = document.split('/').slice(0, -1);
  const target = asset.split('/');
  let common = 0;
  while (common < base.length && base[common] === target[common]) common++;
  return '../'.repeat(base.length - common) + target.slice(common).join('/');
}
