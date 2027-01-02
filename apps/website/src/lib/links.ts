export const githubUrl = 'https://github.com/luishugoooo/ziegel';
export const releasesUrl = 'https://github.com/luishugoooo/ziegel/releases';
export const noscoUrl = 'https://github.com/luishugoooo/nosco';

export function syncOrigin(value?: string) {
  const url = new URL(value?.trim() || 'https://sync.ziegel.app');
  if (
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && url.hostname === 'localhost')) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Invalid public Sync origin');
  return url.origin;
}
export const syncUrl = syncOrigin(import.meta.env?.VITE_SYNC_URL);
