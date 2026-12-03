import { buildSourceLink } from '@ziegel/shared';

/**
 * Builds the "Saved · Open in Ziegel" href.
 * Only emits a `ziegel://source/...` link when the desktop response includes
 * `projectId` (indicating a desktop version that handles external source links);
 * older desktops without `projectId` in the response receive bare `ziegel://`.
 */
export function buildSavedSourceHref(
  sourceId?: string,
  projectId?: string,
): string {
  const trimmedSource = sourceId?.trim();
  const trimmedProject = projectId?.trim();
  if (!trimmedSource || !trimmedProject) return 'ziegel://';
  return buildSourceLink(trimmedSource, { projectId: trimmedProject });
}
