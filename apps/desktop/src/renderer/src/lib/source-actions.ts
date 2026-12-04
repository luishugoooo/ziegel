import { attachmentLabel, type SourceItem } from '@ziegel/shared';
import { startNativeFileDrag } from './native-drag';
import {
  deleteNote,
  deleteSource,
  mergeSource,
  renameNote,
} from './stores/modals.svelte';
import { errorMessage, workbench } from './stores/workbench.svelte';

interface SourceAction {
  label: string;
  action: () => void;
  disabled?: boolean;
  destructive?: boolean;
}

export function sourceContextActions(
  source: SourceItem,
  collectionId?: string,
): SourceAction[] {
  const { layout, project, sources } = workbench;
  const attachment = source.attachment;
  const note = project.snapshot?.notes.find(
    ({ path }) => path === source.notePath,
  );
  const actions: SourceAction[] = [
    {
      label: attachment
        ? `Open ${attachmentLabel(attachment.kind)}`
        : 'Open attachment',
      disabled: !attachment?.path,
      action: () => layout.openTab({ kind: 'reader', sourceId: source.id }),
    },
    {
      label: 'Edit metadata',
      action: () => layout.openTab({ kind: 'source', sourceId: source.id }),
    },
    {
      label: 'Open linked note',
      action: () => void workbench.openLinkedNote(source.id),
    },
  ];
  if (note)
    actions.push({
      label: 'Rename linked note…',
      action: () => renameNote(note),
    });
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
      void project.run(() => window.ziegel.sources.revealAttachment(source.id)),
  });
  if (collectionId)
    actions.push({
      label: 'Remove from collection',
      action: () =>
        void project.run(() =>
          window.ziegel.sources.update(source.id, {
            collectionIds: source.collectionIds.filter(
              (id) => id !== collectionId,
            ),
          }),
        ),
    });
  const duplicates = sources.duplicateGroups.find((group) =>
    group.some(({ id }) => id === source.id),
  );
  for (const duplicate of duplicates ?? []) {
    if (duplicate.id === source.id) continue;
    actions.push({
      label: `Merge “${duplicate.title}” into this source…`,
      action: () => mergeSource(source, duplicate),
    });
  }
  if (note)
    actions.push({
      label: 'Delete linked note…',
      destructive: true,
      action: () => deleteNote(note),
    });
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
  if (source.attachment?.path) {
    startNativeFileDrag(
      event,
      { kind: 'source', sourceId: source.id },
      {
        onError: (error) =>
          workbench.project.notify(errorMessage(error), 'error'),
      },
    );
  }
}
