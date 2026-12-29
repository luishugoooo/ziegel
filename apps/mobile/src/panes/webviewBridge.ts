import type { BlobKind } from '../api';
import { device } from '../device';

// Constrain native reads to the active PDF or images from this workspace.
export async function readAttachment(
  method: string,
  args: unknown[],
  workspaceId: string,
  kind: BlobKind,
  allowed: (hash: string) => boolean,
) {
  const hash = args[method === 'ensure' ? 1 : 0];
  if (typeof hash !== 'string' || !allowed(hash) || args[2] !== kind)
    throw new Error('Attachment unavailable.');
  if (method === 'ensure' && args[0] === workspaceId)
    return device.ensure(workspaceId, hash, kind);
  if (method === 'chunk')
    return device.chunk(hash, Number(args[1]), kind, Number(args[3]));
  throw new Error('Unknown attachment request.');
}
