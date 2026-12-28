import {
  type Annotation,
  type Compartment,
  EditorState,
  Transaction,
} from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { collabRemoteAnnotation, editorChange } from '@ziegel/editor/loro';
import type { SyncStatus } from '../../../../shared/ipc';
import type { CollabMirrorHandle } from '../collab-codemirror';
import { isReadOnly } from '../stores/sync.svelte';

interface SessionOptions {
  view: EditorView;
  compartment: Compartment;
  flushLocal: () => Promise<boolean>;
  onText?: (content: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onDetach: (content: string, saved: boolean) => void;
  onError: () => void;
  annotations?: Annotation<boolean>[];
}

export function mountCollabMirror(options: SessionOptions) {
  const { view, compartment } = options;
  const { sync, events } = window.ziegel;
  let mirror: CollabMirrorHandle | undefined;
  let updating = Promise.resolve();
  let stopped = false;
  let generation = 0;
  let current: { path: string; workspace: string | undefined } | undefined;
  let readOnly = false;
  let name = '';
  let cleanup: (() => void) | undefined;

  async function closeMirror() {
    const previous = mirror;
    if (!previous) return true;
    const saved = await previous.destroy();
    mirror = undefined;
    await sync.closeMirror(previous.docId).catch(() => {});
    return saved;
  }

  return {
    get mirror() {
      return mirror;
    },
    update(path: string, status: SyncStatus, username?: string) {
      const workspace = status.remoteWorkspaceId;
      readOnly = isReadOnly(status);
      name = username ?? '';
      if (
        current?.workspace === workspace &&
        (current?.path === path || mirror)
      ) {
        // Renames preserve the synced document ID and the existing mirror subscription.
        current = { path, workspace };
        if (mirror && view.state.readOnly !== readOnly)
          mirror.setReadOnly(readOnly);
        if (name) mirror?.setUserName(name);
        return;
      }
      current = { path, workspace };
      const request = ++generation;
      const active = () => !stopped && request === generation;
      updating = updating
        .then(async () => {
          if (!active()) return;
          const wasMirrored = Boolean(mirror);
          cleanup?.();
          cleanup = undefined;
          if (!workspace && !wasMirrored) {
            view.dispatch({
              effects: compartment.reconfigure(
                EditorState.readOnly.of(readOnly),
              ),
            });
            return;
          }
          if (mirror) {
            mirror.setReadOnly(true);
            const saved = await closeMirror();
            if (!stopped) {
              if (saved) options.onDirtyChange?.(false);
              options.onDetach(view.state.doc.toString(), saved);
            }
          }
          if (!active()) return;
          view.dispatch({
            effects: compartment.reconfigure(EditorState.readOnly.of(true)),
          });
          if (!workspace) {
            view.dispatch({ effects: compartment.reconfigure([]) });
            return;
          }

          const deltas: Array<{
            docId: string;
            delta: Uint8Array;
            reset?: boolean;
          }> = [];
          const ephemeral: Array<{ docId: string; payload: Uint8Array }> = [];
          const offDelta = events.onSyncTextDelta?.((event) => {
            if (!active()) return;
            if (!mirror) deltas.push(event);
            else if (mirror.docId === event.docId) {
              if (event.reset) mirror.resetSnapshot(event.delta);
              else mirror.applyRemoteDelta(event.delta);
            }
          });
          const offEphemeral = events.onSyncEphemeral?.((event) => {
            if (!active()) return;
            if (!mirror) ephemeral.push(event);
            else if (mirror.docId === event.docId)
              mirror.applyRemoteEphemeral(event.payload);
          });
          cleanup = () => {
            offDelta?.();
            offEphemeral?.();
          };
          if (!(await options.flushLocal()))
            throw new Error('Pending write failed');
          if (!active()) return;
          const opened = await sync.openMirror(path);
          if (!active()) {
            if (opened) await sync.closeMirror(opened.docId).catch(() => {});
            return;
          }
          if (!opened) throw new Error('Could not open mirror');
          const { createCollabMirror } = await import('../collab-codemirror');
          if (!active()) {
            await sync.closeMirror(opened.docId).catch(() => {});
            return;
          }
          const { docId } = opened;
          const instance = createCollabMirror({
            docId,
            initialSnapshot: opened.snapshot,
            readOnly: opened.readOnly || readOnly,
            user: opened.user,
            onLocalDelta: (delta) => sync.applyMirrorDelta(docId, delta),
            onLocalEphemeral: (payload) => {
              void sync.sendEphemeral(docId, payload).catch(() => {});
            },
            onError: options.onError,
            onDirtyChange: options.onDirtyChange,
            onRemoteTextApplied: options.onText,
            remoteAnnotation: options.annotations?.[0],
          });
          mirror = instance;
          instance.attach(view);
          const text = instance.getText();
          view.dispatch({
            effects: [
              compartment.reconfigure(instance.extension),
              view.scrollSnapshot(),
            ],
            changes: editorChange(view.state.doc.toString(), text),
            annotations: [
              collabRemoteAnnotation.of(true),
              Transaction.addToHistory.of(false),
              ...(options.annotations ?? []),
            ],
          });
          options.onDirtyChange?.(false);
          options.onText?.(text);
          if (name) instance.setUserName(name);
          for (const event of deltas) {
            if (event.docId === docId) {
              if (event.reset) instance.resetSnapshot(event.delta);
              else instance.applyRemoteDelta(event.delta);
            }
          }
          for (const event of ephemeral) {
            if (event.docId === docId)
              instance.applyRemoteEphemeral(event.payload);
          }
        })
        .catch(() => {
          if (!active()) return;
          cleanup?.();
          cleanup = undefined;
          current = undefined;
          view.dispatch({
            effects: compartment.reconfigure(EditorState.readOnly.of(readOnly)),
          });
          options.onError();
        });
    },
    close() {
      stopped = true;
      cleanup?.();
      return updating.then(closeMirror);
    },
  };
}
