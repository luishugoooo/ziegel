import {
  attachmentLabel,
  attachmentMenuLabel,
  type SourceItem,
  sourceAttachments,
} from '@ziegel/shared';
import { startNativeFileDrag } from './native-drag';
import { extractAttachmentPaths, hasAttachmentFiles } from './pdf-drop';
import {
  deleteSource,
  mergeSource,
  modals,
  openCopyToWorkspace,
} from './stores/modals.svelte';
import { errorMessage, workbench } from './stores/workbench.svelte';

interface SourceActionItem {
  label: string;
  action: () => void;
  children?: SourceActionItem[];
  disabled?: boolean;
  destructive?: boolean;
}

export type SourceAction = SourceActionItem | { separator: true };

export function sourceContextActions(
  source: SourceItem,
  collectionId?: string,
): SourceAction[] {
  const { layout, workspace, sources } = workbench;
  const attachment = source.attachments[0];
  const actions: SourceAction[] = [
    {
      label:
        source.attachments.length > 1
          ? 'Open attachment'
          : attachment
            ? `Open ${attachmentLabel(attachment.kind)}`
            : 'Open attachment',
      children:
        source.attachments.length > 1
          ? sourceAttachments(source).map((file) => ({
              label: attachmentMenuLabel(source, file),
              action: () =>
                layout.openTab({
                  kind: 'reader',
                  sourceId: source.id,
                  attachmentSha256: file.sha256,
                }),
            }))
          : undefined,
      disabled: !attachment?.path,
      action: () => layout.openTab({ kind: 'reader', sourceId: source.id }),
    },
    {
      label: 'Edit metadata',
      action: () => layout.openTab({ kind: 'source', sourceId: source.id }),
    },
    {
      label: 'Citation graph',
      action: () =>
        layout.openTab({ kind: 'paper-graph', sourceId: source.id }),
    },
    { separator: true },
    {
      label: 'Cite or export…',
      action: () => {
        sources.bibliography = { selection: [source.id] };
      },
    },
    {
      label: 'Create note from source…',
      action: () => modals.createNoteFromSource(source.id),
    },
    {
      label: 'Copy to workspace…',
      action: () =>
        openCopyToWorkspace({
          kind: 'sources',
          sourceIds: [source.id],
          label: source.title,
        }),
    },
    { separator: true },
  ];
  if (sources.canMarkSourceRead) {
    const read = sources.isSourceRead(source);
    actions.push({
      label: read ? 'Mark as unread' : 'Mark as read',
      action: () => void sources.setSourceRead(source.id, !read),
    });
  }
  actions.push({
    label: 'Reveal in folder',
    disabled: !attachment?.path,
    action: () =>
      void workspace.run(() =>
        window.ziegel.sources.revealAttachment(source.id),
      ),
  });
  if (collectionId)
    actions.push({
      label: 'Remove from collection',
      action: () =>
        void workspace.run(() =>
          window.ziegel.sources.update(source.id, {
            collectionIds: source.collectionIds.filter(
              (id) => id !== collectionId,
            ),
          }),
        ),
    });
  const duplicates = sources.duplicatesBySourceId.get(source.id);
  for (const duplicate of duplicates ?? []) {
    actions.push({
      label: `Merge “${duplicate.title}” into this source…`,
      action: () => mergeSource(source, duplicate),
    });
  }
  actions.push({ separator: true });
  actions.push({
    label: 'Delete source…',
    destructive: true,
    action: () => deleteSource(source),
  });
  return actions;
}

export function startSourceDrag(event: DragEvent, source: SourceItem) {
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData('application/x-ziegel-source', source.id);
  }
  if (source.attachments[0]?.path) {
    startNativeFileDrag(
      event,
      { kind: 'source', sourceId: source.id },
      {
        onError: (error) =>
          workbench.workspace.notify(errorMessage(error), 'error'),
      },
    );
  }
}

export function attachmentDrop(node: HTMLElement, sourceId: string) {
  function drag(event: DragEvent) {
    if (!hasAttachmentFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    node.classList.add('bg-[var(--ziegel-drop)]');
  }
  function leave() {
    node.classList.remove('bg-[var(--ziegel-drop)]');
  }
  function drop(event: DragEvent) {
    leave();
    if (!hasAttachmentFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    const paths = extractAttachmentPaths(event.dataTransfer);
    if (paths.length)
      void workbench.workspace.run(() =>
        window.ziegel.sources.attachPaths(paths, sourceId),
      );
  }
  node.addEventListener('dragover', drag);
  node.addEventListener('dragleave', leave);
  node.addEventListener('drop', drop);
  return () => {
    leave();
    node.removeEventListener('dragover', drag);
    node.removeEventListener('dragleave', leave);
    node.removeEventListener('drop', drop);
  };
}
