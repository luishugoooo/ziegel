import { ChangeSet, Text } from '@codemirror/state';
import { LoroDoc } from 'loro-crdt/base64';

type SaveStatus = 'saved' | 'pending' | 'saving' | 'error';

export function documentSave(
  write: (content: string, previous: string) => Promise<string> | Promise<void>,
  onStatus: (status: SaveStatus) => void,
  onError: (error: unknown) => void,
) {
  let saved = '';
  let draft = '';
  let writing: string | undefined;
  let pending: { content: string; result: Promise<boolean> } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let discarded = false;
  let acceptVersion = 0;
  let writeVersion = 0;

  function status() {
    if (!closed)
      onStatus(
        writing !== undefined
          ? 'saving'
          : draft === saved
            ? 'saved'
            : 'pending',
      );
  }

  function schedule() {
    clearTimeout(timer);
    timer = undefined;
    if (draft !== (writing ?? saved)) timer = setTimeout(flush, 600);
  }

  async function flush(): Promise<boolean> {
    clearTimeout(timer);
    timer = undefined;
    if (discarded) return false;
    if (pending) {
      const { content, result } = pending;
      return ((await result) || draft !== content) && flush();
    }
    if (draft === saved) return true;
    const current = draft;
    const previous = saved;
    writeVersion = acceptVersion;
    writing = current;
    let finish!: (value: boolean) => void;
    // Install the promise before callbacks can schedule another flush,
    // and invoke write() synchronously so close() writes precede any immediate read().
    const currentPending = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    pending = { content: current, result: currentPending };
    status();
    void (async () => {
      let ok = false;
      try {
        const persisted = (await write(current, previous)) ?? current;
        if (acceptVersion === writeVersion) saved = persisted;
        writing = undefined;
        ok = true;
        status();
      } catch (error) {
        writing = undefined;
        if (draft !== current) {
          status();
        } else if (!discarded) {
          if (!closed) onStatus('error');
          onError(error);
        }
      } finally {
        pending = undefined;
        finish(ok);
      }
    })();
    const result = await currentPending;
    if ((result || draft !== current) && !closed && timer === undefined)
      schedule();
    return result;
  }

  return {
    edit(content: string) {
      draft = content;
      status();
      schedule();
    },
    accept(
      content: string,
      merge: (base: string, draft: string, incoming: string) => string,
    ) {
      if (content === writing || content === saved) return draft;
      acceptVersion++;
      draft = draft === saved ? content : merge(saved, draft, content);
      saved = content;
      status();
      schedule();
      return draft;
    },
    markWriting(content: string) {
      if (writing !== undefined) {
        writing = content;
        writeVersion = acceptVersion;
      }
    },
    flush,
    async flushLatest() {
      while (!discarded) {
        const current = draft;
        const previous = saved;
        const ok = await flush();
        if (discarded) return false;
        if (!pending && draft === saved) return true;
        if (draft === current && (!ok || saved === previous)) return false;
      }
      return false;
    },
    cancel() {
      clearTimeout(timer);
      timer = undefined;
    },
    discard() {
      discarded = true;
      clearTimeout(timer);
      timer = undefined;
      closed = true;
    },
    close() {
      closed = true;
      void flush();
    },
  };
}

export function editorChange(previous: string, next: string) {
  let from = 0;
  let to = previous.length;
  let end = next.length;
  while (from < to && from < end && previous[from] === next[from]) from++;
  while (to > from && end > from && previous[to - 1] === next[end - 1]) {
    to--;
    end--;
  }
  return { from, to, insert: next.slice(from, end) };
}

export function mergeDocumentText(
  base: string,
  draft: string,
  incoming: string,
) {
  if (draft === base || draft === incoming) return incoming;
  if (incoming === base) return draft;
  const doc = new LoroDoc();
  try {
    const text = doc.getText('text');
    text.insert(0, base);
    doc.commit();
    const original = doc.frontiers();
    const changes = (content: string) => {
      // Compute UTF-16 edits with the same Myers diff used by the sync text store.
      const copy = doc.forkAt(original);
      try {
        copy.getText('text').update(content);
        copy.commit();
        const diff = copy.diff(original, copy.frontiers(), true)[0]?.[1];
        const edits: { from: number; to: number; insert: string }[] = [];
        let position = 0;
        let pending: (typeof edits)[number] | undefined;
        if (diff?.type !== 'text') return ChangeSet.empty(base.length);
        for (const change of diff.diff) {
          if (change.retain !== undefined) {
            position += change.retain;
            pending = undefined;
          } else {
            if (!pending) {
              pending = { from: position, to: position, insert: '' };
              edits.push(pending);
            }
            if (change.delete !== undefined) {
              position += change.delete;
              pending.to = position;
            } else if (change.insert !== undefined)
              pending.insert += change.insert;
          }
        }
        return ChangeSet.of(edits, base.length);
      } finally {
        copy.free();
      }
    };
    return changes(draft)
      .map(changes(incoming))
      .apply(Text.of(incoming.split('\n')))
      .toString();
  } finally {
    doc.free();
  }
}
