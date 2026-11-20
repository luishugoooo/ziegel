type SaveStatus = 'saved' | 'pending' | 'saving' | 'error';

export function documentSave(
  write: (content: string, previous: string) => Promise<string> | Promise<void>,
  onStatus: (status: SaveStatus) => void,
  onError: (error: unknown) => void,
) {
  let saved = '';
  let draft = '';
  let writing: string | undefined;
  let pending: Promise<boolean> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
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

  async function persist(content: string) {
    const previous = saved;
    writeVersion = acceptVersion;
    writing = content;
    status();
    try {
      const persisted = (await write(content, previous)) ?? content;
      if (acceptVersion === writeVersion) saved = persisted;
      writing = undefined;
      status();
      return true;
    } catch (error) {
      writing = undefined;
      if (!closed) onStatus('error');
      onError(error);
      return false;
    }
  }

  async function flush(): Promise<boolean> {
    clearTimeout(timer);
    timer = undefined;
    if (pending) return (await pending) && flush();
    if (draft === saved) return true;
    const current = draft;
    // Install the promise before callbacks can schedule another flush.
    pending = Promise.resolve().then(() => persist(current));
    const result = await pending;
    pending = undefined;
    if (result && !closed && timer === undefined) schedule();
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
