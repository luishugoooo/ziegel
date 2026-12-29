import { Asset } from 'expo-asset';
import { File } from 'expo-file-system';

const cache = new Map<'editor' | 'pdf', Promise<string>>();

export function loadWebViewHtml(kind: 'editor' | 'pdf'): Promise<string> {
  const existing = cache.get(kind);
  if (existing) return existing;
  const moduleId =
    kind === 'editor'
      ? require('../../dist/editor.html')
      : require('../../dist/pdf.html');
  const task = Asset.fromModule(moduleId)
    .downloadAsync()
    .then(async (asset) => {
      const uri = asset.localUri ?? asset.uri;
      return await new File(uri).text();
    });
  cache.set(kind, task);
  void task.catch(() => cache.delete(kind));
  return task;
}
